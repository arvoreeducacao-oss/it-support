//go:build linux

package daemon

import (
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/request"
)

func dialPair(t *testing.T) (net.Conn, net.Conn) {
	t.Helper()
	path := filepath.Join(shortTempDir(t), "helper.sock")
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	client, err := net.Dial("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { client.Close() })
	server, err := listener.AcceptUnix()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { server.Close() })
	return server, client
}

func TestThePeerCheckAcceptsOnlyTheHelperOfAPerson(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	server, _ := dialPair(t)
	peer, err := LinuxPeerVerifier(self)(server)
	if os.Getuid() == 0 {
		if err == nil || !strings.Contains(err.Error(), "root") {
			t.Fatalf("root was accepted: %v", err)
		}
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	if peer.Session != uint32(os.Getuid()) || peer.Account != strconv.Itoa(os.Getuid()) || peer.PID != os.Getpid() {
		t.Fatalf("peer %+v", peer)
	}
}

func TestAnotherProgramOfThePersonIsRefused(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("needs a person")
	}
	server, _ := dialPair(t)
	if _, err := LinuxPeerVerifier("/opt/it-support-guard/guard-helper")(server); err == nil || !strings.Contains(err.Error(), "not the guard helper") {
		t.Fatalf("error %v", err)
	}
}

func TestASessionWithNoScopeIsRefusedByName(t *testing.T) {
	_, err := sessionProcess(Console{UID: 1000})
	if err == nil || !strings.Contains(err.Error(), "no scope") {
		t.Fatalf("err %v", err)
	}
}

func TestTheCallForTheHelpersAgentNamesTheRequestInTheMessage(t *testing.T) {
	details := map[string]string{"guard.summary": "Confirme"}
	marked := agentDetails(details, request.Prompt{ID: "req-1", Nonce: "nonce"})
	if marked["guard.summary"] != "Confirme"+request.AgentMark("req-1", "nonce") {
		t.Fatalf("marked %v", marked)
	}
	if details["guard.summary"] != "Confirme" {
		t.Fatal("the desktop's own dialog must keep the plain text")
	}
}

func TestTheUnlockCarriesTheWholeRequest(t *testing.T) {
	details := unlockDetails(ApprovalCheck{
		Prompt:   request.Prompt{ID: "req-1", Kind: "screen", Asker: "operator", Nonce: "nonce", GrantHash: "hash", OperatorEmail: "ana@example.com"},
		Minutes:  30,
		Deadline: 1793405000,
	})
	if details["guard.id"] != "req-1" || details["guard.kind"] != "screen" || details["guard.nonce"] != "nonce" || details["guard.grant"] != "hash" || details["guard.deadline"] != "1793405000" {
		t.Fatalf("details %v", details)
	}
	if !strings.Contains(details["guard.summary"], "ana@example.com") {
		t.Fatalf("details %v", details)
	}
}
