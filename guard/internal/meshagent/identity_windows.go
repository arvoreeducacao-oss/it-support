package meshagent

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"golang.org/x/sys/windows"
)

const (
	PrivateIdentity = "D:P" + privateEntries
	privateEntries  = "(A;;FA;;;SY)(A;;FA;;;BA)"
)

var inheritedEntry = regexp.MustCompile(`\([^;()]*;[^;()]*ID[^;()]*;[^()]*\)`)

type SavedIdentity struct {
	Path        string `json:"path"`
	Permissions string `json:"permissions"`
}

func (s Service) IdentityFile() string {
	executable, _ := s.Executable()
	return strings.TrimSuffix(executable, filepath.Ext(executable)) + ".db"
}

func entriesOf(sddl string) string {
	if start := strings.Index(sddl, "("); start >= 0 {
		return sddl[start:]
	}
	return ""
}

func isPrivate(sddl string) bool {
	flags := strings.TrimPrefix(sddl[:len(sddl)-len(entriesOf(sddl))], "D:")
	return strings.HasPrefix(sddl, "D:") && strings.Contains(flags, "P") && entriesOf(sddl) == privateEntries
}

func permissionsOf(path string) (string, error) {
	descriptor, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return "", err
	}
	return descriptor.String(), nil
}

func setPermissions(path, sddl string, protected bool) error {
	descriptor, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return err
	}
	dacl, _, err := descriptor.DACL()
	if err != nil {
		return err
	}
	information := windows.SECURITY_INFORMATION(windows.DACL_SECURITY_INFORMATION | windows.UNPROTECTED_DACL_SECURITY_INFORMATION)
	if protected {
		information = windows.DACL_SECURITY_INFORMATION | windows.PROTECTED_DACL_SECURITY_INFORMATION
	}
	return windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, information, nil, nil, dacl, nil)
}

func regularFile(path string) (bool, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !info.Mode().IsRegular() {
		return false, fmt.Errorf("%s is not a regular file", path)
	}
	return true, nil
}

func (s Service) KeepIdentityPrivate(savedPath string) (bool, error) {
	path := s.IdentityFile()
	exists, err := regularFile(path)
	if err != nil || !exists {
		return false, err
	}
	current, err := permissionsOf(path)
	if err != nil {
		return false, err
	}
	if isPrivate(current) {
		return false, nil
	}
	if _, err := os.Stat(savedPath); errors.Is(err, fs.ErrNotExist) {
		data, err := json.Marshal(SavedIdentity{Path: path, Permissions: current})
		if err != nil {
			return false, err
		}
		if err := os.WriteFile(savedPath, data, 0o600); err != nil {
			return false, err
		}
	}
	return true, setPermissions(path, PrivateIdentity, true)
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
	exists, err := regularFile(saved.Path)
	if err != nil || !exists {
		return err
	}
	descriptor, err := windows.SecurityDescriptorFromString(saved.Permissions)
	if err != nil {
		return err
	}
	control, _, err := descriptor.Control()
	if err != nil {
		return err
	}
	if control&windows.SE_DACL_PROTECTED != 0 {
		return setPermissions(saved.Path, saved.Permissions, true)
	}
	return setPermissions(saved.Path, "D:"+inheritedEntry.ReplaceAllString(entriesOf(saved.Permissions), ""), false)
}
