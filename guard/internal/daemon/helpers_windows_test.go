package daemon

import (
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/guardlog"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/pipe"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/winproc"
)

type quietListener struct {
	closed chan struct{}
	sddl   string
}

func (l *quietListener) Accept() (net.Conn, error) {
	<-l.closed
	return nil, net.ErrClosed
}

func (l *quietListener) Close() error {
	select {
	case <-l.closed:
	default:
		close(l.closed)
	}
	return nil
}

func (l *quietListener) Addr() net.Addr { return &net.UnixAddr{} }

type fakeProcesses struct {
	next    windows.Handle
	alive   map[windows.Handle]bool
	ended   []windows.Handle
	started []string
}

func (f *fakeProcesses) launch(_ windows.Token, executable string, arguments []string) (windows.Handle, uint32, error) {
	f.next++
	f.alive[f.next] = true
	f.started = append(f.started, executable+" "+strings.Join(arguments, " "))
	return f.next, uint32(f.next), nil
}

func (f *fakeProcesses) running(process windows.Handle) bool { return f.alive[process] }

func (f *fakeProcesses) end(process windows.Handle) {
	f.alive[process] = false
	f.ended = append(f.ended, process)
}

func sid(t *testing.T, text string) *windows.SID {
	t.Helper()
	parsed, err := windows.StringToSid(text)
	if err != nil {
		t.Fatal(err)
	}
	return parsed
}

func TestTheHelperFollowsWhoeverIsAtTheScreen(t *testing.T) {
	log, err := guardlog.Open(filepath.Join(t.TempDir(), "guard.log"))
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	keeper := newSessionHelpers(`\\.\pipe\test`, `C:\Program Files\IT Support Guard\helper\guard-helper.exe`, log)
	processes := &fakeProcesses{alive: map[windows.Handle]bool{}}
	keeper.processes = processes
	clock := time.Unix(1793361600, 0)
	keeper.now = func() time.Time { return clock }
	var listeners []*quietListener
	keeper.listen = func(_, security string) (net.Listener, error) {
		listener := &quietListener{closed: make(chan struct{}), sddl: security}
		listeners = append(listeners, listener)
		return listener, nil
	}
	marina, teodoro := sid(t, "S-1-5-21-1-2-3-1001"), sid(t, "S-1-5-21-1-2-3-1002")
	at := consolePerson{session: 1, sid: marina, name: "marina"}
	present := true
	keeper.console = func() (consolePerson, bool) { return at, present }

	keeper.check()
	keeper.check()
	if len(processes.started) != 1 || len(listeners) != 1 || !strings.Contains(listeners[0].sddl, marina.String()) {
		t.Fatalf("started %v, listeners %d", processes.started, len(listeners))
	}
	if !strings.HasSuffix(processes.started[0], "--pipe \\\\.\\pipe\\test") {
		t.Fatalf("the helper was started as %q", processes.started[0])
	}

	processes.alive[1] = false
	keeper.check()
	if len(processes.started) != 1 {
		t.Fatal("the helper came back before the relaunch gap")
	}
	clock = clock.Add(helperRelaunchGap)
	keeper.check()
	if len(processes.started) != 2 {
		t.Fatal("a helper that exited did not come back")
	}

	at = consolePerson{session: 2, sid: teodoro, name: "teodoro"}
	keeper.check()
	if len(listeners) != 2 || !strings.Contains(listeners[1].sddl, teodoro.String()) || strings.Contains(listeners[1].sddl, marina.String()) {
		t.Fatalf("the pipe was not made for the new person: %d listeners", len(listeners))
	}
	select {
	case <-listeners[0].closed:
	default:
		t.Fatal("the previous person's pipe stayed open")
	}
	if processes.alive[2] || len(processes.started) != 3 {
		t.Fatalf("the previous person's helper was not replaced: alive=%v started=%v", processes.alive, processes.started)
	}
	if keeper.session != 2 || !keeper.user.Equals(teodoro) {
		t.Fatal("the keeper still serves the previous person")
	}

	present = false
	keeper.check()
	select {
	case <-listeners[1].closed:
	default:
		t.Fatal("the pipe stayed open with nobody at the screen")
	}
	if processes.alive[3] {
		t.Fatal("a helper kept running with nobody at the screen")
	}
}

type dialingProcesses struct {
	pipeName string
}

func startDialing(executable, pipeName string) (*exec.Cmd, error) {
	child := exec.Command(executable)
	child.Env = append(os.Environ(), dialEnvironment+"="+pipeName)
	return child, child.Start()
}

func (d dialingProcesses) launch(_ windows.Token, executable string, _ []string) (windows.Handle, uint32, error) {
	child, err := startDialing(executable, d.pipeName)
	if err != nil {
		return 0, 0, err
	}
	pid := uint32(child.Process.Pid)
	process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_TERMINATE|windows.SYNCHRONIZE, false, pid)
	child.Process.Release()
	return process, pid, err
}

func (dialingProcesses) running(process windows.Handle) bool { return winproc.Running(process) }

func (dialingProcesses) end(process windows.Handle) {
	windows.TerminateProcess(process, 0)
	windows.CloseHandle(process)
}

func nextHelperEvent(t *testing.T, hub *Hub, logPath string) HelperEvent {
	t.Helper()
	select {
	case event := <-hub.Events:
		return event
	case <-time.After(10 * time.Second):
		logged, _ := os.ReadFile(logPath)
		t.Fatalf("no helper event; the guard logged:\n%s", logged)
	}
	return HelperEvent{}
}

func TestOnlyTheHelperTheGuardStartedGetsRequests(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "guard.log")
	log, err := guardlog.Open(logPath)
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	executable := copyOfThisTest(t, "guard-helper.exe")
	name := testPipeName()
	keeper := newSessionHelpers(name, executable, log)
	keeper.processes = dialingProcesses{pipeName: name}
	keeper.listen = func(name, _ string) (net.Listener, error) {
		return pipe.Listen(name, testPipeSecurity(t))
	}
	var session uint32
	windows.ProcessIdToSessionId(uint32(os.Getpid()), &session)
	user := currentUser(t)
	keeper.console = func() (consolePerson, bool) {
		return consolePerson{session: session, sid: user, name: winproc.AccountName(user)}, true
	}
	defer keeper.stop()

	keeper.check()
	started := nextHelperEvent(t, keeper.hub, logPath)
	if started.Kind != helperConnected || uint32(started.Helper.PID) != keeper.pid {
		t.Fatalf("the helper the guard started was not accepted: %+v", started)
	}

	second, err := startDialing(executable, name)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Process.Kill()
	rejected := nextHelperEvent(t, keeper.hub, logPath)
	if rejected.Kind != helperRejected || !strings.Contains(rejected.Err.Error(), "not the helper the guard started") {
		t.Fatalf("a second copy of the installed helper was not turned away: %+v", rejected)
	}
}

func TestTheHelperGoesToTheRemoteDesktopSessionOnlyWhenNobodyIsAtTheConsole(t *testing.T) {
	people := map[uint32]bool{1: true, 3: true, 4: true}
	someone := func(session uint32) bool { return people[session] }
	cases := []struct {
		name    string
		console uint32
		active  []uint32
		want    uint32
		found   bool
	}{
		{"someone at the console", 1, []uint32{1, 3}, 1, true},
		{"the console shows the sign-in screen and one remote session is in use", 2, []uint32{3}, 3, true},
		{"no console and one remote session", noConsoleSession, []uint32{0, 3}, 3, true},
		{"two remote sessions in use", 2, []uint32{3, 4}, 0, false},
		{"nobody signed in", 2, []uint32{0, 2}, 0, false},
	}
	for _, c := range cases {
		session, found := pickSession(c.console, c.active, someone)
		if session != c.want || found != c.found {
			t.Errorf("%s: got session %d found %v, want %d %v", c.name, session, found, c.want, c.found)
		}
	}
}
