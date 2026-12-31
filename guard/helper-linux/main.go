package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"net"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/brand"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/request"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/texts"
)

const (
	retryAfter = 5 * time.Second
	maxLine    = 64 * 1024
)

var defaultSocket = "/run/" + brand.Slug() + "/helper.sock"

type message struct {
	Type string `json:"type"`
	request.Prompt
	Minutes       int64  `json:"minutes"`
	AnswerSeconds int64  `json:"answerSeconds"`
	Display       string `json:"display"`
	Open          bool   `json:"open"`
	Until         int64  `json:"until"`
	AgentNonce    string `json:"nonce"`
	PID           uint32 `json:"pid"`
	StartTime     uint64 `json:"startTime"`
	UID           uint32 `json:"uid"`
}

type link struct {
	mu   sync.Mutex
	conn net.Conn
}

func (l *link) send(fields map[string]string) {
	data, err := json.Marshal(fields)
	if err != nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	l.conn.Write(append(data, '\n'))
}

type app struct {
	link      *link
	mu        sync.Mutex
	cancel    context.CancelFunc
	promptID  string
	indicator closer
	agent     *unlockAgent
}

type closer interface {
	Close()
}

func (a *app) dismiss(id string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.cancel != nil && (id == "" || id == a.promptID) {
		a.cancel()
		a.cancel, a.promptID = nil, ""
	}
}

func (a *app) answer(prompt message) {
	limit := time.Duration(prompt.AnswerSeconds) * time.Second
	ctx, cancel := context.WithTimeout(context.Background(), limit)
	a.dismiss("")
	a.mu.Lock()
	a.cancel, a.promptID = cancel, prompt.ID
	a.mu.Unlock()
	go func() {
		defer cancel()
		a.link.send(map[string]string{"type": "shown", "id": prompt.ID})
		s := currentSurface()
		decision, spoke := ask(ctx, s, prompt)
		if spoke {
			a.link.send(map[string]string{"type": "answer", "id": prompt.ID, "decision": decision})
		}
		if decision == unavailable {
			inform(context.Background(), s, texts.NoUnlock)
		}
	}()
}

func (a *app) showState(state message) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.indicator != nil {
		a.indicator.Close()
		a.indicator = nil
	}
	if state.Open && time.Unix(state.Until, 0).After(time.Now()) {
		a.indicator = showIndicator(state, func() { a.link.send(map[string]string{"type": "end"}) })
	}
}

func (a *app) stopAgent() {
	a.mu.Lock()
	agent := a.agent
	a.agent = nil
	a.mu.Unlock()
	if agent != nil {
		agent.Stop()
	}
}

func (a *app) refuseAgent(id string, s surface, problem string) {
	a.link.send(map[string]string{"type": "agent-failed", "id": id, "problem": problem})
	go inform(context.Background(), s, texts.NoUnlock)
}

func (a *app) beginAgent(item message) {
	a.stopAgent()
	s := currentSurface()
	if !s.canAsk() {
		a.refuseAgent(item.ID, s, "this session has no dialog and no terminal to ask for the password")
		return
	}
	agent, err := startAgent(item, func(ctx context.Context, text, prompt string, retry bool) (string, bool) {
		return askSecret(ctx, s, text, prompt, retry)
	}, func(ctx context.Context, text string) {
		inform(ctx, s, text)
	})
	if err != nil {
		a.refuseAgent(item.ID, s, err.Error())
		return
	}
	a.mu.Lock()
	a.agent = agent
	a.mu.Unlock()
	a.link.send(map[string]string{"type": "agent-ready", "id": item.ID})
}

func (a *app) handle(item message) {
	switch item.Type {
	case "prompt":
		a.answer(item)
	case "agent":
		a.beginAgent(item)
	case "agent-stop":
		a.stopAgent()
	case "dismiss":
		a.dismiss(item.ID)
	case "state":
		a.showState(item)
	}
}

func (a *app) stop() {
	a.dismiss("")
	a.stopAgent()
	a.showState(message{})
}

func session(socket string) error {
	conn, err := net.Dial("unix", socket)
	if err != nil {
		return err
	}
	defer conn.Close()
	current := &app{link: &link{conn: conn}}
	defer current.stop()
	scanner := bufio.NewScanner(conn)
	scanner.Buffer(make([]byte, 4096), maxLine)
	for scanner.Scan() {
		var item message
		if json.Unmarshal(scanner.Bytes(), &item) == nil {
			current.handle(item)
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	return errors.New("the guard closed the connection")
}

func chooseTool(desktop string, present func(string) bool) string {
	order := []string{"zenity", "kdialog"}
	if strings.Contains(strings.ToUpper(desktop), "KDE") {
		order = []string{"kdialog", "zenity"}
	}
	for _, name := range order {
		if present(name) {
			return name
		}
	}
	return ""
}

func main() {
	if len(os.Args) == 3 && os.Args[1] == terminalFlag {
		terminalMain(os.Args[2])
		return
	}
	socket := flag.String("socket", defaultSocket, "the guard's helper socket")
	flag.Parse()
	for {
		session(*socket)
		time.Sleep(retryAfter)
	}
}
