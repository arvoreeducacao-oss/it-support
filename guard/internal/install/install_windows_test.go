package install

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestOnlyExtractedFilesUsersCannotChangeAreCopiedIntoPlace(t *testing.T) {
	if !Elevated() {
		t.Skip("needs SYSTEM or an elevated administrator, like guard install")
	}
	dir := t.TempDir()
	helper := filepath.Join(dir, "helper")
	if err := os.MkdirAll(helper, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{filepath.Join(dir, "guard.exe"), filepath.Join(helper, "guard-helper.exe")} {
		if err := os.WriteFile(path, []byte("x"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := applyFolderSecurity(dir, "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1301bf;;;BU)"); err != nil {
		t.Fatal(err)
	}
	if err := checkSource(dir); err == nil || !strings.Contains(err.Error(), "not safe to copy") {
		t.Fatalf("a package the Users group can change was accepted: %v", err)
	}
	if err := Protect(dir); err != nil {
		t.Fatal(err)
	}
	if err := checkSource(dir); err != nil {
		t.Fatalf("a package only SYSTEM and Administrators can change was refused: %v", err)
	}
	staging := filepath.Join(dir, "staging")
	if err := createProtected(staging); err != nil {
		t.Fatal(err)
	}
	descriptor, err := windows.GetNamedSecurityInfo(staging, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	if text := descriptor.String(); !strings.Contains(text, "D:P") || strings.Contains(text, ";BU)") || strings.Contains(text, ";WD)") || strings.Contains(text, ";AU)") {
		t.Fatalf("the staging folder is open to others: %s", text)
	}
}

func TestItemsInTheDataFolderThatOnlySystemCannotChangeAreRemoved(t *testing.T) {
	if !Elevated() {
		t.Skip("needs SYSTEM or an elevated administrator, like guard install")
	}
	dir := t.TempDir()
	data := filepath.Join(dir, "data")
	if err := createProtected(data); err != nil {
		t.Fatal(err)
	}
	write := func(path string) {
		if err := os.WriteFile(path, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	openToUsers := func(path, sddl string) {
		if err := applyFolderSecurity(path, sddl); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(data, "approval-keys.json"))
	write(filepath.Join(data, "window.json"))
	openToUsers(filepath.Join(data, "window.json"), "D:P(A;;FA;;;SY)(A;;FA;;;BU)")
	logs := filepath.Join(data, "logs")
	if err := os.Mkdir(logs, 0o700); err != nil {
		t.Fatal(err)
	}
	write(filepath.Join(logs, "guard.log"))
	write(filepath.Join(logs, "security.log"))
	openToUsers(filepath.Join(logs, "security.log"), "D:P(A;;FA;;;SY)(A;;0x1301bf;;;BU)")
	planted := filepath.Join(data, "planted")
	if err := os.Mkdir(planted, 0o700); err != nil {
		t.Fatal(err)
	}
	write(filepath.Join(planted, "installed.json"))
	openToUsers(planted, "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BU)")
	outside := filepath.Join(dir, "outside")
	if err := os.Mkdir(outside, 0o700); err != nil {
		t.Fatal(err)
	}
	write(filepath.Join(outside, "keep.txt"))
	if output, err := exec.Command("cmd", "/c", "mklink", "/J", filepath.Join(data, "junction"), outside).CombinedOutput(); err != nil {
		t.Fatalf("mklink: %v %s", err, output)
	}

	removed, err := removeUntrusted(data)
	if err != nil {
		t.Fatal(err)
	}
	slices.Sort(removed)
	want := []string{"junction", filepath.Join("logs", "security.log"), "planted", "window.json"}
	if !slices.Equal(removed, want) {
		t.Fatalf("removed %q, want %q", removed, want)
	}
	for _, path := range []string{filepath.Join(data, "approval-keys.json"), filepath.Join(logs, "guard.log"), filepath.Join(outside, "keep.txt")} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("%s should still be there: %v", path, err)
		}
	}
	for _, path := range []string{filepath.Join(data, "window.json"), filepath.Join(logs, "security.log"), planted, filepath.Join(data, "junction")} {
		if _, err := os.Lstat(path); err == nil {
			t.Fatalf("%s is still there", path)
		}
	}
}

func TestACopyNeverWritesOverAFileThatIsAlreadyThere(t *testing.T) {
	dir := t.TempDir()
	source := filepath.Join(dir, "guard.exe")
	planted := filepath.Join(dir, "guard-copy.exe")
	if err := os.WriteFile(source, []byte("guard"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(planted, []byte("planted"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := copyFile(source, planted); err == nil {
		t.Fatal("the copy wrote over a file someone placed first")
	}
	if data, _ := os.ReadFile(planted); string(data) != "planted" {
		t.Fatalf("the planted file now holds %q", data)
	}
}

func TestTheProgramFolderIsReplacedOnceTheHelperLetsGoOfIt(t *testing.T) {
	dir := t.TempDir()
	folder := filepath.Join(dir, "IT Support Guard")
	if err := os.Mkdir(folder, 0o755); err != nil {
		t.Fatal(err)
	}
	running := filepath.Join(folder, "guard-helper.exe")
	if err := os.WriteFile(running, []byte("x"), 0o755); err != nil {
		t.Fatal(err)
	}
	held, err := os.Open(running)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(folder, folder+".old"); err == nil {
		t.Skip("this Windows lets a folder with an open file be renamed")
	}
	go func() {
		time.Sleep(1500 * time.Millisecond)
		held.Close()
	}()
	if err := renameWhenFree(folder, folder+".old"); err != nil {
		t.Fatalf("the folder was not replaced after the file closed: %v", err)
	}
}
