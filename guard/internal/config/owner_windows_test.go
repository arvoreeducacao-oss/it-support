package config

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func protect(t *testing.T, path, sddl string) {
	t.Helper()
	descriptor, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		t.Fatal(err)
	}
	dacl, _, err := descriptor.DACL()
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil); err != nil {
		t.Fatal(err)
	}
}

func TestOnlyFilesThatUsersCannotChangeAreTrusted(t *testing.T) {
	if !windows.GetCurrentProcessToken().IsElevated() {
		t.Skip("needs SYSTEM or an elevated administrator, like the guard")
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "config.json")
	if err := os.WriteFile(path, []byte("{}"), 0o644); err != nil {
		t.Fatal(err)
	}
	protect(t, dir, "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1301bf;;;BU)")
	if err := RequireRootOwned(path); err == nil {
		t.Fatal("a file the Users group may change was trusted")
	}
	protect(t, dir, "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)")
	if err := RequireRootOwned(path); err != nil {
		t.Fatalf("a file only SYSTEM and Administrators may change was refused: %v", err)
	}
	protect(t, path, "D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;WD)")
	if err := RequireRootOwned(path); err == nil {
		t.Fatal("a file everyone may change was trusted")
	}
}
