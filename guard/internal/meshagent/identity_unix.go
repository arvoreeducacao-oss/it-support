//go:build !windows

package meshagent

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

const (
	privateIdentityMode = 0o600
	agentHomeFolder     = "agent-home"
)

type SavedIdentity struct {
	Path string `json:"path"`
	Mode uint32 `json:"mode"`
}

func identityFileOf(executable string) string {
	return strings.TrimSuffix(executable, filepath.Ext(executable)) + ".db"
}

func (s Switch) IdentityFile() string {
	executable, _ := s.Executable()
	return identityFileOf(executable)
}

func regularFile(path string) (os.FileInfo, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", path)
	}
	return info, nil
}

func (s Switch) KeepIdentityPrivate(savedPath string) (bool, error) {
	return keepPrivate(s.IdentityFile(), savedPath)
}

func keepPrivate(path, savedPath string) (bool, error) {
	info, err := regularFile(path)
	if err != nil || info == nil {
		return false, err
	}
	if info.Mode().Perm()&0o077 == 0 {
		return false, nil
	}
	if _, err := os.Stat(savedPath); errors.Is(err, fs.ErrNotExist) {
		data, err := json.Marshal(SavedIdentity{Path: path, Mode: uint32(info.Mode().Perm())})
		if err != nil {
			return false, err
		}
		if err := os.WriteFile(savedPath, data, 0o600); err != nil {
			return false, err
		}
	}
	return true, os.Chmod(path, privateIdentityMode)
}

func RestoreIdentity(savedPath string) error {
	data, err := os.ReadFile(savedPath)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var saved SavedIdentity
	if err := json.Unmarshal(data, &saved); err != nil {
		return fmt.Errorf("the saved agent identity permissions are unreadable: %w", err)
	}
	info, err := regularFile(saved.Path)
	if err != nil || info == nil {
		return err
	}
	return os.Chmod(saved.Path, os.FileMode(saved.Mode).Perm())
}

func (s Switch) plutil(args ...string) (string, error) {
	return s.Run("/usr/bin/plutil", args...)
}

func (s Switch) setAgentHome(home string) error {
	if _, err := s.plutil("-extract", "EnvironmentVariables", "xml1", "-o", "-", s.Plist); err != nil {
		if _, err := s.plutil("-insert", "EnvironmentVariables", "-json", "{}", s.Plist); err != nil {
			return err
		}
	}
	_, err := s.plutil("-replace", "EnvironmentVariables.HOME", "-string", home, s.Plist)
	return err
}

func (s Switch) KeepAgentHome() (bool, error) {
	executable, err := s.Executable()
	if err != nil {
		return false, err
	}
	home := filepath.Join(filepath.Dir(executable), agentHomeFolder)
	probe := filepath.Join(home, "Library", "Safari", "CloudTabs.db")
	current, _ := s.plutil("-extract", "EnvironmentVariables.HOME", "raw", "-o", "-", s.Plist)
	if _, err := os.Stat(probe); err == nil && current == home {
		return false, nil
	}
	if err := os.MkdirAll(filepath.Dir(probe), 0o755); err != nil {
		return false, err
	}
	file, err := os.OpenFile(probe, os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return false, err
	}
	file.Close()
	if _, err := s.Run("/usr/sbin/chown", "-R", "root:wheel", home); err != nil {
		return false, err
	}
	if err := s.setAgentHome(home); err != nil {
		return false, err
	}
	if !s.Loaded() {
		return true, nil
	}
	if _, err := s.launchctl("bootout", s.service()); err != nil && s.Loaded() {
		return true, err
	}
	return true, s.Open()
}
