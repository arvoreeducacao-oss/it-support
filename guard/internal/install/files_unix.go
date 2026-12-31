//go:build !windows

package install

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

func rootOnly(info os.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && stat.Uid == 0 && info.Mode().Perm()&0o022 == 0
}

func writeRootFile(path, content string, mode os.FileMode) error {
	if err := os.WriteFile(path, []byte(content), mode); err != nil {
		return err
	}
	if err := os.Chown(path, 0, 0); err != nil {
		return err
	}
	return os.Chmod(path, mode)
}

func requireRoot() error {
	if os.Geteuid() != 0 {
		return errors.New("run this as root")
	}
	return nil
}

func removeUntrusted(dir string, trusted func(os.FileInfo) bool) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var removed []string
	for _, entry := range entries {
		path := filepath.Join(dir, entry.Name())
		info, err := os.Lstat(path)
		if err == nil && info.Mode()&os.ModeSymlink == 0 && trusted(info) {
			if !info.IsDir() {
				continue
			}
			inside, err := removeUntrusted(path, trusted)
			for _, name := range inside {
				removed = append(removed, filepath.Join(entry.Name(), name))
			}
			if err != nil {
				return removed, err
			}
			continue
		}
		if err := os.RemoveAll(path); err != nil {
			return removed, fmt.Errorf("%s does not belong to root and could not be removed: %w", path, err)
		}
		removed = append(removed, entry.Name())
	}
	return removed, nil
}
