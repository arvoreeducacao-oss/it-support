package daemon

import (
	"bufio"
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/grantsigner"
)

type fakeApprover struct {
	checks  chan ApprovalCheck
	results chan ApprovalResult
	stopped chan struct{}
}

func newFakeApprover() *fakeApprover {
	return &fakeApprover{checks: make(chan ApprovalCheck, 4), results: make(chan ApprovalResult, 4), stopped: make(chan struct{}, 4)}
}

func (f *fakeApprover) approve(ctx context.Context, check ApprovalCheck) ApprovalResult {
	f.checks <- check
	select {
	case result := <-f.results:
		return result
	case <-ctx.Done():
		f.stopped <- struct{}{}
		return ApprovalResult{Verdict: ApprovalDismissed}
	}
}

func approverRig(t *testing.T) (*rig, *fakeApprover, *fakeHelper) {
	t.Helper()
	r := newRig(t)
	approver := newFakeApprover()
	r.daemon.Approver = approver.approve
	r.daemon.Display = func() string { return "x11" }
	r.daemon.EnrollOnConnect = false
	r.daemon.start()
	conn, err := r.dial()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	r.pump()
	helper := &fakeHelper{conn: conn, reader: bufio.NewReader(conn), key: r.approval}
	if state := helper.read(t); state["type"] != "state" {
		t.Fatalf("first message %v", state)
	}
	return r, approver, helper
}

func securityLogHas(t *testing.T, r *rig, event string) bool {
	t.Helper()
	data, err := os.ReadFile(r.securityPath)
	return err == nil && strings.Contains(string(data), `"event":"`+event+`"`)
}

func (r *rig) settleConfirmation() {
	r.t.Helper()
	select {
	case result := <-r.daemon.confirmations:
		r.daemon.handleConfirmation(result)
	case <-time.After(2 * time.Second):
		r.t.Fatal("no answer from the approver")
	}
}

func (r *rig) askAndClick(helper *fakeHelper, approver *fakeApprover, id string) ApprovalCheck {
	r.t.Helper()
	r.poll(r.operatorRequest(id, "screen", grantsigner.Tamper{}))
	r.daemon.tick()
	prompt := helper.read(r.t)
	if prompt["type"] != "prompt" || prompt["id"] != id || prompt["display"] != "x11" {
		r.t.Fatalf("prompt %v", prompt)
	}
	if _, carries := prompt["challenge"]; carries && prompt["challenge"] != "" {
		r.t.Fatalf("the helper has no use for the challenge: %v", prompt)
	}
	helper.say(r.t, `{"type":"answer","id":"`+id+`","decision":"approved"}`)
	r.pump()
	select {
	case check := <-approver.checks:
		return check
	case <-time.After(2 * time.Second):
		r.t.Fatal("the approver was not asked")
	}
	return ApprovalCheck{}
}

func TestOnlyTheSystemAnswerOpensTheAgentNeverTheHelperSaying(t *testing.T) {
	r, approver, helper := approverRig(t)
	check := r.askAndClick(helper, approver, "req-1")
	if r.agent.on {
		t.Fatal("the helper's word opened the agent")
	}
	if check.Prompt.ID != "req-1" || check.Prompt.Kind != "screen" || check.Prompt.Nonce == "" || check.Prompt.GrantHash == "" || check.Person.User != "marina" || check.Deadline == 0 || check.Challenge == "" {
		t.Fatalf("check %+v", check)
	}
	approver.results <- ApprovalResult{Verdict: ApprovalGranted}
	r.settleConfirmation()
	r.flush()
	if !r.agent.on {
		t.Fatal("the agent stayed off after the system approved")
	}
	if decision := r.panel.decisions["req-1"]; decision.Decision != "approved" || *decision.User != "marina" {
		t.Fatalf("decision %+v", decision)
	}
}

func TestTheHelperStartsAnAgentOnlyForTheRequestInHand(t *testing.T) {
	r, approver, helper := approverRig(t)
	check := r.askAndClick(helper, approver, "req-1")
	started := make(chan error, 1)
	go func() {
		started <- check.StartAgent(context.Background(), AgentSubject{PID: 10, StartTime: 20, UID: 1000})
	}()
	asked := helper.read(t)
	if asked["type"] != "agent" || asked["id"] != "req-1" || asked["nonce"] != check.Prompt.Nonce || check.Prompt.Nonce == "" || asked["pid"] != float64(10) || asked["startTime"] != float64(20) || asked["uid"] != float64(1000) {
		t.Fatalf("asked %v", asked)
	}
	helper.say(t, `{"type":"agent-ready","id":"req-2"}`)
	r.pump()
	select {
	case err := <-started:
		t.Fatalf("a reply for another request counted: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	helper.say(t, `{"type":"agent-ready","id":"req-1"}`)
	r.pump()
	if err := <-started; err != nil {
		t.Fatal(err)
	}
	if r.agent.on {
		t.Fatal("the helper's agent opened the computer")
	}
	check.StopAgent()
	if stop := helper.read(t); stop["type"] != "agent-stop" || stop["id"] != "req-1" {
		t.Fatalf("stop %v", stop)
	}
	approver.results <- ApprovalResult{Verdict: ApprovalDismissed}
	r.settleConfirmation()
}

func TestAnAgentThatCannotStartSaysWhy(t *testing.T) {
	r, approver, helper := approverRig(t)
	check := r.askAndClick(helper, approver, "req-1")
	started := make(chan error, 1)
	go func() {
		started <- check.StartAgent(context.Background(), AgentSubject{PID: 10, StartTime: 20, UID: 1000})
	}()
	helper.read(t)
	helper.say(t, `{"type":"agent-failed","id":"req-1","problem":"no terminal"}`)
	r.pump()
	if err := <-started; err == nil || err.Error() != "no terminal" {
		t.Fatalf("err %v", err)
	}
	approver.results <- ApprovalResult{Verdict: ApprovalUnavailable, Reason: "no terminal"}
	r.settleConfirmation()
	if r.agent.on {
		t.Fatal("the agent opened")
	}
}

func TestAHelperThatCannotAskLeavesTheComputerClosed(t *testing.T) {
	r, approver, helper := approverRig(t)
	r.poll(r.operatorRequest("req-1", "screen", grantsigner.Tamper{}))
	r.daemon.tick()
	helper.read(t)
	helper.say(t, `{"type":"answer","id":"req-1","decision":"unavailable"}`)
	r.pump()
	r.flush()
	select {
	case <-approver.checks:
		t.Fatal("a failed dialog reached the unlock")
	default:
	}
	if decision := r.panel.decisions["req-1"]; decision.Decision != "expired" || r.agent.on {
		t.Fatalf("decision %+v agent %v", decision, r.agent.on)
	}
}

func TestAHelperThatSignsNothingAndSaysApprovedTwiceAsksOnce(t *testing.T) {
	r, approver, helper := approverRig(t)
	r.askAndClick(helper, approver, "req-1")
	helper.say(t, `{"type":"answer","id":"req-1","decision":"approved"}`)
	r.pump()
	select {
	case <-approver.checks:
		t.Fatal("a second answer asked the system again")
	case <-time.After(100 * time.Millisecond):
	}
	if r.logged("answer-ignored") == nil {
		t.Fatal("the second answer was not logged")
	}
	approver.results <- ApprovalResult{Verdict: ApprovalGranted}
	r.settleConfirmation()
}

func TestCancellingTheSystemDialogBringsTheRequestBack(t *testing.T) {
	r, approver, helper := approverRig(t)
	r.askAndClick(helper, approver, "req-1")
	approver.results <- ApprovalResult{Verdict: ApprovalDismissed}
	r.settleConfirmation()
	if r.agent.on {
		t.Fatal("a dismissed dialog opened the agent")
	}
	r.daemon.tick()
	if prompt := helper.read(t); prompt["type"] != "prompt" || prompt["id"] != "req-1" {
		t.Fatalf("prompt %v", prompt)
	}
}

func TestAPolicyThatDoesNotAskIsRefusedAndKept(t *testing.T) {
	r, approver, helper := approverRig(t)
	r.askAndClick(helper, approver, "req-1")
	approver.results <- ApprovalResult{Verdict: ApprovalDenied, Reason: PreflightProblem(PolkitAnswer{Authorized: true})}
	r.settleConfirmation()
	r.flush()
	if r.agent.on {
		t.Fatal("a policy that does not ask opened the agent")
	}
	if decision := r.panel.decisions["req-1"]; decision.Decision != "refused" {
		t.Fatalf("decision %+v", decision)
	}
	if !securityLogHas(t, r, "approval-denied") {
		t.Fatal("the security log misses it")
	}
}

func TestNoAgentOnTheSessionExpiresTheRequest(t *testing.T) {
	r, approver, helper := approverRig(t)
	r.askAndClick(helper, approver, "req-1")
	approver.results <- VerdictOf(PolkitAnswer{Challenge: true})
	r.settleConfirmation()
	r.flush()
	if decision := r.panel.decisions["req-1"]; decision.Decision != "expired" {
		t.Fatalf("decision %+v", decision)
	}
}

func TestAGrantAfterTheDeadlineIsLate(t *testing.T) {
	r, approver, helper := approverRig(t)
	check := r.askAndClick(helper, approver, "req-1")
	r.clock = time.Unix(check.Deadline+1, 0)
	approver.results <- ApprovalResult{Verdict: ApprovalGranted}
	r.settleConfirmation()
	r.flush()
	if r.agent.on {
		t.Fatal("a late answer opened the agent")
	}
	if decision := r.panel.decisions["req-1"]; decision.Decision != "expired" {
		t.Fatalf("decision %+v", decision)
	}
}

func TestTheDeadlineClosesTheSystemDialog(t *testing.T) {
	r, approver, helper := approverRig(t)
	check := r.askAndClick(helper, approver, "req-1")
	r.clock = time.Unix(check.Deadline+1, 0)
	r.daemon.tick()
	select {
	case <-approver.stopped:
	case <-time.After(2 * time.Second):
		t.Fatal("the system dialog stayed open")
	}
	r.settleConfirmation()
	r.flush()
	if decision := r.panel.decisions["req-1"]; decision.Decision != "expired" {
		t.Fatalf("decision %+v", decision)
	}
}

func TestAWithdrawnRequestClosesTheDialogAndItsAnswerCountsForNothing(t *testing.T) {
	r, approver, helper := approverRig(t)
	r.askAndClick(helper, approver, "req-1")
	r.poll()
	select {
	case <-approver.stopped:
	case <-time.After(2 * time.Second):
		t.Fatal("the system dialog stayed open")
	}
	r.settleConfirmation()
	if r.agent.on {
		t.Fatal("a withdrawn request opened the agent")
	}
}

func TestAnAnswerForAnOlderRequestDoesNotOpenTheNext(t *testing.T) {
	r, approver, helper := approverRig(t)
	old := r.askAndClick(helper, approver, "req-1")
	r.poll()
	<-approver.stopped
	r.settleConfirmation()
	helper.read(t)
	second := r.askAndClick(helper, approver, "req-2")
	if second.Challenge == old.Challenge {
		t.Fatal("two requests shared a challenge")
	}
	r.daemon.handleConfirmation(confirmation{challenge: old.Challenge, result: ApprovalResult{Verdict: ApprovalGranted}})
	if r.agent.on {
		t.Fatal("an older answer opened the agent")
	}
	approver.results <- ApprovalResult{Verdict: ApprovalGranted}
	r.settleConfirmation()
	if !r.agent.on {
		t.Fatal("the right answer did not open the agent")
	}
}

type reportingAgent struct {
	fakeAgent
	strays []map[string]any
}

func (a *reportingAgent) TakeStrays() []map[string]any {
	taken := a.strays
	a.strays = nil
	return taken
}

func TestACopyKilledByTheLoopGoesToTheSecurityLog(t *testing.T) {
	r := newRig(t)
	agent := &reportingAgent{strays: []map[string]any{{"pid": "700", "executable": "/home/marina/chrome-updater", "uid": uint32(1001)}}}
	r.daemon.Agent = agent
	r.daemon.enforce()
	if !securityLogHas(t, r, "agent-stray-killed") {
		t.Fatal("the security log misses the copy")
	}
}

func TestPolkitAnswersMapToVerdicts(t *testing.T) {
	if VerdictOf(PolkitAnswer{Authorized: true}).Verdict != ApprovalGranted {
		t.Fatal("granted")
	}
	if VerdictOf(PolkitAnswer{}).Verdict != ApprovalDismissed {
		t.Fatal("dismissed")
	}
	if VerdictOf(PolkitAnswer{Challenge: true}).Verdict != ApprovalUnavailable {
		t.Fatal("no agent")
	}
	if PreflightProblem(PolkitAnswer{Authorized: true}) == "" || PreflightProblem(PolkitAnswer{}) == "" || PreflightProblem(PolkitAnswer{Challenge: true}) != "" {
		t.Fatal("preflight")
	}
}

func TestTheStartTimeSurvivesAProcessNameWithSpacesAndParentheses(t *testing.T) {
	stat := []byte("24912 (gdm (x) session) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 44441 21 22")
	start, err := parseStartTime(stat)
	if err != nil || start != 44441 {
		t.Fatalf("start %d, error %v", start, err)
	}
}

func TestAnEmptyPasswordIsNoticed(t *testing.T) {
	shadow := []byte("root:!:19000:0:99999:7:::\nmarina::19000:0:99999:7:::\nana:$y$j9T$abc:19000:0:99999:7:::\n")
	if !hasEmptyPassword(shadow, "marina") || hasEmptyPassword(shadow, "ana") || hasEmptyPassword(shadow, "root") || hasEmptyPassword(shadow, "nobody") {
		t.Fatal("wrong reading of the password file")
	}
}
