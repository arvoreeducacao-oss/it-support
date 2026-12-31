package daemon

import (
	"bufio"
	"encoding/json"
	"errors"
	"net"
	"strconv"
	"sync"
	"time"
)

const (
	helperConnected = "connected"
	helperGone      = "gone"
	helperSaid      = "said"
	helperRejected  = "rejected"
	maxHelperLine   = 64 * 1024
)

type Peer struct {
	Session uint32
	Account string
	PID     int
	User    string
}

type PeerVerifier func(conn net.Conn) (Peer, error)

type HelperMessage struct {
	Type      string `json:"type"`
	ID        string `json:"id"`
	Decision  string `json:"decision"`
	Signature string `json:"signature"`
	Problem   string `json:"problem"`
}

type Helper struct {
	Peer
	conn      net.Conn
	out       chan []byte
	done      chan struct{}
	closeOnce sync.Once
}

type HelperEvent struct {
	Helper  *Helper
	Kind    string
	Message HelperMessage
	Err     error
}

type Hub struct {
	verify    PeerVerifier
	Events    chan HelperEvent
	mu        sync.Mutex
	listeners map[net.Listener]map[*Helper]bool
}

func NewHub(verify PeerVerifier) *Hub {
	return &Hub{verify: verify, Events: make(chan HelperEvent, 64), listeners: map[net.Listener]map[*Helper]bool{}}
}

func (h *Hub) Serve(listener net.Listener) {
	h.mu.Lock()
	h.listeners[listener] = map[*Helper]bool{}
	h.mu.Unlock()
	go h.accept(listener)
}

func (h *Hub) Stop(listener net.Listener) {
	h.mu.Lock()
	helpers := h.listeners[listener]
	delete(h.listeners, listener)
	h.mu.Unlock()
	listener.Close()
	for helper := range helpers {
		helper.Close()
	}
}

func (h *Hub) Close() error {
	h.mu.Lock()
	listeners := make([]net.Listener, 0, len(h.listeners))
	for listener := range h.listeners {
		listeners = append(listeners, listener)
	}
	h.mu.Unlock()
	for _, listener := range listeners {
		h.Stop(listener)
	}
	return nil
}

func (h *Hub) accept(listener net.Listener) {
	for {
		conn, err := listener.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			time.Sleep(100 * time.Millisecond)
			continue
		}
		go h.serve(listener, conn)
	}
}

func (h *Hub) track(listener net.Listener, helper *Helper, keep bool) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	helpers, open := h.listeners[listener]
	if !open {
		return false
	}
	if keep {
		helpers[helper] = true
	} else {
		delete(helpers, helper)
	}
	return true
}

func (h *Hub) serve(listener net.Listener, conn net.Conn) {
	peer, err := h.verify(conn)
	if err != nil {
		conn.Close()
		h.Events <- HelperEvent{Kind: helperRejected, Err: err}
		return
	}
	if peer.Account == "" {
		peer.Account = strconv.FormatUint(uint64(peer.Session), 10)
	}
	if peer.User == "" {
		peer.User = peer.Account
	}
	helper := &Helper{Peer: peer, conn: conn, out: make(chan []byte, 32), done: make(chan struct{})}
	if !h.track(listener, helper, true) {
		conn.Close()
		return
	}
	h.Events <- HelperEvent{Helper: helper, Kind: helperConnected}
	go helper.write()
	scanner := bufio.NewScanner(conn)
	scanner.Buffer(make([]byte, 4096), maxHelperLine)
	for scanner.Scan() {
		var message HelperMessage
		if json.Unmarshal(scanner.Bytes(), &message) != nil {
			continue
		}
		h.Events <- HelperEvent{Helper: helper, Kind: helperSaid, Message: message}
	}
	helper.Close()
	h.track(listener, helper, false)
	h.Events <- HelperEvent{Helper: helper, Kind: helperGone}
}

func (h *Helper) write() {
	for {
		select {
		case <-h.done:
			return
		case data := <-h.out:
			h.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
			if _, err := h.conn.Write(data); err != nil {
				h.Close()
				return
			}
		}
	}
}

func (h *Helper) Send(message any) bool {
	data, err := json.Marshal(message)
	if err != nil {
		return false
	}
	select {
	case <-h.done:
		return false
	case h.out <- append(data, '\n'):
		return true
	default:
		h.Close()
		return false
	}
}

func (h *Helper) Close() {
	h.closeOnce.Do(func() {
		close(h.done)
		h.conn.Close()
	})
}
