//go:build darwin

package daemon

import (
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/brand"
)

func TestOnlyTheSignedHelperAtItsPathPassesThePeerCheck(t *testing.T) {
	bundle, err := filepath.Abs("../../dist/macos/package/Helper.app")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(bundle); err != nil {
		t.Skip("build the package first with scripts/build-macos.sh")
	}
	dir, err := os.MkdirTemp("/tmp", "guard-peer-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	for _, requirement := range []string{"", `identifier "` + brand.HelperID() + `"`} {
		accepted, rejected := peerVerdicts(t, dir, bundle, requirement)
		if !accepted || !rejected {
			t.Fatalf("requirement %q: helper accepted=%v, test process rejected=%v", requirement, accepted, rejected)
		}
	}
	accepted, _ := peerVerdicts(t, dir, bundle, `identifier "org.example.someone.else"`)
	if accepted {
		t.Fatal("a helper that does not meet the requirement was accepted")
	}
	if err := CheckCodeRequirement(bundle, `identifier "`+brand.HelperID()+`"`); err != nil {
		t.Fatal(err)
	}
	built, err := exec.Command(filepath.Join(filepath.Dir(bundle), "guard"), "version").Output()
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(built)), "\n")
	if len(lines) != 2 || !strings.Contains(lines[1], "cdhash H") {
		t.Fatalf("the built guard carries no helper requirement: %q", built)
	}
	if err := CheckCodeRequirement(bundle, lines[1]); err != nil {
		t.Fatalf("the built helper fails the requirement built into the guard: %v", err)
	}
	if accepted, rejected := peerVerdicts(t, dir, bundle, lines[1]); !accepted || !rejected {
		t.Fatalf("with the built requirement: helper accepted=%v, test process rejected=%v", accepted, rejected)
	}
	if err := CheckCodeRequirement(bundle, `identifier "org.example.someone.else"`); err == nil {
		t.Fatal("the static check accepted the wrong identifier")
	}
}

func peerVerdicts(t *testing.T, dir, bundle, requirement string) (bool, bool) {
	t.Helper()
	socket := filepath.Join(dir, "helper.sock")
	hub, err := ListenHelpers(socket, MacPeerVerifier(bundle, requirement))
	if err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	impostor, err := net.Dial("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer impostor.Close()
	rejected := false
	select {
	case event := <-hub.Events:
		rejected = event.Kind == helperRejected
	case <-time.After(5 * time.Second):
		t.Fatal("no verdict for the test process")
	}
	helper := exec.Command(filepath.Join(bundle, "Contents/MacOS", brand.HelperName), "--socket", socket)
	if err := helper.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		helper.Process.Kill()
		helper.Wait()
	}()
	select {
	case event := <-hub.Events:
		if event.Kind == helperConnected {
			event.Helper.Close()
			return event.Helper.Session == uint32(os.Getuid()) && event.Helper.PID == helper.Process.Pid, rejected
		}
		return false, rejected
	case <-time.After(10 * time.Second):
		t.Fatal("the helper never connected")
	}
	return false, rejected
}

func TestTheBuiltHelperCreatesASecureEnclaveApprovalKey(t *testing.T) {
	helper, err := filepath.Abs("../../dist/macos/package/Helper.app/Contents/MacOS/" + brand.HelperName)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(helper); err != nil {
		t.Skip("build the package first with scripts/build-macos.sh")
	}
	output, err := exec.Command(helper, "--enroll").Output()
	if err != nil {
		t.Skipf("no Secure Enclave here: %v", err)
	}
	var key ApprovalKey
	if err := json.Unmarshal(output, &key); err != nil {
		t.Fatalf("enroll printed %q", output)
	}
	if _, err := key.publicKey(); err != nil {
		t.Fatal(err)
	}
	if approvalIsValid(key, "it-support-guard-approval-v1\nreq\n\n0\nx", "MEUCIQ") {
		t.Fatal("a made-up signature verified")
	}
}

func TestAMacWithoutASecureEnclaveIsNamedInTheLog(t *testing.T) {
	missing := exec.Command("/bin/sh", "-c", "echo 'no Secure Enclave' >&2; exit 4").Run()
	if err := describeEnrollFailure(missing, "no Secure Enclave\n"); err != ErrNoSecureEnclave {
		t.Fatalf("got %v", err)
	}
	other := exec.Command("/bin/sh", "-c", "exit 3").Run()
	if err := describeEnrollFailure(other, "boom\n"); err == ErrNoSecureEnclave || !strings.Contains(err.Error(), "boom") {
		t.Fatalf("got %v", err)
	}
}

func TestTheSessionListHasThePersonAtTheScreen(t *testing.T) {
	uid, ok := MacConsoleUID()
	if !ok {
		t.Skip("nobody is at the screen")
	}
	for _, listed := range MacSessionUIDs() {
		if listed == 0 {
			t.Fatal("root is listed as a session")
		}
		if listed == uid {
			return
		}
	}
	t.Fatalf("the person at the screen (%d) is not in %v", uid, MacSessionUIDs())
}
