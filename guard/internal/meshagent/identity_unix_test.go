//go:build !windows

package meshagent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func modeOf(t *testing.T, path string) os.FileMode {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.Mode().Perm()
}

func TestTheAgentIdentityStaysPrivateUntilUninstallWhateverTheAgentIsCalled(t *testing.T) {
	for _, name := range []string{"meshagent", "HelpAgent"} {
		folder := t.TempDir()
		identity := filepath.Join(folder, name+".db")
		if err := os.WriteFile(identity, []byte("key"), 0o644); err != nil {
			t.Fatal(err)
		}
		agent := switchWith(&fakeLaunchd{executable: filepath.Join(folder, name)})
		if agent.IdentityFile() != identity {
			t.Fatalf("identity file %q, want %q", agent.IdentityFile(), identity)
		}
		saved := filepath.Join(t.TempDir(), "agent-identity.json")
		changed, err := agent.KeepIdentityPrivate(saved)
		if err != nil || !changed || modeOf(t, identity) != 0o600 {
			t.Fatalf("%s: changed=%v err=%v mode=%v", name, changed, err, modeOf(t, identity))
		}
		if changed, err := agent.KeepIdentityPrivate(saved); err != nil || changed {
			t.Fatalf("%s: a private identity changed again: %v %v", name, changed, err)
		}
		rewritten := identity + ".tmp"
		if err := os.WriteFile(rewritten, []byte("key"), 0o640); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(rewritten, 0o640); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(rewritten, identity); err != nil {
			t.Fatal(err)
		}
		if changed, err := agent.KeepIdentityPrivate(saved); err != nil || !changed || modeOf(t, identity) != 0o600 {
			t.Fatalf("%s: a rewritten identity was not closed again: %v %v", name, changed, err)
		}
		var record SavedIdentity
		data, err := os.ReadFile(saved)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(data, &record); err != nil || record.Path != identity || os.FileMode(record.Mode) != 0o644 {
			t.Fatalf("%s: saved %+v, %v", name, record, err)
		}
		if modeOf(t, saved) != 0o600 {
			t.Fatalf("%s: the record is %v", name, modeOf(t, saved))
		}
		if err := RestoreIdentity(saved); err != nil || modeOf(t, identity) != 0o644 {
			t.Fatalf("%s: restore %v, mode %v", name, err, modeOf(t, identity))
		}
	}
}

func TestAMissingIdentityIsNotAnErrorAndALinkIsRefused(t *testing.T) {
	folder := t.TempDir()
	agent := switchWith(&fakeLaunchd{executable: filepath.Join(folder, "HelpAgent")})
	saved := filepath.Join(t.TempDir(), "agent-identity.json")
	if changed, err := agent.KeepIdentityPrivate(saved); err != nil || changed {
		t.Fatalf("no file: %v %v", changed, err)
	}
	if err := RestoreIdentity(saved); err != nil {
		t.Fatalf("nothing saved: %v", err)
	}
	target := filepath.Join(folder, "other")
	if err := os.WriteFile(target, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, agent.IdentityFile()); err != nil {
		t.Fatal(err)
	}
	if _, err := agent.KeepIdentityPrivate(saved); err == nil || modeOf(t, target) != 0o644 {
		t.Fatalf("a link was followed: %v %v", err, modeOf(t, target))
	}
}

func homeTestSwitch(t *testing.T, launchd *fakeLaunchd) (Switch, string) {
	t.Helper()
	folder := filepath.Join(t.TempDir(), "meshagent")
	if err := os.MkdirAll(folder, 0o755); err != nil {
		t.Fatal(err)
	}
	plist := filepath.Join(folder, "meshagent.plist")
	content := `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Label</key><string>meshagent</string><key>ProgramArguments</key><array><string>` + filepath.Join(folder, "HelpAgent") + `</string></array><key>KeepAlive</key><true/></dict></plist>`
	if err := os.WriteFile(plist, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	agent := switchWith(launchd)
	agent.Plist = plist
	agent.Run = func(name string, args ...string) (string, error) {
		if name == "/usr/bin/plutil" {
			return run(name, args...)
		}
		return launchd.run(name, args...)
	}
	return agent, folder
}

func TestTheAgentHomeKeepsTheSettingsClosedAndIsAppliedOnce(t *testing.T) {
	if _, err := os.Stat("/usr/bin/plutil"); err != nil {
		t.Skip("plutil is not available")
	}
	launchd := &fakeLaunchd{loaded: true, enabled: true}
	agent, folder := homeTestSwitch(t, launchd)
	changed, err := agent.KeepAgentHome()
	if err != nil || !changed {
		t.Fatalf("changed=%v err=%v", changed, err)
	}
	home := filepath.Join(folder, "agent-home")
	if info, err := os.Stat(filepath.Join(home, "Library", "Safari", "CloudTabs.db")); err != nil || info.Size() != 0 {
		t.Fatalf("the probe file: %v %v", info, err)
	}
	value, err := run("/usr/bin/plutil", "-extract", "EnvironmentVariables.HOME", "raw", "-o", "-", agent.Plist)
	if err != nil || value != home {
		t.Fatalf("HOME %q, %v", value, err)
	}
	if label, err := run("/usr/bin/plutil", "-extract", "Label", "raw", "-o", "-", agent.Plist); err != nil || label != "meshagent" {
		t.Fatalf("the rest of the plist changed: %q %v", label, err)
	}
	joined := strings.Join(launchd.calls, "\n")
	for _, want := range []string{"/usr/sbin/chown -R root:wheel " + home, "/bin/launchctl bootout system/meshagent", "/bin/launchctl bootstrap system " + agent.Plist} {
		if !strings.Contains(joined, want) {
			t.Fatalf("no %q in:\n%s", want, joined)
		}
	}
	launchd.calls = nil
	changed, err = agent.KeepAgentHome()
	if err != nil || changed || len(launchd.calls) != 0 {
		t.Fatalf("a second run changed something: %v %v %v", changed, err, launchd.calls)
	}
}

func TestAStoppedAgentTakesTheHomeWithoutStarting(t *testing.T) {
	if _, err := os.Stat("/usr/bin/plutil"); err != nil {
		t.Skip("plutil is not available")
	}
	launchd := &fakeLaunchd{}
	agent, _ := homeTestSwitch(t, launchd)
	changed, err := agent.KeepAgentHome()
	if err != nil || !changed {
		t.Fatalf("changed=%v err=%v", changed, err)
	}
	for _, call := range launchd.calls {
		if strings.Contains(call, "bootstrap") || strings.Contains(call, "bootout") {
			t.Fatalf("a stopped agent was touched: %v", launchd.calls)
		}
	}
}

func TestAnExistingEnvironmentIsKept(t *testing.T) {
	if _, err := os.Stat("/usr/bin/plutil"); err != nil {
		t.Skip("plutil is not available")
	}
	agent, _ := homeTestSwitch(t, &fakeLaunchd{})
	if _, err := run("/usr/bin/plutil", "-insert", "EnvironmentVariables", "-json", `{"OTHER":"1"}`, agent.Plist); err != nil {
		t.Fatal(err)
	}
	if _, err := agent.KeepAgentHome(); err != nil {
		t.Fatal(err)
	}
	if value, err := run("/usr/bin/plutil", "-extract", "EnvironmentVariables.OTHER", "raw", "-o", "-", agent.Plist); err != nil || value != "1" {
		t.Fatalf("OTHER %q, %v", value, err)
	}
}
