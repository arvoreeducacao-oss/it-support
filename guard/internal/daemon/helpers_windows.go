package daemon

import (
	"context"
	"fmt"
	"net"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/guardlog"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/pipe"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/winproc"
)

const (
	sessionCheckEvery = 2 * time.Second
	helperRelaunchGap = 10 * time.Second
	pipeClientAccess  = "0x12019b"
	noConsoleSession  = 0xFFFFFFFF
)

type consolePerson struct {
	session uint32
	sid     *windows.SID
	name    string
	token   windows.Token
}

type helperProcesses interface {
	launch(token windows.Token, executable string, arguments []string) (windows.Handle, uint32, error)
	running(process windows.Handle) bool
	end(process windows.Handle)
}

type systemProcesses struct{}

func (systemProcesses) launch(token windows.Token, executable string, arguments []string) (windows.Handle, uint32, error) {
	return launchAsPerson(token, executable, arguments, 0)
}

func (systemProcesses) running(process windows.Handle) bool {
	return winproc.Running(process)
}

func (systemProcesses) end(process windows.Handle) {
	windows.TerminateProcess(process, 0)
	windows.CloseHandle(process)
}

type SessionHelpers struct {
	hub        *Hub
	pipeName   string
	executable string
	log        *guardlog.Log
	console    func() (consolePerson, bool)
	listen     func(name, security string) (net.Listener, error)
	processes  helperProcesses
	now        func() time.Time
	mu         sync.Mutex
	session    uint32
	user       *windows.SID
	listener   net.Listener
	process    windows.Handle
	pid        uint32
	launchedAt time.Time
	lastError  string
}

func ServeSessionHelpers(ctx context.Context, pipeName, executable string, log *guardlog.Log) (*Hub, func()) {
	keeper := newSessionHelpers(pipeName, executable, log)
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		keeper.run(ctx)
		close(done)
	}()
	return keeper.hub, func() {
		cancel()
		<-done
		keeper.hub.Close()
	}
}

func newSessionHelpers(pipeName, executable string, log *guardlog.Log) *SessionHelpers {
	keeper := &SessionHelpers{
		pipeName:   pipeName,
		executable: executable,
		log:        log,
		console:    personAtScreen,
		listen: func(name, security string) (net.Listener, error) {
			return pipe.Listen(name, security)
		},
		processes: systemProcesses{},
		now:       time.Now,
	}
	keeper.hub = NewHub(keeper.verify)
	return keeper
}

func PipeSecurity(user *windows.SID) string {
	return "D:P(A;;GA;;;SY)(A;;" + pipeClientAccess + ";;;" + user.String() + ")"
}

func (k *SessionHelpers) verify(conn net.Conn) (Peer, error) {
	peer, err := identifyPeer(conn, k.executable)
	if err != nil {
		return peer.Peer, err
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.user == nil || !peer.SID.Equals(k.user) || peer.Session != k.session {
		return peer.Peer, fmt.Errorf("process %d belongs to %s in session %d, not to the person at the console", peer.PID, peer.User, peer.Session)
	}
	if k.pid == 0 || uint32(peer.PID) != k.pid {
		return peer.Peer, fmt.Errorf("process %d is not the helper the guard started", peer.PID)
	}
	return peer.Peer, nil
}

func (k *SessionHelpers) problem(event string, err error) {
	if err.Error() == k.lastError {
		return
	}
	k.lastError = err.Error()
	k.log.Write(event, guardlog.Fields{"error": err.Error()})
}

func (k *SessionHelpers) run(ctx context.Context) {
	ticker := time.NewTicker(sessionCheckEvery)
	defer ticker.Stop()
	for {
		k.check()
		select {
		case <-ctx.Done():
			k.stop()
			return
		case <-ticker.C:
		}
	}
}

func signedIn(session uint32) bool {
	var token windows.Token
	if windows.WTSQueryUserToken(session, &token) != nil {
		return false
	}
	token.Close()
	return true
}

func pickSession(console uint32, active []uint32, signedIn func(uint32) bool) (uint32, bool) {
	if console != noConsoleSession && signedIn(console) {
		return console, true
	}
	var remote []uint32
	for _, session := range active {
		if session != 0 && session != console && signedIn(session) {
			remote = append(remote, session)
		}
	}
	if len(remote) != 1 {
		return 0, false
	}
	return remote[0], true
}

func activeSessions() []uint32 {
	var sessions *windows.WTS_SESSION_INFO
	var count uint32
	if windows.WTSEnumerateSessions(0, 0, 1, &sessions, &count) != nil {
		return nil
	}
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(sessions)))
	var active []uint32
	for _, info := range unsafe.Slice(sessions, count) {
		if info.State == windows.WTSActive {
			active = append(active, info.SessionID)
		}
	}
	return active
}

func personAtScreen() (consolePerson, bool) {
	session, ok := pickSession(windows.WTSGetActiveConsoleSessionId(), activeSessions(), signedIn)
	if !ok {
		return consolePerson{}, false
	}
	var token windows.Token
	if err := windows.WTSQueryUserToken(session, &token); err != nil {
		return consolePerson{}, false
	}
	user, err := token.GetTokenUser()
	if err != nil {
		token.Close()
		return consolePerson{}, false
	}
	sid, err := user.User.Sid.Copy()
	if err != nil {
		token.Close()
		return consolePerson{}, false
	}
	return consolePerson{session: session, sid: sid, name: winproc.AccountName(sid), token: token}, true
}

func (k *SessionHelpers) check() {
	person, ok := k.console()
	if !ok {
		k.stop()
		return
	}
	defer person.token.Close()
	k.mu.Lock()
	same := k.listener != nil && k.session == person.session && k.user.Equals(person.sid)
	k.mu.Unlock()
	if !same {
		k.stop()
		if err := k.listenFor(person); err != nil {
			k.problem("helper-pipe-failed", err)
			return
		}
	}
	if k.process != 0 && k.processes.running(k.process) {
		return
	}
	if k.now().Sub(k.launchedAt) < helperRelaunchGap {
		return
	}
	k.launchedAt = k.now()
	k.endHelper()
	k.mu.Lock()
	process, pid, err := k.processes.launch(person.token, k.executable, []string{"--pipe", k.pipeName})
	if err == nil {
		k.process, k.pid = process, pid
	}
	k.mu.Unlock()
	if err != nil {
		k.problem("helper-start-failed", err)
		return
	}
	k.lastError = ""
	k.log.Write("helper-started", guardlog.Fields{"session": person.session, "user": person.name, "pid": pid})
}

func (k *SessionHelpers) listenFor(person consolePerson) error {
	listener, err := k.listen(k.pipeName, PipeSecurity(person.sid))
	if err != nil {
		return err
	}
	k.mu.Lock()
	k.session, k.user, k.listener = person.session, person.sid, listener
	k.mu.Unlock()
	k.hub.Serve(listener)
	return nil
}

func (k *SessionHelpers) stop() {
	k.mu.Lock()
	listener := k.listener
	k.listener, k.user = nil, nil
	k.mu.Unlock()
	if listener != nil {
		k.hub.Stop(listener)
	}
	k.endHelper()
	k.launchedAt = time.Time{}
}

func (k *SessionHelpers) endHelper() {
	k.mu.Lock()
	process := k.process
	k.process, k.pid = 0, 0
	k.mu.Unlock()
	if process != 0 {
		k.processes.end(process)
	}
}
