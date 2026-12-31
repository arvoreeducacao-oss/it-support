//go:build !windows

package config

import (
	"fmt"
	"os"
	"syscall"
)

func RequireRootOwned(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != 0 || info.Mode().Perm()&0o022 != 0 {
		return fmt.Errorf("%s must belong to root and be writable only by root", path)
	}
	return nil
}
