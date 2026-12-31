//go:build !windows

package daemon

import (
	"errors"
	"net"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
)

func usernameOf(uid uint32) string {
	account, err := user.LookupId(strconv.FormatUint(uint64(uid), 10))
	if err != nil {
		return strconv.FormatUint(uint64(uid), 10)
	}
	return account.Username
}

func ListenHelpers(socketPath string, verify PeerVerifier) (*Hub, error) {
	directory := filepath.Dir(socketPath)
	if err := os.MkdirAll(directory, 0o755); err != nil {
		return nil, err
	}
	if err := os.Chmod(directory, 0o755); err != nil {
		return nil, err
	}
	if err := os.Remove(socketPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: socketPath, Net: "unix"})
	if err != nil {
		return nil, err
	}
	listener.SetUnlinkOnClose(true)
	if err := os.Chmod(socketPath, 0o666); err != nil {
		listener.Close()
		return nil, err
	}
	hub := NewHub(verify)
	hub.Serve(listener)
	return hub, nil
}
