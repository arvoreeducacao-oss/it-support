package meshagent

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

type agentAt struct {
	fakeServices
	path string
}

func (a *agentAt) Executable(string) (string, error) {
	return a.path, nil
}

func TestOnlyAProtectedListOfSystemAndAdministratorsCountsAsPrivate(t *testing.T) {
	for sddl, want := range map[string]bool{
		"D:P(A;;FA;;;SY)(A;;FA;;;BA)":                          true,
		"D:PAI(A;;FA;;;SY)(A;;FA;;;BA)":                        true,
		"D:AI(A;;FA;;;SY)(A;;FA;;;BA)":                         false,
		"D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;BU)":        false,
		"D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;0x1200a9;;;BU)": false,
	} {
		if isPrivate(sddl) != want {
			t.Errorf("%s private=%v, want %v", sddl, !want, want)
		}
	}
}

func TestTheAgentIdentityStaysReadableOnlyBySystemAndAdministratorsUntilUninstall(t *testing.T) {
	folder := filepath.Join(t.TempDir(), "Mesh Agent")
	if err := os.Mkdir(folder, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := setPermissions(folder, "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;OW)(A;OICI;0x1200a9;;;BU)", true); err != nil {
		t.Fatal(err)
	}
	executable := filepath.Join(folder, "MeshAgent.exe")
	identity := filepath.Join(folder, "MeshAgent.db")
	for _, path := range []string{executable, identity} {
		if err := os.WriteFile(path, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	before, err := permissionsOf(identity)
	if err != nil {
		t.Fatal(err)
	}
	users, _ := windows.CreateWellKnownSid(windows.WinBuiltinUsersSid)
	if !strings.Contains(before, ";BU)") {
		t.Fatalf("the test folder does not let Users read: %s (%s)", before, users)
	}
	agent := Service{Name: "Mesh Agent", Manager: &agentAt{path: executable}}
	if agent.IdentityFile() != identity {
		t.Fatalf("identity file %q", agent.IdentityFile())
	}
	saved := filepath.Join(t.TempDir(), "agent-identity.json")

	changed, err := agent.KeepIdentityPrivate(saved)
	if err != nil || !changed {
		t.Fatalf("changed=%v err=%v", changed, err)
	}
	if now, _ := permissionsOf(identity); !isPrivate(now) {
		t.Fatalf("the identity is %s, want %s", now, PrivateIdentity)
	}
	if program, _ := permissionsOf(executable); !strings.Contains(program, ";BU)") {
		t.Fatalf("the agent program lost the Users read and run: %s", program)
	}
	if changed, err := agent.KeepIdentityPrivate(saved); err != nil || changed {
		t.Fatalf("an identity already private changed again: %v %v", changed, err)
	}

	rewritten := identity + ".tmp"
	if err := os.WriteFile(rewritten, []byte("y"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(rewritten, identity); err != nil {
		t.Fatal(err)
	}
	if now, _ := permissionsOf(identity); isPrivate(now) {
		t.Fatal("the rewritten identity did not take the folder's permissions, so the test proves nothing")
	}
	if changed, err := agent.KeepIdentityPrivate(saved); err != nil || !changed {
		t.Fatalf("an identity the agent rewrote was not made private again: %v %v", changed, err)
	}

	if err := RestoreIdentity(saved); err != nil {
		t.Fatal(err)
	}
	if after, _ := permissionsOf(identity); after != before {
		t.Fatalf("uninstall left %s, the agent had %s", after, before)
	}
}
