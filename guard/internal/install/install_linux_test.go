//go:build linux

package install

import (
	"encoding/xml"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/config"
)

type policyFile struct {
	Actions []struct {
		ID       string `xml:"id,attr"`
		Message  string `xml:"message"`
		Defaults struct {
			Any      string `xml:"allow_any"`
			Inactive string `xml:"allow_inactive"`
			Active   string `xml:"allow_active"`
		} `xml:"defaults"`
	} `xml:"action"`
}

func TestThePolkitActionAsksThePersonEveryTimeAndOnlyAtTheConsole(t *testing.T) {
	var policy policyFile
	if err := xml.Unmarshal([]byte(PolkitPolicy()), &policy); err != nil {
		t.Fatal(err)
	}
	if len(policy.Actions) != 1 {
		t.Fatalf("actions %+v", policy.Actions)
	}
	action := policy.Actions[0]
	if action.ID != "org.example.itsupport.guard.approve" || action.Message != "$(guard.summary)" {
		t.Fatalf("action %+v", action)
	}
	if action.Defaults.Any != "no" || action.Defaults.Inactive != "no" || action.Defaults.Active != "auth_self" {
		t.Fatalf("defaults %+v", action.Defaults)
	}
}

func TestTheHelperStartsAsThePersonSoItWorksWhereMachinedDoesNot(t *testing.T) {
	var command []string
	session := Session{Layout: config.LinuxLayout(), UserRun: func(name string, args ...string) (string, error) {
		command = append([]string{name}, args...)
		return "", nil
	}}
	if err := session.inSession(1001, "stop", "--no-block", "helper"); err != nil {
		t.Fatal(err)
	}
	line := strings.Join(command, " ")
	if !strings.HasPrefix(line, "/usr/sbin/runuser -u ") || !strings.HasSuffix(line, "-- /usr/bin/env -i PATH=/usr/bin:/bin XDG_RUNTIME_DIR=/run/user/1001 /usr/bin/systemctl --user stop --no-block helper") {
		t.Fatal(line)
	}
}

func TestTheUnitsRunFromTheProgramFolderAndTheHelperNeedsNoDesktopSession(t *testing.T) {
	session := Session{Layout: config.LinuxLayout()}
	if !strings.Contains(session.DaemonUnitFile(), "ExecStart=/opt/it-support-guard/guard run\n") {
		t.Fatal(session.DaemonUnitFile())
	}
	for _, line := range []string{"Restart=always", "NoNewPrivileges=true", "PrivateTmp=true", "UMask=0077"} {
		if !strings.Contains(session.DaemonUnitFile(), line) {
			t.Fatalf("the daemon unit misses %s", line)
		}
	}
	helper := session.HelperUnitFile()
	for _, line := range []string{"ExecStart=/opt/it-support-guard/guard-helper\n", "WantedBy=default.target"} {
		if !strings.Contains(helper, line) {
			t.Fatalf("the helper unit misses %s", line)
		}
	}
	if strings.Contains(helper, "graphical-session") {
		t.Fatal("i3 and sway never reach graphical-session.target")
	}
}

func TestInstallAndUninstallNeedRoot(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("running as root")
	}
	session := Session{Layout: config.LinuxLayout()}
	if err := session.Install(os.Stdout); err == nil || err.Error() != "run this as root" {
		t.Fatalf("install: %v", err)
	}
	if err := session.Uninstall(); err == nil || err.Error() != "run this as root" {
		t.Fatalf("uninstall: %v", err)
	}
}

func TestAPackageNotOwnedByRootIsNotCopied(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("running as root")
	}
	file := filepath.Join(t.TempDir(), "guard")
	os.WriteFile(file, nil, 0o755)
	if err := checkSource(file); err == nil {
		t.Fatal("a file of a person was accepted")
	}
}
