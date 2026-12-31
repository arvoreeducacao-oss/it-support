//go:build !windows

package daemon

import (
	"net"
	"os"
	"path/filepath"
	"testing"
)

func shortTempDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "guard-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	return dir
}

func testHub(t *testing.T, dir string, verify PeerVerifier) (*Hub, func() (net.Conn, error)) {
	t.Helper()
	socket := filepath.Join(dir, "run", "helper.sock")
	hub, err := ListenHelpers(socket, verify)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { hub.Close() })
	return hub, func() (net.Conn, error) { return net.Dial("unix", socket) }
}
