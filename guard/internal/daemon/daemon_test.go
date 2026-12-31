package daemon

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/config"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/grantsigner"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/guardlog"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/panel"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/signedgrant"
)

const (
	testNode = "node//mac-one"
	testUID  = 501
)

type fakeAgent struct {
	opens         int
	closes        int
	on            bool
	executable    string
	executableErr error
	identityOpen  bool
	identitySaved string
}

func (a *fakeAgent) KeepIdentityPrivate(savedPath string) (bool, error) {
	a.identitySaved = savedPath
	open := a.identityOpen
	a.identityOpen = false
	return open, nil
}

func (a *fakeAgent) Executable() (string, error) {
	return a.executable, a.executableErr
}

func (a *fakeAgent) Open() error {
	a.opens++
	a.on = true
	return nil
}

func (a *fakeAgent) Close() (bool, error) {
	a.closes++
	changed := a.on
	a.on = false
	return changed, nil
}

type fakePanel struct {
	decisions map[string]panel.Decision
	states    []panel.State
}

func (p *fakePanel) Requests(context.Context) (panel.Poll, error) {
	return panel.Poll{}, nil
}

func (p *fakePanel) Decide(_ context.Context, id string, decision panel.Decision) error {
	p.decisions[id] = decision
	return nil
}

func (p *fakePanel) State(_ context.Context, state panel.State) error {
	p.states = append(p.states, state)
	return nil
}

type rig struct {
	boot         string
	t            *testing.T
	daemon       *Daemon
	agent        *fakeAgent
	panel        *fakePanel
	clock        time.Time
	root         *grantsigner.Signer
	operator     *grantsigner.Signer
	keys         []json.RawMessage
	logPath      string
	security     *guardlog.Log
	securityPath string
	loggedIn     bool
	dir          string
	hub          *Hub
	dial         func() (net.Conn, error)
	verifier     *signedgrant.Verifier
	approval     *ecdsa.PrivateKey
	enrollErr    error
	enrolls      int
}

func newRig(t *testing.T) *rig {
	t.Helper()
	dir := shortTempDir(t)
	root, _ := grantsigner.New("rosa@example.com")
	operator, _ := grantsigner.New("teodoro@example.com")
	approval, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	r := &rig{boot: "boot-1", t: t, agent: &fakeAgent{on: true}, panel: &fakePanel{decisions: map[string]panel.Decision{}}, clock: time.Unix(1793361600, 0), root: root, operator: operator, loggedIn: true, dir: dir, approval: approval}
	operatorApproval, err := root.Approve(operator, r.clock.Unix()-3600)
	if err != nil {
		t.Fatal(err)
	}
	r.keys = []json.RawMessage{operatorApproval}
	verifier, err := signedgrant.NewVerifier(grantsigner.Origin, grantsigner.RPID, []json.RawMessage{root.PublicEntry()})
	if err != nil {
		t.Fatal(err)
	}
	verifier.Now = func() time.Time { return r.clock }
	r.verifier = verifier
	r.logPath = filepath.Join(dir, "guard.log")
	log, err := guardlog.Open(r.logPath)
	if err != nil {
		t.Fatal(err)
	}
	log.Now = func() time.Time { return r.clock }
	r.securityPath = filepath.Join(dir, "security.log")
	r.security, err = guardlog.Open(r.securityPath)
	if err != nil {
		t.Fatal(err)
	}
	r.security.Now = func() time.Time { return r.clock }
	r.hub, r.dial = testHub(t, dir, func(net.Conn) (Peer, error) { return Peer{Session: testUID, PID: 42, User: "marina"}, nil })
	r.daemon = r.newDaemon(log)
	return r
}

func (r *rig) newDaemon(log *guardlog.Log) *Daemon {
	dir := r.dir
	return New(Options{
		Config: config.Config{Panel: "http://127.0.0.1:1", Node: testNode, Origin: grantsigner.Origin, RPID: grantsigner.RPID, WindowSeconds: 1800},
		Layout: config.Layout{
			WindowPath:    filepath.Join(dir, "window.json"),
			InstalledPath: filepath.Join(dir, "installed.json"),
			RevokedPath:   filepath.Join(dir, "revoked.json"),
			ApprovalKeys:  filepath.Join(dir, "approval-keys.json"),
			AgentIdentity: filepath.Join(dir, "agent-identity.json"),
			SocketPath:    filepath.Join(dir, "run", "helper.sock"),
		},
		Verifier:        r.verifier,
		Panel:           r.panel,
		Agent:           r.agent,
		Log:             log,
		Security:        r.security,
		Hub:             r.hub,
		Version:         "test",
		Now:             func() time.Time { return r.clock },
		BootID:          func() string { return r.boot },
		ConsoleSession:  func() (uint32, bool) { return testUID, r.loggedIn },
		EnrollOnConnect: true,
		Enroll: func(context.Context, Peer) (ApprovalKey, error) {
			r.enrolls++
			if r.enrollErr != nil {
				return ApprovalKey{}, r.enrollErr
			}
			point, _ := r.approval.PublicKey.Bytes()
			return ApprovalKey{PublicKey: base64.RawURLEncoding.EncodeToString(point), Blob: "c2VjdXJlLWVuY2xhdmUtYmxvYg"}, nil
		},
	})
}

func (r *rig) settleEnrollment() {
	r.t.Helper()
	select {
	case result := <-r.daemon.enrollments:
		r.daemon.handleEnrollment(result)
	case <-time.After(2 * time.Second):
		r.t.Fatal("no enrollment result")
	}
}

func (r *rig) flush() {
	for {
		select {
		case item := <-r.daemon.outbox:
			if err := item.send(context.Background()); err != nil {
				r.t.Fatal(err)
			}
		default:
			return
		}
	}
}

func (r *rig) pump() {
	r.t.Helper()
	select {
	case event := <-r.daemon.Hub.Events:
		r.daemon.handleHelper(event)
	case <-time.After(2 * time.Second):
		r.t.Fatal("no event from the helper socket")
	}
}

func (r *rig) request(id, kind string, asker any) json.RawMessage {
	data, _ := json.Marshal(map[string]any{
		"id": id, "node": testNode, "kind": kind, "asker": asker, "reason": "a impressora não aparece",
		"createdAt": r.clock.Unix(), "expiresAt": r.clock.Unix() + 300,
	})
	return data
}

func (r *rig) operatorRequest(id, kind string, tamper grantsigner.Tamper) json.RawMessage {
	scope := "device"
	exp := r.clock.Unix() + 600
	if kind == "screen" {
		scope, exp = "screen", r.clock.Unix()+120
	}
	grant, err := r.operator.Sign(grantsigner.Grant{Node: testNode, Scope: scope, Detail: "diagnose", Exp: exp}, tamper)
	if err != nil {
		r.t.Fatal(err)
	}
	return r.request(id, kind, map[string]any{"type": "operator", "name": "Teodoro‮ Vasconcelos\n", "grant": grant})
}

func (r *rig) poll(requests ...json.RawMessage) {
	r.daemon.handlePoll(pollResult{poll: panel.Poll{Requests: requests, Keys: r.keys}})
	r.flush()
}

type fakeHelper struct {
	conn   net.Conn
	reader *bufio.Reader
	key    *ecdsa.PrivateKey
}

func (r *rig) connectHelper() *fakeHelper {
	r.t.Helper()
	conn, err := r.dial()
	if err != nil {
		r.t.Fatal(err)
	}
	r.t.Cleanup(func() { conn.Close() })
	r.pump()
	helper := &fakeHelper{conn: conn, reader: bufio.NewReader(conn), key: r.approval}
	if state := helper.read(r.t); state["type"] != "state" || state["open"] != false {
		r.t.Fatalf("first message %v", state)
	}
	if _, enrolled := r.daemon.approvalKeys[fmt.Sprint(testUID)]; !enrolled {
		r.settleEnrollment()
	}
	return helper
}

func (h *fakeHelper) approve(t *testing.T, prompt map[string]any) {
	t.Helper()
	challenge, _ := prompt["challenge"].(string)
	digest := sha256.Sum256([]byte(challenge))
	signature, err := ecdsa.SignASN1(rand.Reader, h.key, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	h.say(t, fmt.Sprintf(`{"type":"answer","id":%q,"decision":"approved","signature":%q}`, prompt["id"], base64.RawURLEncoding.EncodeToString(signature)))
}

func (h *fakeHelper) read(t *testing.T) map[string]any {
	t.Helper()
	h.conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	line, err := h.reader.ReadBytes('\n')
	if err != nil {
		t.Fatalf("nothing from the daemon: %v", err)
	}
	var message map[string]any
	json.Unmarshal(line, &message)
	return message
}

func (h *fakeHelper) silent(t *testing.T) {
	t.Helper()
	h.conn.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
	if line, err := h.reader.ReadBytes('\n'); err == nil {
		t.Fatalf("the daemon sent %s", line)
	}
}

func (h *fakeHelper) say(t *testing.T, message string) {
	t.Helper()
	if _, err := h.conn.Write([]byte(message + "\n")); err != nil {
		t.Fatal(err)
	}
}

func (r *rig) logEvents() []map[string]any {
	data, _ := os.ReadFile(r.logPath)
	var events []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		var event map[string]any
		json.Unmarshal([]byte(line), &event)
		events = append(events, event)
	}
	return events
}

func (r *rig) logged(event string) map[string]any {
	for _, entry := range r.logEvents() {
		if entry["event"] == event {
			return entry
		}
	}
	r.t.Fatalf("no %s in the log", event)
	return nil
}

func TestTheAgentIsStoppedAtStartAndEveryLoopOutsideAWindow(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	if r.agent.on || r.agent.closes != 1 {
		t.Fatalf("agent on=%v closes=%d", r.agent.on, r.agent.closes)
	}
	r.agent.on = true
	r.daemon.enforce()
	if r.agent.on {
		t.Fatal("the loop left the agent on outside a window")
	}
	if r.logged("agent-stopped")["reason"] != "no open window" {
		t.Fatal("the stop was not logged")
	}
}

func TestTheAgentStaysOnForTwoMinutesAfterInstall(t *testing.T) {
	r := newRig(t)
	WriteJSON(r.daemon.Layout.InstalledPath, Installed{InstalledAt: r.clock.Unix() - 30})
	r.daemon.start()
	if !r.agent.on {
		t.Fatal("the agent stopped before the install reply could reach the panel")
	}
	r.clock = r.clock.Add(91 * time.Second)
	r.daemon.enforce()
	if r.agent.on {
		t.Fatal("the agent stayed on after the install grace")
	}
}

func TestAValidRequestOpensTheAgentOnlyAfterThePersonApproves(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	helper := r.connectHelper()
	r.poll(r.operatorRequest("req-1", "screen", grantsigner.Tamper{}))
	r.daemon.tick()
	prompt := helper.read(t)
	if prompt["type"] != "prompt" || prompt["id"] != "req-1" || prompt["operatorEmail"] != "teodoro@example.com" || prompt["operatorName"] != "Teodoro Vasconcelos" || prompt["kind"] != "screen" || prompt["minutes"] != float64(30) {
		t.Fatalf("prompt %v", prompt)
	}
	if r.agent.on {
		t.Fatal("the agent turned on before the answer")
	}
	helper.say(t, `{"type":"shown","id":"req-1"}`)
	r.pump()
	helper.approve(t, prompt)
	r.pump()
	r.flush()
	if !r.agent.on {
		t.Fatal("the agent stayed off after the approval")
	}
	until := r.clock.Unix() + 1800
	decision := r.panel.decisions["req-1"]
	if decision.Decision != "approved" || *decision.Until != until || *decision.User == "" {
		t.Fatalf("decision %+v", decision)
	}
	if state := r.panel.states[len(r.panel.states)-1]; !state.Open || *state.Until != until {
		t.Fatalf("state %+v", state)
	}
	if state := helper.read(t); state["open"] != true || state["until"] != float64(until) || state["operatorName"] != "Teodoro Vasconcelos" {
		t.Fatalf("helper state %v", state)
	}
	r.daemon.enforce()
	if !r.agent.on {
		t.Fatal("the loop stopped the agent during the window")
	}
	r.clock = r.clock.Add(1799 * time.Second)
	r.daemon.tick()
	if !r.agent.on {
		t.Fatal("the window closed early")
	}
	closesBefore := r.agent.closes
	r.clock = r.clock.Add(time.Second)
	r.daemon.tick()
	r.flush()
	if r.agent.on || r.agent.closes != closesBefore+1 {
		t.Fatalf("the agent was not closed at the end of the window: on=%v closes=%d", r.agent.on, r.agent.closes)
	}
	if state := r.panel.states[len(r.panel.states)-1]; state.Open || state.Until != nil {
		t.Fatalf("the panel was not told the window closed: %+v", state)
	}
	if state := helper.read(t); state["open"] != false {
		t.Fatalf("helper state %v", state)
	}
	if r.logged("window-close")["reason"] != "time is up" {
		t.Fatal("the close was not logged")
	}
}

func TestEndNowClosesTheWindow(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	helper := r.connectHelper()
	r.poll(r.operatorRequest("req-1", "device", grantsigner.Tamper{}))
	r.daemon.tick()
	prompt := helper.read(t)
	helper.approve(t, prompt)
	r.pump()
	helper.read(t)
	helper.say(t, `{"type":"end"}`)
	r.pump()
	r.flush()
	if r.agent.on {
		t.Fatal("the agent stayed on after Encerrar agora")
	}
	if r.logged("window-close")["reason"] != "ended by the person" {
		t.Fatal("the close was not logged")
	}
	if state := r.panel.states[len(r.panel.states)-1]; state.Open {
		t.Fatalf("state %+v", state)
	}
}

func (r *rig) pollEnded(ended ...panel.Ended) {
	r.daemon.handlePoll(pollResult{poll: panel.Poll{Keys: r.keys, Ended: ended}})
	r.flush()
}

func TestThePanelEndsTheWindowOfItsRequest(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	helper := r.connectHelper()
	r.openWindow(helper, "req-1")
	r.pollEnded(panel.Ended{ID: "req-1", By: "teodoro@example.com"})
	if r.agent.on {
		t.Fatal("the agent stayed on after Encerrar in the panel")
	}
	if message := helper.read(t); message["type"] != "state" || message["open"] != false {
		t.Fatalf("the menu bar icon stayed: %v", message)
	}
	if _, err := os.Stat(r.daemon.Layout.WindowPath); !os.IsNotExist(err) {
		t.Fatalf("the window file stayed: %v", err)
	}
	if state := r.panel.states[len(r.panel.states)-1]; state.Open {
		t.Fatalf("state %+v", state)
	}
	for _, path := range []string{r.logPath, r.securityPath} {
		data, _ := os.ReadFile(path)
		for _, want := range []string{`"event":"window-close"`, `"reason":"ended by the operator"`, `"user":"teodoro@example.com"`, `"id":"req-1"`} {
			if !strings.Contains(string(data), want) {
				t.Fatalf("%s has no %s:\n%s", path, want, data)
			}
		}
	}
}

func TestThePanelCannotEndAWindowAnotherRequestHolds(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	helper := r.connectHelper()
	r.openWindow(helper, "req-1")
	r.openWindow(helper, "req-2")
	r.pollEnded(panel.Ended{ID: "req-1", By: "teodoro@example.com"}, panel.Ended{ID: "req-unknown", By: "ana@example.com"})
	helper.silent(t)
	if !r.agent.on || r.daemon.window == nil || r.daemon.window.RequestID != "req-2" {
		t.Fatalf("an older request closed the window: on=%v window=%+v", r.agent.on, r.daemon.window)
	}
	r.pollEnded(panel.Ended{ID: "req-2", By: "ana@example.com"})
	if r.agent.on {
		t.Fatal("the request that holds the window did not close it")
	}
}

func TestAfterThePanelEndsAWindowOnlyANewApprovalOpensIt(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	helper := r.connectHelper()
	first := r.operatorRequest("req-1", "screen", grantsigner.Tamper{})
	r.poll(first)
	r.daemon.tick()
	helper.approve(t, helper.read(t))
	r.pump()
	r.flush()
	helper.read(t)
	r.pollEnded(panel.Ended{ID: "req-1", By: "teodoro@example.com"})
	helper.read(t)

	r.poll(first)
	r.daemon.tick()
	helper.silent(t)
	if r.agent.on {
		t.Fatal("the same request opened the agent again")
	}

	r.openWindow(helper, "req-2")
	r.pollEnded(panel.Ended{ID: "req-1", By: "teodoro@example.com"})
	helper.silent(t)
	if !r.agent.on {
		t.Fatal("a repeated end of the old request closed the new window")
	}
}

func TestThePanelEndsAWindowThatSurvivedARestart(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	helper := r.connectHelper()
	r.openWindow(helper, "req-1")
	r.daemon = r.newDaemon(r.daemon.Log)
	r.daemon.start()
	if r.daemon.window == nil {
		t.Fatal("the window did not survive the restart")
	}
	r.pollEnded(panel.Ended{ID: "req-1", By: "teodoro@example.com"})
	if r.agent.on {
		t.Fatal("the resumed window stayed open")
	}
}

func TestARequestWithAnInvalidSignatureNeverReachesThePerson(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	helper := r.connectHelper()
	r.poll(r.operatorRequest("bad-1", "screen", grantsigner.Tamper{Signature: true}))
	r.daemon.tick()
	helper.silent(t)
	if decision := r.panel.decisions["bad-1"]; decision.Decision != "refused" || decision.User != nil {
		t.Fatalf("decision %+v", decision)
	}
	if refused := r.logged("request-refused"); refused["reason"] != "the signature does not verify" || refused["operator"] != "teodoro@example.com" {
		t.Fatalf("log %v", refused)
	}
	if r.agent.on {
		t.Fatal("the agent turned on")
	}
}

func TestEveryOtherBadRequestIsRefusedWithoutAWindow(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	helper := r.connectHelper()
	stranger, _ := grantsigner.New("stranger@example.com")
	strangerGrant, _ := stranger.Sign(grantsigner.Grant{Node: testNode, Scope: "device", Detail: "x", Exp: r.clock.Unix() + 60}, grantsigner.Tamper{})
	otherNode, _ := r.operator.Sign(grantsigner.Grant{Node: "node//other", Scope: "device", Detail: "x", Exp: r.clock.Unix() + 60}, grantsigner.Tamper{})
	screenForDevice, _ := r.operator.Sign(grantsigner.Grant{Node: testNode, Scope: "screen", Detail: "x", Exp: r.clock.Unix() + 60}, grantsigner.Tamper{})
	revocation, _ := r.root.Revoke(r.operator.CredentialID, r.clock.Unix()-86400)
	cases := map[string]json.RawMessage{
		"origin":    r.operatorRequest("origin", "device", grantsigner.Tamper{Origin: "https://evil.example"}),
		"untrusted": r.request("untrusted", "device", map[string]any{"type": "operator", "name": "x", "grant": json.RawMessage(strangerGrant)}),
		"node":      r.request("node", "device", map[string]any{"type": "operator", "name": "x", "grant": json.RawMessage(otherNode)}),
		"scope":     r.request("scope", "ai", map[string]any{"type": "operator", "name": "x", "grant": json.RawMessage(screenForDevice)}),
		"nogrant":   r.request("nogrant", "screen", map[string]any{"type": "operator", "name": "x"}),
		"channel":   r.request("channel", "ai", map[string]any{"type": "self", "channel": "email", "text": "oi"}),
	}
	want := map[string]string{
		"origin":    "the assertion comes from another origin",
		"untrusted": "the signing key is not trusted",
		"node":      "the grant is for another device",
		"scope":     "the grant scope does not cover this action",
		"nogrant":   "no grant",
		"channel":   "the request channel is unknown",
	}
	for _, raw := range cases {
		r.poll(raw)
	}
	r.daemon.handlePoll(pollResult{poll: panel.Poll{Requests: []json.RawMessage{r.operatorRequest("revoked", "device", grantsigner.Tamper{})}, Keys: r.keys, Revoked: []json.RawMessage{revocation}}})
	r.flush()
	want["revoked"] = "the signing key is not trusted"
	r.daemon.tick()
	helper.silent(t)
	reasons := map[string]string{}
	for _, entry := range r.logEvents() {
		if entry["event"] == "request-refused" {
			reasons[entry["id"].(string)] = entry["reason"].(string)
		}
	}
	for id, reason := range want {
		if reasons[id] != reason {
			t.Errorf("%s: got %q, want %q", id, reasons[id], reason)
		}
		if r.panel.decisions[id].Decision != "refused" {
			t.Errorf("%s: decision %+v", id, r.panel.decisions[id])
		}
	}
}

func TestAGrantOpensOneWindowOnly(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	r.connectHelper()
	grant, _ := r.operator.Sign(grantsigner.Grant{Node: testNode, Scope: "device", Detail: "diagnose", Exp: r.clock.Unix() + 600}, grantsigner.Tamper{})
	asker := map[string]any{"type": "operator", "name": "Teodoro", "grant": json.RawMessage(grant)}
	r.poll(r.request("first", "device", asker), r.request("second", "device", asker))
	if r.logged("request-refused")["reason"] != "the grant was already used for another request" || r.panel.decisions["second"].Decision != "refused" {
		t.Fatal("a replayed grant was accepted")
	}
}

func TestARequestNobodyCanSeeExpires(t *testing.T) {
	r := newRig(t)
	r.loggedIn = false
	r.daemon.start()
	r.connectHelper()
	r.poll(r.operatorRequest("req-1", "screen", grantsigner.Tamper{}))
	r.daemon.tick()
	r.clock = r.clock.Add(301 * time.Second)
	r.daemon.tick()
	r.flush()
	if decision := r.panel.decisions["req-1"]; decision.Decision != "expired" {
		t.Fatalf("decision %+v", decision)
	}
}

func TestUnansweredAndRefusedWindowsAreRefused(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	helper := r.connectHelper()
	r.poll(r.request("self-1", "ai", map[string]any{"type": "self", "channel": "slack", "email": "marina@example.com", "text": "minha internet\u0007 caiu"}))
	r.daemon.tick()
	prompt := helper.read(t)
	if prompt["selfText"] != "minha internet caiu" || prompt["asker"] != "self" {
		t.Fatalf("prompt %v", prompt)
	}
	helper.say(t, `{"type":"answer","id":"self-1","decision":"timeout"}`)
	r.pump()
	r.flush()
	if decision := r.panel.decisions["self-1"]; decision.Decision != "refused" || *decision.User == "" {
		t.Fatalf("decision %+v", decision)
	}
	if r.agent.on {
		t.Fatal("the agent turned on")
	}
}

func TestAWithdrawnRequestClosesItsWindow(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	helper := r.connectHelper()
	r.poll(r.operatorRequest("req-1", "screen", grantsigner.Tamper{}))
	r.daemon.tick()
	helper.read(t)
	r.poll()
	if dismiss := helper.read(t); dismiss["type"] != "dismiss" || dismiss["id"] != "req-1" {
		t.Fatalf("message %v", dismiss)
	}
	helper.say(t, `{"type":"answer","id":"req-1","decision":"approved"}`)
	r.pump()
	if r.agent.on {
		t.Fatal("a withdrawn request opened the agent")
	}
}

func TestAnOpenWindowSurvivesADaemonRestart(t *testing.T) {
	r := newRig(t)
	until := r.clock.Unix() + 600
	WriteJSON(r.daemon.Layout.WindowPath, Window{Until: until, SeenAt: r.clock.Unix(), Boot: r.boot, RequestID: "req-1", Kind: "screen", Asker: "operator"})
	r.agent.on = false
	r.daemon.start()
	r.flush()
	if !r.agent.on || r.agent.closes != 0 {
		t.Fatalf("agent on=%v closes=%d", r.agent.on, r.agent.closes)
	}
	if state := r.panel.states[0]; !state.Open || *state.Until != until {
		t.Fatalf("state %+v", state)
	}
	r.clock = r.clock.Add(601 * time.Second)
	r.daemon.tick()
	if r.agent.on {
		t.Fatal("the resumed window did not close")
	}
}

func TestAWindowThatEndsTooLateDoesNotResume(t *testing.T) {
	r := newRig(t)
	now := r.clock.Unix()
	WriteJSON(r.daemon.Layout.WindowPath, Window{Until: now + 30*86400, SeenAt: now, Boot: r.boot, RequestID: "req-1", Kind: "screen", Asker: "operator"})
	r.agent.on = true
	r.daemon.start()
	r.flush()
	if r.daemon.window != nil || r.agent.on {
		t.Fatalf("window %+v agent on=%v", r.daemon.window, r.agent.on)
	}
	if state := r.panel.states[0]; state.Open {
		t.Fatalf("state %+v", state)
	}
	if _, err := os.Stat(r.daemon.Layout.WindowPath); !os.IsNotExist(err) {
		t.Fatalf("the window file stayed: %v", err)
	}
}

func TestAWindowDoesNotResumeWhenTheClockIsBehindTheLastMomentItWasSeen(t *testing.T) {
	r := newRig(t)
	now := r.clock.Unix()
	WriteJSON(r.daemon.Layout.WindowPath, Window{Until: now + 600, SeenAt: now + 300, Boot: r.boot, RequestID: "req-1", Kind: "screen", Asker: "operator", User: "ana"})
	r.agent.on = true
	r.daemon.start()
	r.flush()
	if r.daemon.window != nil || r.agent.on {
		t.Fatalf("a clock that went back resumed the window: %+v agent on=%v", r.daemon.window, r.agent.on)
	}
	if r.logged("window-not-resumed") == nil {
		t.Fatal("the refused window left no trace")
	}
}

func TestAWindowDoesNotResumeAfterTheComputerStartsAgain(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	r.openWindow(r.connectHelper(), "req-1")
	r.boot = "another-boot"
	r.daemon = r.newDaemon(r.daemon.Log)
	r.daemon.start()
	r.flush()
	if r.daemon.window != nil || r.agent.on {
		t.Fatalf("the window outlived the boot: %+v agent on=%v", r.daemon.window, r.agent.on)
	}
	if entry := r.logged("window-not-resumed"); entry == nil || entry["reason"] != "the computer started again since the window was saved" {
		t.Fatalf("entry %v", entry)
	}
}

func TestAWindowDoesNotResumeWhenTheBootCannotBeRead(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	r.openWindow(r.connectHelper(), "req-1")
	r.boot = ""
	r.daemon = r.newDaemon(r.daemon.Log)
	r.daemon.start()
	r.flush()
	if r.daemon.window != nil || r.agent.on {
		t.Fatalf("the window resumed with no boot to compare: %+v agent on=%v", r.daemon.window, r.agent.on)
	}
}

func TestAWindowSavedWithoutItsClockDoesNotResume(t *testing.T) {
	r := newRig(t)
	WriteJSON(r.daemon.Layout.WindowPath, Window{Until: r.clock.Unix() + 600, Boot: r.boot, RequestID: "req-1", Kind: "screen", Asker: "operator"})
	r.agent.on = true
	r.daemon.start()
	r.flush()
	if r.daemon.window != nil || r.agent.on {
		t.Fatalf("window %+v agent on=%v", r.daemon.window, r.agent.on)
	}
}

func TestAnInstallTimeInTheFutureGivesNoGrace(t *testing.T) {
	r := newRig(t)
	WriteJSON(r.daemon.Layout.InstalledPath, Installed{InstalledAt: r.clock.Unix() + 30*86400})
	r.agent.on = true
	r.daemon.start()
	if r.agent.on {
		t.Fatal("an install time in the future left the agent on")
	}
}

func TestAClockThatGoesBackClosesTheOpenWindow(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	r.openWindow(r.connectHelper(), "req-1")
	r.clock = r.clock.Add(60 * time.Second)
	r.daemon.tick()
	r.clock = r.clock.Add(-time.Hour)
	r.daemon.tick()
	if r.daemon.window != nil || r.agent.on {
		t.Fatalf("the window outlived the clock: %+v agent on=%v", r.daemon.window, r.agent.on)
	}
	if entry := r.logged("window-close"); entry == nil || entry["reason"] != "the clock went back" {
		t.Fatalf("close entry %v", entry)
	}
}

func TestASmallClockCorrectionKeepsTheWindow(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	r.openWindow(r.connectHelper(), "req-1")
	r.clock = r.clock.Add(60 * time.Second)
	r.daemon.tick()
	r.clock = r.clock.Add(-clockSlackSeconds * time.Second)
	r.daemon.tick()
	if r.daemon.window == nil || !r.agent.on {
		t.Fatal("a small correction closed the window")
	}
}

func TestTheSavedWindowKeepsTheLastMomentItWasSeen(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	r.openWindow(r.connectHelper(), "req-1")
	r.clock = r.clock.Add(90 * time.Second)
	r.daemon.tick()
	r.daemon.enforce()
	var saved Window
	if err := readJSON(r.daemon.Layout.WindowPath, &saved); err != nil || saved.SeenAt != r.clock.Unix() {
		t.Fatalf("saved %+v, want seenAt %d: %v", saved, r.clock.Unix(), err)
	}
}

func TestAnApprovalAfterTheRequestExpiredDoesNotOpenTheAgent(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	helper := r.connectHelper()
	r.poll(r.operatorRequest("req-1", "screen", grantsigner.Tamper{}))
	r.daemon.tick()
	prompt := helper.read(t)
	r.clock = r.clock.Add(301 * time.Second)
	helper.approve(t, prompt)
	r.pump()
	r.flush()
	if r.agent.on || r.panel.decisions["req-1"].Decision != "expired" {
		t.Fatalf("agent on=%v decision %+v", r.agent.on, r.panel.decisions["req-1"])
	}
}

func TestAnAnswerForAnotherRequestIsIgnored(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	helper := r.connectHelper()
	helper.say(t, fmt.Sprintf(`{"type":"answer","id":%q,"decision":"approved"}`, "made-up"))
	r.pump()
	if r.agent.on {
		t.Fatal("an answer to nothing opened the agent")
	}
	r.logged("answer-ignored")
}

func TestAnApprovalWithoutTheSecureEnclaveSignatureNeverOpensTheAgent(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	helper := r.connectHelper()
	stranger, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	var previous map[string]any
	for index, answer := range []func(prompt map[string]any){
		func(prompt map[string]any) {
			helper.say(t, fmt.Sprintf(`{"type":"answer","id":%q,"decision":"approved"}`, prompt["id"]))
		},
		func(prompt map[string]any) {
			(&fakeHelper{conn: helper.conn, key: stranger}).approve(t, prompt)
		},
		func(prompt map[string]any) {
			replayed := map[string]any{"id": prompt["id"], "challenge": previous["challenge"]}
			helper.approve(t, replayed)
		},
	} {
		id := fmt.Sprintf("req-%d", index)
		r.poll(r.operatorRequest(id, "screen", grantsigner.Tamper{}))
		r.daemon.tick()
		prompt := helper.read(t)
		if prompt["challenge"] == "" || prompt["keyBlob"] != "c2VjdXJlLWVuY2xhdmUtYmxvYg" {
			t.Fatalf("the prompt carries no challenge or key: %v", prompt)
		}
		if previous == nil {
			previous = prompt
		}
		answer(prompt)
		r.pump()
		r.flush()
		if r.agent.on {
			t.Fatalf("answer %d opened the agent without a valid Secure Enclave signature", index)
		}
		if decision := r.panel.decisions[id]; decision.Decision != "refused" {
			t.Fatalf("answer %d: decision %+v", index, decision)
		}
	}
	if r.logged("approval-signature-invalid")["id"] != "req-0" {
		t.Fatal("the invalid approval was not logged")
	}
}

func TestAPersonWithoutAnApprovalKeyCannotApprove(t *testing.T) {
	r := newRig(t)
	r.enrollErr = errors.New("this Mac has no Secure Enclave, so nobody can approve access on it")
	r.daemon.start()
	helper := r.connectHelper()
	r.poll(r.operatorRequest("req-1", "screen", grantsigner.Tamper{}))
	r.daemon.tick()
	r.flush()
	helper.silent(t)
	if decision := r.panel.decisions["req-1"]; decision.Decision != "refused" {
		t.Fatalf("decision %+v", decision)
	}
	if r.logged("approval-key-failed")["error"] != "this Mac has no Secure Enclave, so nobody can approve access on it" {
		t.Fatal("the enrollment failure was not logged")
	}
	if reason := r.logged("request-refused")["reason"]; reason != "no approval key for the person: this Mac has no Secure Enclave, so nobody can approve access on it" {
		t.Fatalf("the refusal does not say why: %v", reason)
	}
}

func TestTheApprovalKeyIsCreatedOnceAndSurvivesARestart(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	r.connectHelper()
	if r.enrolls != 1 {
		t.Fatalf("enrolled %d times", r.enrolls)
	}
	info, err := os.Stat(r.daemon.Layout.ApprovalKeys)
	if err != nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o600) {
		t.Fatalf("approval keys file: %v %v", info, err)
	}
	log, _ := guardlog.Open(r.logPath)
	r.daemon = r.newDaemon(log)
	r.daemon.start()
	helper := r.connectHelper()
	if r.enrolls != 1 {
		t.Fatalf("a restart enrolled again: %d", r.enrolls)
	}
	r.poll(r.operatorRequest("req-1", "screen", grantsigner.Tamper{}))
	r.daemon.tick()
	helper.approve(t, helper.read(t))
	r.pump()
	if !r.agent.on {
		t.Fatal("the kept key did not verify the approval")
	}
}

func TestARevocationIsKeptOnDiskWhenThePanelStopsSendingIt(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	r.connectHelper()
	revocation, _ := r.root.Revoke(r.operator.CredentialID, r.clock.Unix()-86400)
	r.daemon.handlePoll(pollResult{poll: panel.Poll{Keys: r.keys, Revoked: []json.RawMessage{revocation}}})
	r.poll(r.operatorRequest("after-omission", "device", grantsigner.Tamper{}))
	if decision := r.panel.decisions["after-omission"]; decision.Decision != "refused" {
		t.Fatalf("leaving the revocation out brought the key back: %+v", decision)
	}
	data, err := os.ReadFile(r.daemon.Layout.RevokedPath)
	if err != nil || !strings.Contains(string(data), r.operator.CredentialID) {
		t.Fatalf("revocations file %s %v", data, err)
	}
	verifier, _ := signedgrant.NewVerifier(grantsigner.Origin, grantsigner.RPID, []json.RawMessage{r.root.PublicEntry()})
	verifier.Now = func() time.Time { return r.clock }
	r.verifier = verifier
	log, _ := guardlog.Open(r.logPath)
	r.daemon = r.newDaemon(log)
	r.daemon.start()
	r.poll(r.operatorRequest("after-restart", "device", grantsigner.Tamper{}))
	if decision := r.panel.decisions["after-restart"]; decision.Decision != "refused" {
		t.Fatalf("a restart brought the revoked key back: %+v", decision)
	}
}

func TestOnePollOfJunkStaysSmall(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	r.flush()
	before, _ := os.Stat(r.logPath)
	requests := make([]json.RawMessage, 0, 100000)
	for index := 0; index < 100000; index++ {
		requests = append(requests, json.RawMessage(fmt.Sprintf(`{"id":"j%d"}`, index)))
	}
	r.daemon.handlePoll(pollResult{poll: panel.Poll{Requests: requests, Keys: r.keys}})
	after, _ := os.Stat(r.logPath)
	if grew := after.Size() - before.Size(); grew > 32<<10 {
		t.Fatalf("one poll grew the log by %d bytes", grew)
	}
	if len(r.daemon.handled) > MaxRequestsPerPoll || len(r.daemon.outbox) > MaxRequestsPerPoll {
		t.Fatalf("one poll kept %d ids and queued %d posts", len(r.daemon.handled), len(r.daemon.outbox))
	}
	if r.logged("requests-truncated")["received"] != float64(100000) {
		t.Fatal("the truncation was not logged")
	}
	entries := map[string]int64{}
	for index := 0; index < maxRemembered*3; index++ {
		remember(entries, fmt.Sprintf("id-%d", index), int64(index), 0)
	}
	if len(entries) > maxRemembered {
		t.Fatalf("memory kept %d entries", len(entries))
	}
}

func TestTheChallengeCoversTheRequestTheGrantAndADeadlineAndServesOneAnswer(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	helper := r.connectHelper()
	request := r.operatorRequest("req-1", "screen", grantsigner.Tamper{})
	var sent struct {
		Asker struct {
			Grant json.RawMessage `json:"grant"`
		} `json:"asker"`
	}
	if err := json.Unmarshal(request, &sent); err != nil || len(sent.Asker.Grant) == 0 {
		t.Fatalf("the request has no grant: %v", err)
	}
	grantHash := sha256.Sum256(sent.Asker.Grant)
	r.poll(request)
	r.daemon.tick()
	prompt := helper.read(t)
	lines := strings.Split(prompt["challenge"].(string), "\n")
	issued := r.clock.Unix()
	want := []string{"it-support-guard-approval-v2", "req-1", "screen", lines[3], base64.RawURLEncoding.EncodeToString(grantHash[:]), "501", fmt.Sprint(issued), fmt.Sprint(issued + answerSeconds + approvalChallengeSlack)}
	if len(lines) != 9 || lines[3] == "" || !reflect.DeepEqual(lines[:8], want) {
		t.Fatalf("challenge lines %q, want %q and a random line", lines, want)
	}
	r.clock = r.clock.Add(time.Duration(answerSeconds+approvalChallengeSlack+1) * time.Second)
	helper.approve(t, prompt)
	r.pump()
	r.flush()
	if r.agent.on || r.panel.decisions["req-1"].Decision != "expired" {
		t.Fatalf("a late signature opened the agent: on=%v decision=%+v", r.agent.on, r.panel.decisions["req-1"])
	}
	helper.approve(t, prompt)
	r.pump()
	if r.agent.on {
		t.Fatal("the same challenge was accepted twice")
	}
	r.logged("answer-ignored")
}

func (r *rig) openWindow(helper *fakeHelper, id string) {
	r.t.Helper()
	r.poll(r.operatorRequest(id, "screen", grantsigner.Tamper{}))
	r.daemon.tick()
	helper.approve(r.t, helper.read(r.t))
	r.pump()
	r.flush()
	if !r.agent.on {
		r.t.Fatal("the approved request did not open the agent")
	}
	helper.read(r.t)
}

func logHolds(path, event, id string) bool {
	for _, file := range []string{path + ".1", path} {
		data, _ := os.ReadFile(file)
		for _, line := range strings.Split(string(data), "\n") {
			var entry map[string]any
			if json.Unmarshal([]byte(line), &entry) == nil && entry["event"] == event && (id == "" || entry["id"] == id) {
				return true
			}
		}
	}
	return false
}

func TestHugeIgnoredKeysCannotPushTheWindowOutOfTheLog(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	helper := r.connectHelper()
	r.openWindow(helper, "earlier-window")
	for round := 0; round < 30; round++ {
		keys := make([]json.RawMessage, 0, MaxKeysPerPoll)
		for index := 0; index < MaxKeysPerPoll; index++ {
			keys = append(keys, json.RawMessage(fmt.Sprintf(`{"credentialId":"%d-%d-%s"}`, round, index, strings.Repeat("A", 20000))))
		}
		r.daemon.handlePoll(pollResult{poll: panel.Poll{Keys: append(keys, r.keys...)}})
	}
	current, _ := os.Stat(r.logPath)
	if current.Size() > 64<<10 {
		t.Fatalf("thirty polls of ignored keys grew the log to %d bytes", current.Size())
	}
	if !logHolds(r.logPath, "window-open", "earlier-window") {
		t.Fatal("the ignored keys pushed the window out of the log")
	}
	if ignored := r.logged("keys-ignored"); ignored["count"] != float64(MaxKeysPerPoll) || strings.Contains(fmt.Sprint(ignored), "AAAA") {
		t.Fatalf("the ignored keys were not summed up: %v", ignored)
	}
}

func TestDaysOfPanelJunkCannotPushTheWindowOutOfTheSecurityLog(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	helper := r.connectHelper()
	r.openWindow(helper, "earlier-window")
	r.loggedIn = false
	r.flush()
	long := strings.Repeat("Z", 20000)
	start, _ := os.Stat(r.securityPath)
	const days = 3
	for minute := 0; minute < days*24*60; minute += 5 {
		r.clock = r.clock.Add(5 * time.Minute)
		var requests []json.RawMessage
		for index := 0; index < MaxRequestsPerPoll/2; index++ {
			grant, _ := json.Marshal(map[string]any{"grant": map[string]any{"op": long, "cred": long}})
			requests = append(requests, r.request(fmt.Sprintf("junk-%d-%d", minute, index), "screen", map[string]any{"type": "operator", "grant": json.RawMessage(grant)}))
			requests = append(requests, r.request(fmt.Sprintf("self-%d-%d", minute, index), "ai", map[string]any{"type": "self", "channel": "slack", "text": "ajuda"}))
		}
		r.daemon.handlePoll(pollResult{poll: panel.Poll{Requests: requests, Keys: r.keys}})
		r.daemon.tick()
		for len(r.daemon.outbox) > 0 {
			<-r.daemon.outbox
		}
	}
	end, _ := os.Stat(r.securityPath)
	grew := (end.Size() - start.Size()) / days
	if grew > 64<<10 {
		t.Fatalf("panel junk grew the security log by %d bytes a day", grew)
	}
	t.Logf("panel junk grew the security log by %d bytes a day and the guard log to %d bytes", grew, func() int64 { info, _ := os.Stat(r.logPath); return info.Size() }())
	for _, event := range []string{"window-open", "window-close"} {
		if !logHolds(r.securityPath, event, "earlier-window") {
			t.Fatalf("the security log lost the %s", event)
		}
	}
	if !logHolds(r.securityPath, "unsigned-events-held", "") {
		t.Fatal("the security log does not say how many unsigned events it held back")
	}
	r.loggedIn = true
	r.poll(r.operatorRequest("signed-after-junk", "screen", grantsigner.Tamper{}))
	if !logHolds(r.securityPath, "request-accepted", "signed-after-junk") {
		t.Fatal("a signed request after the junk did not reach the security log")
	}
}

func TestABrokenApprovalKeyIsReplacedAndNotBlamedOnThePerson(t *testing.T) {
	r := newRig(t)
	r.daemon.start()
	helper := r.connectHelper()
	r.poll(r.operatorRequest("req-1", "screen", grantsigner.Tamper{}))
	r.daemon.tick()
	prompt := helper.read(t)
	replacement, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	r.approval = replacement
	helper.say(t, fmt.Sprintf(`{"type":"answer","id":%q,"decision":"key-unusable","problem":"CryptoTokenKit error -3"}`, prompt["id"]))
	r.pump()
	r.flush()
	if r.agent.on {
		t.Fatal("a broken key opened the agent")
	}
	if decision := r.panel.decisions["req-1"]; decision.Decision != "expired" || decision.User != nil {
		t.Fatalf("decision %+v", decision)
	}
	unusable := r.logged("approval-key-unusable")
	if unusable["account"] != fmt.Sprint(testUID) || unusable["problem"] != "CryptoTokenKit error -3" || !strings.Contains(unusable["reason"].(string), "the person unlocked the computer") {
		t.Fatalf("the log does not say the key failed: %v", unusable)
	}
	for _, entry := range r.logEvents() {
		if entry["event"] == "request-refused-by-person" || entry["event"] == "approval-signature-invalid" {
			t.Fatalf("the log blames the person or a forger: %v", entry)
		}
	}
	if !logHolds(r.securityPath, "approval-key-unusable", "req-1") {
		t.Fatal("the security log does not have the broken key")
	}
	r.settleEnrollment()
	helper.key = replacement
	if r.enrolls != 2 {
		t.Fatalf("the key was made %d times", r.enrolls)
	}
	var saved map[string]ApprovalKey
	readJSON(r.daemon.Layout.ApprovalKeys, &saved)
	point, _ := replacement.PublicKey.Bytes()
	if saved[fmt.Sprint(testUID)].PublicKey != base64.RawURLEncoding.EncodeToString(point) {
		t.Fatalf("the new key was not saved: %v", saved)
	}
	r.openWindow(helper, "req-2")
}

func (r *rig) connectWithoutKey() *fakeHelper {
	r.t.Helper()
	conn, err := r.dial()
	if err != nil {
		r.t.Fatal(err)
	}
	r.t.Cleanup(func() { conn.Close() })
	r.pump()
	helper := &fakeHelper{conn: conn, reader: bufio.NewReader(conn), key: r.approval}
	helper.read(r.t)
	return helper
}

func (r *rig) promptAfterEnrolling(helper *fakeHelper, id string) map[string]any {
	r.t.Helper()
	r.poll(r.operatorRequest(id, "screen", grantsigner.Tamper{}))
	r.daemon.tick()
	r.settleEnrollment()
	r.daemon.tick()
	prompt := helper.read(r.t)
	if prompt["type"] != "prompt" || prompt["id"] != id || prompt["challenge"] == "" {
		r.t.Fatalf("prompt %v", prompt)
	}
	return prompt
}

func TestWhereCreatingAKeyNeedsThePersonItWaitsForARequest(t *testing.T) {
	r := newRig(t)
	r.daemon.EnrollOnConnect = false
	r.daemon.start()
	helper := r.connectWithoutKey()
	if r.enrolls != 0 {
		t.Fatalf("a key was created when the helper connected: %d", r.enrolls)
	}
	prompt := r.promptAfterEnrolling(helper, "req-1")
	if r.enrolls != 1 {
		t.Fatalf("the request did not create the key: %d", r.enrolls)
	}
	helper.approve(t, prompt)
	r.pump()
	if !r.agent.on {
		t.Fatal("the signed approval did not open the agent")
	}
}

func TestWhereCreatingAKeyNeedsThePersonABrokenKeyIsMadeAgainAtTheNextRequest(t *testing.T) {
	r := newRig(t)
	r.daemon.EnrollOnConnect = false
	r.daemon.start()
	helper := r.connectWithoutKey()
	prompt := r.promptAfterEnrolling(helper, "req-1")
	helper.say(t, fmt.Sprintf(`{"type":"answer","id":%q,"decision":"key-unusable","problem":"signing with the approval key: NotFound"}`, prompt["id"]))
	r.pump()
	r.flush()
	if r.agent.on || r.panel.decisions["req-1"].Decision != "expired" {
		t.Fatalf("agent on=%v decision %+v", r.agent.on, r.panel.decisions["req-1"])
	}
	if _, kept := r.daemon.approvalKeys[fmt.Sprint(testUID)]; kept || r.enrolls != 1 {
		t.Fatalf("the broken key was kept or a new one was made without the person: kept=%v enrolls=%d", kept, r.enrolls)
	}
	replacement, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	r.approval, helper.key = replacement, replacement
	prompt = r.promptAfterEnrolling(helper, "req-2")
	if r.enrolls != 2 {
		t.Fatalf("the next request did not make a new key: %d", r.enrolls)
	}
	helper.approve(t, prompt)
	r.pump()
	if !r.agent.on {
		t.Fatal("the new key did not open the agent")
	}
}

func TestWithoutWindowsHelloThePersonSeesHowToSetItUpAndNothingOpens(t *testing.T) {
	r := newRig(t)
	r.daemon.EnrollOnConnect = false
	r.enrollErr = SetupNeeded{Reason: "this computer has no Windows Hello, so nobody can approve access on it", Setup: "windows-hello"}
	r.daemon.start()
	helper := r.connectWithoutKey()
	r.poll(r.operatorRequest("req-1", "screen", grantsigner.Tamper{}))
	r.daemon.tick()
	r.settleEnrollment()
	r.daemon.tick()
	prompt := helper.read(t)
	if prompt["type"] != "prompt" || prompt["id"] != "req-1" || prompt["setup"] != "windows-hello" || prompt["challenge"] != "" {
		t.Fatalf("prompt %v", prompt)
	}
	if r.logged("approval-setup-needed")["reason"] != "this computer has no Windows Hello, so nobody can approve access on it" {
		t.Fatal("the log does not say why nothing can be approved")
	}
	helper.say(t, `{"type":"answer","id":"req-1","decision":"approved","signature":"AAAA"}`)
	r.pump()
	r.flush()
	if r.agent.on || r.panel.decisions["req-1"].Decision != "refused" {
		t.Fatalf("an approval without a key opened the agent: on=%v %+v", r.agent.on, r.panel.decisions["req-1"])
	}
	r.poll(r.operatorRequest("req-2", "screen", grantsigner.Tamper{}))
	r.daemon.tick()
	r.settleEnrollment()
	r.daemon.tick()
	if prompt := helper.read(t); prompt["setup"] != "windows-hello" || r.enrolls != 2 {
		t.Fatalf("the next request did not look for Windows Hello again: %v enrolls=%d", prompt, r.enrolls)
	}
	helper.say(t, `{"type":"answer","id":"req-2","decision":"timeout"}`)
	r.pump()
	r.enrollErr = nil
	r.poll(r.operatorRequest("req-3", "screen", grantsigner.Tamper{}))
	r.daemon.tick()
	r.settleEnrollment()
	r.daemon.tick()
	prompt = helper.read(t)
	if prompt["setup"] != nil || prompt["challenge"] == "" {
		t.Fatalf("after Windows Hello was set up the prompt still asks for it: %v", prompt)
	}
	helper.approve(t, prompt)
	r.pump()
	if !r.agent.on {
		t.Fatal("the key made after setting up Windows Hello did not open the agent")
	}
}

func TestTheLogSaysWhichAgentExecutableTheGuardWatches(t *testing.T) {
	r := newRig(t)
	r.agent.executableErr = errors.New("the agent's plist gives no executable, so the guard uses /usr/local/mesh_services/meshagent/meshagent/meshagent")
	r.agent.executable = "/usr/local/mesh_services/meshagent/meshagent/meshagent"
	r.daemon.start()
	r.daemon.enforce()
	r.agent.executableErr = nil
	r.agent.executable = "/usr/local/mesh_services/Example/meshagent/HelpAgent"
	r.daemon.enforce()
	r.daemon.enforce()
	var seen []string
	for _, entry := range r.logEvents() {
		if event, _ := entry["event"].(string); strings.HasPrefix(event, "agent-executable") {
			seen = append(seen, event+" "+entry["path"].(string))
		}
	}
	want := []string{
		"agent-executable-fallback /usr/local/mesh_services/meshagent/meshagent/meshagent",
		"agent-executable /usr/local/mesh_services/Example/meshagent/HelpAgent",
	}
	if !reflect.DeepEqual(seen, want) {
		t.Fatalf("logged %v, want %v", seen, want)
	}
	if reason := r.logged("agent-executable-fallback")["reason"]; !strings.Contains(fmt.Sprint(reason), "so the guard uses") {
		t.Fatalf("the fallback has no reason: %v", reason)
	}
}

func TestTheAgentIdentityIsKeptPrivateEvenWhileAWindowIsOpen(t *testing.T) {
	r := newRig(t)
	r.agent.identityOpen = true
	r.daemon.start()
	if r.agent.identityOpen || r.agent.identitySaved != r.daemon.Layout.AgentIdentity {
		t.Fatalf("the identity was not closed at start: saved at %q", r.agent.identitySaved)
	}
	helper := r.connectHelper()
	r.openWindow(helper, "req-1")
	r.agent.identityOpen = true
	r.daemon.enforce()
	if r.agent.identityOpen {
		t.Fatal("the identity stayed open during the window")
	}
	closed := 0
	for _, entry := range r.logEvents() {
		if entry["event"] == "agent-identity-private" {
			closed++
		}
	}
	if closed != 2 {
		t.Fatalf("logged agent-identity-private %d times, want 2", closed)
	}
}
