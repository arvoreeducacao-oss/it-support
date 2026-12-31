//go:build darwin

package install

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/config"
)

func TestTheLaunchdFilesAreValidPlists(t *testing.T) {
	plutil, err := exec.LookPath("plutil")
	if err != nil {
		t.Skip("plutil is not available")
	}
	session := Session{Layout: config.MacLayout()}
	dir := t.TempDir()
	for name, content := range map[string]string{"daemon.plist": session.daemonPlist(), "helper.plist": session.helperPlist()} {
		path := filepath.Join(dir, name)
		os.WriteFile(path, []byte(content), 0o644)
		if output, err := exec.Command(plutil, "-lint", path).CombinedOutput(); err != nil {
			t.Fatalf("%s: %s", name, output)
		}
		output, err := exec.Command(plutil, "-extract", "ProgramArguments.0", "raw", path).CombinedOutput()
		if err != nil {
			t.Fatalf("%s: %s", name, output)
		}
		if !strings.HasPrefix(strings.TrimSpace(string(output)), "/Library/Application Support/IT Support Guard/") {
			t.Fatalf("%s runs %s", name, output)
		}
	}
	if !strings.Contains(session.helperPlist(), "<string>Aqua</string>") {
		t.Fatal("the helper is not limited to the graphical session")
	}
}

func TestInstallAndUninstallNeedRoot(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("running as root")
	}
	session := Session{Layout: config.MacLayout()}
	if err := session.Install(os.Stdout); err == nil || err.Error() != "run this as root" {
		t.Fatalf("install: %v", err)
	}
	if err := session.Uninstall(); err == nil || err.Error() != "run this as root" {
		t.Fatalf("uninstall: %v", err)
	}
}

func TestOnlyFilesNobodyElseCanWriteAreCopiedIntoPlace(t *testing.T) {
	ownedByMe := func(info os.FileInfo) bool {
		stat, ok := info.Sys().(*syscall.Stat_t)
		return ok && int(stat.Uid) == os.Getuid() && info.Mode().Perm()&0o022 == 0
	}
	dir := t.TempDir()
	os.Chmod(dir, 0o700)
	executable := filepath.Join(dir, "guard")
	bundle := filepath.Join(dir, "Helper.app")
	os.WriteFile(executable, []byte("binary"), 0o755)
	os.MkdirAll(filepath.Join(bundle, "Contents", "MacOS"), 0o755)
	helper := filepath.Join(bundle, "Contents", "MacOS", "helper")
	os.WriteFile(helper, []byte("helper"), 0o755)
	if err := checkSource(executable, bundle, ownedByMe); err != nil {
		t.Fatalf("a clean tree was refused: %v", err)
	}
	os.Chmod(helper, 0o775)
	if err := checkSource(executable, bundle, ownedByMe); err == nil || !strings.Contains(err.Error(), "helper") {
		t.Fatalf("a group-writable helper was accepted: %v", err)
	}
	os.Chmod(helper, 0o755)
	os.Chmod(dir, 0o777)
	if err := checkSource(executable, bundle, ownedByMe); err == nil {
		t.Fatal("a folder others can write was accepted")
	}
	if err := checkSource(executable, bundle, rootOnly); err == nil && os.Geteuid() != 0 {
		t.Fatal("files owned by a person passed as root files")
	}
}

func TestEveryLoggedInPersonGetsTheHelperBackAfterAReinstall(t *testing.T) {
	var calls []string
	session := Session{
		Layout:      config.MacLayout(),
		SessionUIDs: func() []uint32 { return []uint32{501, 502} },
		Run: func(name string, args ...string) (string, error) {
			calls = append(calls, strings.Join(append([]string{name}, args...), " "))
			return "", nil
		},
	}
	if problems := session.loadHelpers(); len(problems) != 0 {
		t.Fatalf("problems %v", problems)
	}
	session.unloadHelpers()
	plist := session.Layout.HelperPlist
	want := []string{
		"/bin/launchctl bootout gui/501/org.example.itsupport.guard.helper",
		"/bin/launchctl bootstrap gui/501 " + plist,
		"/bin/launchctl bootout gui/502/org.example.itsupport.guard.helper",
		"/bin/launchctl bootstrap gui/502 " + plist,
		"/bin/launchctl bootout gui/501/org.example.itsupport.guard.helper",
		"/bin/launchctl bootout gui/502/org.example.itsupport.guard.helper",
	}
	if strings.Join(calls, "\n") != strings.Join(want, "\n") {
		t.Fatalf("launchctl calls:\n%s\nwant:\n%s", strings.Join(calls, "\n"), strings.Join(want, "\n"))
	}
}

func TestTheDaemonStartsEvenWhileLaunchdIsStillStoppingTheOldOne(t *testing.T) {
	attempts := 0
	session := Session{
		Layout: config.MacLayout(),
		Run: func(name string, args ...string) (string, error) {
			attempts++
			if attempts < 3 {
				return "", errors.New("Bootstrap failed: 5: Input/output error")
			}
			return "", nil
		},
	}
	if err := session.startDaemon(); err != nil || attempts != 3 {
		t.Fatalf("attempts %d, error %v", attempts, err)
	}
}
