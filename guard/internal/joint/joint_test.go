//go:build joint && !windows

package joint

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/user"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/config"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/daemon"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/devicekey"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/grantsigner"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/guardlog"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/install"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/panel"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/signedgrant"
)

type switchedOff struct {
	mu     sync.Mutex
	opens  int
	closes int
}

func (a *switchedOff) Open() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.opens++
	return nil
}

func (a *switchedOff) Close() (bool, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.closes++
	return false, nil
}

func (a *switchedOff) Executable() (string, error) {
	return "/usr/local/mesh_services/Example/meshagent/HelpAgent", nil
}

func (a *switchedOff) counts() (int, int) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.opens, a.closes
}

type devStatus struct {
	Guard struct {
		Version    string `json:"version"`
		LastSeenAt string `json:"lastSeenAt"`
	} `json:"guard"`
	Open    bool `json:"open"`
	OpenFor bool `json:"openFor"`
	Ended   []struct {
		ID string `json:"id"`
		By string `json:"by"`
	} `json:"ended"`
	Requests []struct {
		ID          string  `json:"id"`
		Status      string  `json:"status"`
		DecidedUser *string `json:"decided_user"`
	} `json:"requests"`
	Registro []string `json:"registro"`
}

func call(t *testing.T, method, address string, body any) []byte {
	t.Helper()
	var payload io.Reader
	if body != nil {
		data, _ := json.Marshal(body)
		payload = bytes.NewReader(data)
	}
	request, _ := http.NewRequest(method, address, payload)
	request.Header.Set("content-type", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	data, _ := io.ReadAll(response.Body)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("%s %s answered %d: %s", method, address, response.StatusCode, data)
	}
	return data
}

func TestTheDaemonAndThePanelAgreeEndToEnd(t *testing.T) {
	base := os.Getenv("GUARD_JOINT_PANEL")
	if base == "" {
		t.Skip("set GUARD_JOINT_PANEL to the local panel, such as http://127.0.0.1:8097")
	}
	suffix := make([]byte, 4)
	rand.Read(suffix)
	node := "node//joint-" + hex.EncodeToString(suffix)
	dir, err := os.MkdirTemp("/tmp", "guard-joint-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)

	key, created, err := devicekey.LoadOrCreate(filepath.Join(dir, "device-key.pem"))
	if err != nil || !created {
		t.Fatalf("device key: created=%v err=%v", created, err)
	}
	line, err := install.KeyLine(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	output := "Installing the guard\n" + line + "\nThe MeshCentral agent stops in two minutes.\n"
	t.Logf("1. the panel reads the install output: %s", call(t, http.MethodPost, base+"/dev/install-output", map[string]string{"node": node, "output": output}))

	root, err := grantsigner.New("rosa@example.com")
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{Panel: base, Node: node, Origin: grantsigner.Origin, RPID: grantsigner.RPID, RootKeys: []json.RawMessage{root.PublicEntry()}, WindowSeconds: 1800}
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	verifier, err := signedgrant.NewVerifier(cfg.Origin, cfg.RPID, cfg.RootKeys)
	if err != nil {
		t.Fatal(err)
	}
	client, err := panel.New(cfg.Panel, cfg.Node, key)
	if err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(dir, "guard.log")
	log, err := guardlog.Open(logPath)
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	securityPath := filepath.Join(dir, "security.log")
	security, err := guardlog.Open(securityPath)
	if err != nil {
		t.Fatal(err)
	}
	defer security.Close()
	socket := filepath.Join(dir, "run", "helper.sock")
	uid := uint32(os.Getuid())
	person, err := user.Current()
	if err != nil {
		t.Fatal(err)
	}
	hub, err := daemon.ListenHelpers(socket, func(net.Conn) (daemon.Peer, error) {
		return daemon.Peer{Session: uid, Account: person.Uid, PID: os.Getpid(), User: person.Username}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	agent := &switchedOff{}
	approvalKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	done := make(chan struct{})
	go func() {
		daemon.New(daemon.Options{
			Config:          cfg,
			Layout:          config.Layout{WindowPath: filepath.Join(dir, "window.json"), InstalledPath: filepath.Join(dir, "installed.json"), SocketPath: socket},
			Verifier:        verifier,
			Panel:           client,
			Agent:           agent,
			Log:             log,
			Security:        security,
			Hub:             hub,
			Version:         "joint-test",
			ConsoleSession:  func() (uint32, bool) { return uid, true },
			EnrollOnConnect: true,
			Enroll: func(context.Context, daemon.Peer) (daemon.ApprovalKey, error) {
				point, _ := approvalKey.PublicKey.Bytes()
				return daemon.ApprovalKey{PublicKey: base64.RawURLEncoding.EncodeToString(point), Blob: "c3RhbmQtaW4"}, nil
			},
		}).Run(ctx)
		close(done)
	}()

	conn, err := net.Dial("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	reader := bufio.NewReader(conn)
	read := func(wait time.Duration) map[string]any {
		conn.SetReadDeadline(time.Now().Add(wait))
		data, err := reader.ReadBytes('\n')
		if err != nil {
			t.Fatalf("nothing from the daemon: %v", err)
		}
		var message map[string]any
		json.Unmarshal(data, &message)
		return message
	}
	if state := read(5 * time.Second); state["type"] != "state" || state["open"] != false {
		t.Fatalf("first message %v", state)
	}

	var queued struct {
		ID string `json:"id"`
	}
	json.Unmarshal(call(t, http.MethodPost, base+"/dev/request", map[string]string{"node": node, "text": "o porteiro e o painel conversam"}), &queued)
	t.Logf("2. the panel queued self request %s", queued.ID)

	prompt := read(30 * time.Second)
	if prompt["type"] != "prompt" || prompt["id"] != queued.ID || prompt["asker"] != "self" || prompt["selfText"] != "o porteiro e o painel conversam" {
		t.Fatalf("prompt %v", prompt)
	}
	t.Logf("3. the signed poll reached the panel and the request passed the guard's checks: %v", prompt)
	conn.Write([]byte(`{"type":"shown","id":"` + queued.ID + `"}` + "\n"))
	conn.Write([]byte(`{"type":"answer","id":"` + queued.ID + `","decision":"refused"}` + "\n"))

	me, _ := user.Current()
	var status devStatus
	deadline := time.Now().Add(30 * time.Second)
	for {
		json.Unmarshal(call(t, http.MethodGet, base+"/dev/status?node="+url.QueryEscape(node), nil), &status)
		decided := len(status.Requests) == 1 && status.Requests[0].Status == "refused" && status.Requests[0].DecidedUser != nil
		if decided && status.Guard.Version == "joint-test" && !status.Open {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the panel never recorded the decision and the state: %+v", status)
		}
		time.Sleep(time.Second)
	}
	if *status.Requests[0].DecidedUser != me.Username {
		t.Fatalf("decided by %q, not %q", *status.Requests[0].DecidedUser, me.Username)
	}
	t.Logf("4. the panel recorded refused by %s, guard version %s, last seen %s, window open %v", *status.Requests[0].DecidedUser, status.Guard.Version, status.Guard.LastSeenAt, status.Open)
	for _, entry := range status.Registro {
		t.Logf("   registro: %s", entry)
	}

	if opens, _ := agent.counts(); opens != 0 {
		t.Fatalf("the agent was opened %d times", opens)
	}
	t.Logf("5. the agent stayed off after the refusal")

	const operator = "rosa@example.com"
	statusNow := func() devStatus {
		var now devStatus
		json.Unmarshal(call(t, http.MethodGet, base+"/dev/status?holder="+url.QueryEscape(operator)+"&node="+url.QueryEscape(node), nil), &now)
		return now
	}
	silent := func(wait time.Duration) {
		conn.SetReadDeadline(time.Now().Add(wait))
		if data, err := reader.ReadBytes('\n'); err == nil {
			t.Fatalf("the daemon spoke when it should not: %s", data)
		}
	}
	end := func(who string) {
		call(t, http.MethodPost, base+"/dev/end", map[string]string{"node": node, "operator": who})
	}
	openBySigned := func(holder, reason string) string {
		grant, err := root.Sign(grantsigner.Grant{Node: node, Scope: "screen", Detail: "screen", Exp: time.Now().Unix() + 120}, grantsigner.Tamper{})
		if err != nil {
			t.Fatal(err)
		}
		var asked struct {
			ID string `json:"id"`
		}
		json.Unmarshal(call(t, http.MethodPost, base+"/dev/request", map[string]any{"node": node, "operator": holder, "grant": grant, "reason": reason}), &asked)
		prompt := read(30 * time.Second)
		if prompt["type"] != "prompt" || prompt["id"] != asked.ID || prompt["operatorEmail"] != operator {
			t.Fatalf("prompt %v", prompt)
		}
		digest := sha256.Sum256([]byte(prompt["challenge"].(string)))
		signature, err := ecdsa.SignASN1(rand.Reader, approvalKey, digest[:])
		if err != nil {
			t.Fatal(err)
		}
		answer, _ := json.Marshal(map[string]string{"type": "answer", "id": asked.ID, "decision": "approved", "signature": base64.RawURLEncoding.EncodeToString(signature)})
		conn.Write(append(answer, '\n'))
		if state := read(5 * time.Second); state["type"] != "state" || state["open"] != true {
			t.Fatalf("the window did not open: %v", state)
		}
		return asked.ID
	}
	waitFor := func(what string, done func(devStatus) bool) devStatus {
		deadline := time.Now().Add(30 * time.Second)
		for {
			now := statusNow()
			if done(now) {
				return now
			}
			if time.Now().After(deadline) {
				t.Fatalf("%s: %+v", what, now)
			}
			time.Sleep(time.Second)
		}
	}

	first := openBySigned(operator, "ver a impressora")
	waitFor("the panel never saw the window open", func(now devStatus) bool { return now.Open && now.OpenFor })
	t.Logf("6. the person approved %s and the window opened", first)

	end("ana@example.com")
	silent(12 * time.Second)
	if now := statusNow(); !now.Open || !now.OpenFor || len(now.Ended) != 0 {
		t.Fatalf("another operator touched the window: %+v", now)
	}
	t.Logf("7. another operator ending the session changed nothing, through a whole poll")

	_, closesBefore := agent.counts()
	end(operator)
	if ended := statusNow(); ended.OpenFor {
		t.Fatalf("the panel still counts the window right after Encerrar: %+v", ended)
	}
	if state := read(15 * time.Second); state["type"] != "state" || state["open"] != false {
		t.Fatalf("the menu bar icon stayed: %v", state)
	}
	if _, closes := agent.counts(); closes <= closesBefore {
		t.Fatal("the agent was not stopped")
	}
	closed := waitFor("the panel never saw the window close", func(now devStatus) bool { return !now.Open })
	if len(closed.Ended) != 1 || closed.Ended[0].ID != first || closed.Ended[0].By != operator {
		t.Fatalf("the signed poll listed %+v", closed.Ended)
	}
	t.Logf("8. Encerrar reached the guard through the signed poll: agent stopped, icon gone, panel closed")
	for _, entry := range closed.Registro {
		t.Logf("   registro: %s", entry)
	}

	second := openBySigned(operator, "ver de novo")
	if opens, _ := agent.counts(); opens != 2 {
		t.Fatalf("the agent opened %d times", opens)
	}
	t.Logf("9. asking again went back to the person, who approved %s", second)
	silent(12 * time.Second)
	if now := statusNow(); !now.Open || !now.OpenFor || len(now.Ended) != 1 || now.Ended[0].ID != first {
		t.Fatalf("the old end touched the new window: %+v", now)
	}
	t.Logf("10. the panel still lists %s and the window of %s stayed open", first, second)

	conn.Write([]byte(`{"type":"end"}` + "\n"))
	if state := read(5 * time.Second); state["type"] != "state" || state["open"] != false {
		t.Fatalf("Encerrar agora did not close the window: %v", state)
	}
	waitFor("the panel never saw the person close the window", func(now devStatus) bool { return !now.Open })
	third := openBySigned("ana@example.com", "outro operador")
	waitFor("the panel never saw the new window open", func(now devStatus) bool { return now.Open })
	if now := statusNow(); now.OpenFor || len(now.Ended) != 1 || now.Ended[0].ID != first {
		t.Fatalf("the older request came back: %+v", now)
	}
	t.Logf("11. the person closed the window of %s and approved %s for another operator, and the older request stayed out", second, third)

	cancel()
	<-done
	data, _ := os.ReadFile(logPath)
	if strings.Contains(string(data), "panel-unreachable") || strings.Contains(string(data), "panel-send-failed") {
		t.Fatalf("the guard could not talk to the panel:\n%s", data)
	}
	kept, _ := os.ReadFile(securityPath)
	for _, event := range []string{`"event":"request-accepted"`, `"event":"request-refused-by-person"`, `"decision":"refused"`, `"reason":"ended by the operator"`, `"user":"rosa@example.com"`} {
		if !strings.Contains(string(data), event) {
			t.Fatalf("the guard log has no %s:\n%s", event, data)
		}
		if !strings.Contains(string(kept), event) {
			t.Fatalf("the security log has no %s:\n%s", event, kept)
		}
	}
	t.Logf("12. both logs have the request, the refusal, the decision and who ended the window")
}
