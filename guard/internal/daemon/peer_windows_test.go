package daemon

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/pipe"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/winproc"
)

const (
	dialEnvironment          = "GUARD_TEST_DIAL"
	printEnvironmentArgument = "--print-environment"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == printEnvironmentArgument {
		for _, entry := range os.Environ() {
			os.Stdout.WriteString(entry + "\n")
		}
		os.Exit(0)
	}
	if name := os.Getenv(dialEnvironment); name != "" {
		conn, err := pipe.Dial(name, 5*time.Second)
		if err != nil {
			os.Exit(3)
		}
		conn.Write([]byte(helloLine + "\n"))
		io.Copy(io.Discard, conn)
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func copyOfThisTest(t *testing.T, name string) string {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, data, 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestOnlyTheInstalledHelperPassesThePeerCheck(t *testing.T) {
	helper := copyOfThisTest(t, "guard-helper.exe")
	name := testPipeName()
	listener, err := pipe.Listen(name, PipeSecurity(currentUser(t)))
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	verify := func(executable string) func() (windowsPeer, error) {
		return func() (windowsPeer, error) {
			conn, err := listener.Accept()
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			return identifyPeer(conn, executable)
		}
	}

	impostor, err := pipe.Dial(name, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer impostor.Close()
	impostor.Write([]byte(helloLine + "\n"))
	if _, err := verify(helper)(); err == nil || !strings.Contains(err.Error(), "not the guard helper") {
		t.Fatalf("the test process was not rejected: %v", err)
	}

	child := exec.Command(helper)
	child.Env = append(os.Environ(), dialEnvironment+"="+name)
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	defer child.Process.Kill()
	peer, err := verify(helper)()
	if err != nil {
		t.Fatalf("the helper was not accepted: %v", err)
	}
	var session uint32
	windows.ProcessIdToSessionId(uint32(os.Getpid()), &session)
	if peer.PID != child.Process.Pid || peer.Session != session || !peer.SID.Equals(currentUser(t)) || peer.User != winproc.AccountName(currentUser(t)) {
		t.Fatalf("peer %+v, want pid %d session %d", peer.Peer, child.Process.Pid, session)
	}
}

func TestThePipeAdmitsOnlySystemAndTheSessionUser(t *testing.T) {
	user := currentUser(t)
	name := testPipeName()
	listener, err := pipe.Listen(name, PipeSecurity(user))
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	client, err := pipe.Dial(name, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	server, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	descriptor, err := windows.GetSecurityInfo(server.(*pipe.Conn).Handle(), windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	control, _, _ := descriptor.Control()
	if control&windows.SE_DACL_PROTECTED == 0 {
		t.Fatal("the pipe inherits permissions")
	}
	dacl, _, err := descriptor.DACL()
	if err != nil {
		t.Fatal(err)
	}
	granted := map[string]uint32{}
	for index := uint32(0); index < uint32(dacl.AceCount); index++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, index, &ace); err != nil {
			t.Fatal(err)
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			t.Fatalf("unexpected entry type %d", ace.Header.AceType)
		}
		granted[(*windows.SID)(unsafe.Pointer(&ace.SidStart)).String()] = uint32(ace.Mask)
	}
	system, _ := windows.CreateWellKnownSid(windows.WinLocalSystemSid)
	if len(granted) > 2 || granted[system.String()] == 0 || granted[user.String()] == 0 {
		t.Fatalf("the pipe lets in %v", granted)
	}
	if user.String() != system.String() && granted[user.String()]&windows.FILE_APPEND_DATA != 0 {
		t.Fatalf("the session user may create pipe instances: %#x", granted[user.String()])
	}
}

func TestASecondGuardCannotTakeThePipeName(t *testing.T) {
	name := testPipeName()
	first, err := pipe.Listen(name, PipeSecurity(currentUser(t)))
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	if second, err := pipe.Listen(name, PipeSecurity(currentUser(t))); err == nil {
		second.Close()
		t.Fatal("a second listener took a pipe name already in use")
	}
}

func TestMessagesFlowBothWaysAtOnce(t *testing.T) {
	name := testPipeName()
	listener, err := pipe.Listen(name, PipeSecurity(currentUser(t)))
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	accepted := make(chan io.ReadWriteCloser, 1)
	go func() {
		conn, err := listener.Accept()
		if err == nil {
			accepted <- conn
		}
	}()
	client, err := pipe.Dial(name, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	server := <-accepted
	defer server.Close()
	pending := make(chan []byte, 1)
	go func() {
		buffer := make([]byte, 5)
		io.ReadFull(server, buffer)
		pending <- buffer
	}()
	time.Sleep(100 * time.Millisecond)
	written := make(chan error, 1)
	go func() {
		_, err := server.Write([]byte("state\n"))
		written <- err
	}()
	select {
	case err := <-written:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("a pending read blocked the write")
	}
	line := make([]byte, 6)
	if _, err := io.ReadFull(client, line); err != nil || string(line) != "state\n" {
		t.Fatalf("client read %q %v", line, err)
	}
	client.Write([]byte("hello"))
	if got := <-pending; string(got) != "hello" {
		t.Fatalf("server read %q", got)
	}
}

func TestAClientThatNeverSaysHelloIsDropped(t *testing.T) {
	name := testPipeName()
	listener, err := pipe.Listen(name, PipeSecurity(currentUser(t)))
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	silent, err := pipe.Dial(name, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer silent.Close()
	conn, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	started := time.Now()
	if _, err := identifyPeer(conn, `C:\nowhere\guard-helper.exe`); err == nil || !strings.Contains(err.Error(), "did not say hello") {
		t.Fatalf("a silent client was not dropped: %v", err)
	}
	if waited := time.Since(started); waited > helloWait+2*time.Second {
		t.Fatalf("the check waited %v", waited)
	}
}
