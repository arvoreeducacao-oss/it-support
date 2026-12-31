package daemon

import (
	"crypto/rand"
	"encoding/hex"
	"net"
	"os"
	"testing"
	"time"

	"golang.org/x/sys/windows"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/pipe"
)

func shortTempDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "guard-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	return dir
}

func currentUser(t *testing.T) *windows.SID {
	t.Helper()
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	sid, err := user.User.Sid.Copy()
	if err != nil {
		t.Fatal(err)
	}
	return sid
}

func testPipeName() string {
	random := make([]byte, 8)
	rand.Read(random)
	return `\\.\pipe\it-support-guard-test-` + hex.EncodeToString(random)
}

func testPipeSecurity(t *testing.T) string {
	t.Helper()
	user := currentUser(t)
	if user.IsWellKnown(windows.WinLocalSystemSid) {
		return PipeSecurity(user)
	}
	return "D:P(A;;GA;;;SY)(A;;GA;;;" + user.String() + ")"
}

func testHub(t *testing.T, dir string, verify PeerVerifier) (*Hub, func() (net.Conn, error)) {
	t.Helper()
	name := testPipeName()
	listener, err := pipe.Listen(name, testPipeSecurity(t))
	if err != nil {
		t.Fatal(err)
	}
	hub := NewHub(verify)
	hub.Serve(listener)
	t.Cleanup(func() { hub.Close() })
	return hub, func() (net.Conn, error) { return pipe.Dial(name, 2*time.Second) }
}
