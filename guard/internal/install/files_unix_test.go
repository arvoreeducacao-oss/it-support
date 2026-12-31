//go:build !windows

package install

import (
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"testing"
)

func TestOnlyWhatRootOwnsStaysInTheDataFolder(t *testing.T) {
	dir := t.TempDir()
	keep := filepath.Join(dir, "config.json")
	planted := filepath.Join(dir, "window.json")
	folder := filepath.Join(dir, "logs")
	inner := filepath.Join(folder, "planted")
	link := filepath.Join(dir, "device-key.pem")
	os.WriteFile(keep, []byte("{}"), 0o600)
	os.WriteFile(planted, []byte("{}"), 0o644)
	os.Mkdir(folder, 0o700)
	os.WriteFile(inner, nil, 0o644)
	os.Symlink(keep, link)
	trusted := func(info os.FileInfo) bool { return info.Mode().Perm() == 0o600 || info.Mode().Perm() == 0o700 }
	removed, err := removeUntrusted(dir, trusted)
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(removed)
	want := []string{"device-key.pem", filepath.Join("logs", "planted"), "window.json"}
	if !reflect.DeepEqual(removed, want) {
		t.Fatalf("removed %v", removed)
	}
	if _, err := os.Stat(keep); err != nil {
		t.Fatalf("a root file was removed: %v", err)
	}
}
