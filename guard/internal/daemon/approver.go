package daemon

import (
	"context"
	"errors"
	"time"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/guardlog"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/request"
)

type ApprovalVerdict string

const (
	ApprovalGranted     ApprovalVerdict = "granted"
	ApprovalDismissed   ApprovalVerdict = "dismissed"
	ApprovalDenied      ApprovalVerdict = "denied"
	ApprovalUnavailable ApprovalVerdict = "unavailable"
	agentStartTimeout                   = 10 * time.Second
)

type AgentSubject struct {
	PID       uint32 `json:"pid"`
	StartTime uint64 `json:"startTime"`
	UID       uint32 `json:"uid"`
}

type ApprovalCheck struct {
	Prompt     request.Prompt
	Person     Peer
	Minutes    int64
	Challenge  string
	Deadline   int64
	StartAgent func(ctx context.Context, subject AgentSubject) error
	StopAgent  func()
}

type agentMessage struct {
	Type  string `json:"type"`
	ID    string `json:"id"`
	Nonce string `json:"nonce,omitempty"`
	AgentSubject
}

type ApprovalResult struct {
	Verdict ApprovalVerdict
	Reason  string
}

type Approver func(ctx context.Context, check ApprovalCheck) ApprovalResult

type confirmation struct {
	challenge string
	result    ApprovalResult
}

func (d *Daemon) display() string {
	if d.Display == nil {
		return ""
	}
	return d.Display()
}

func (d *Daemon) showForApprover(helper *Helper, now int64) {
	prompt := d.queue[0]
	deadline := approvalDeadline(prompt, now)
	challenge, err := approvalChallenge(prompt, helper.Account, now, deadline)
	if err != nil {
		return
	}
	message := promptMessage{Type: "prompt", Prompt: prompt, Minutes: d.Config.WindowSeconds / 60, AnswerSeconds: answerSeconds, Display: d.display()}
	if !helper.Send(message) {
		return
	}
	d.queue = d.queue[1:]
	d.active, d.activeHelper, d.challenge, d.challengeUntil = &prompt, helper, challenge, deadline
}

func (d *Daemon) routeToApprover(helper *Helper, message HelperMessage) bool {
	if d.cancelConfirm != nil {
		d.Log.Write("answer-ignored", guardlog.Fields{"id": message.ID, "user": helper.User})
		return true
	}
	if message.Decision != "approved" {
		return false
	}
	check := ApprovalCheck{Prompt: *d.active, Person: helper.Peer, Minutes: d.Config.WindowSeconds / 60, Challenge: d.challenge, Deadline: d.challengeUntil}
	check.StartAgent = func(ctx context.Context, subject AgentSubject) error {
		return d.startHelperAgent(ctx, helper, check.Prompt, subject)
	}
	check.StopAgent = func() { helper.Send(agentMessage{Type: "agent-stop", ID: check.Prompt.ID}) }
	ctx, cancel := context.WithCancel(context.Background())
	d.cancelConfirm = cancel
	d.Log.Write("approval-asked", guardlog.Fields{"id": check.Prompt.ID, "user": helper.User})
	go func() {
		d.confirmations <- confirmation{challenge: check.Challenge, result: d.Approver(ctx, check)}
	}()
	return true
}

func (d *Daemon) startHelperAgent(ctx context.Context, helper *Helper, prompt request.Prompt, subject AgentSubject) error {
	if !helper.Send(agentMessage{Type: "agent", ID: prompt.ID, Nonce: prompt.Nonce, AgentSubject: subject}) {
		return errors.New("the helper is gone")
	}
	limit := time.NewTimer(agentStartTimeout)
	defer limit.Stop()
	for {
		select {
		case reply := <-d.agentReplies:
			if reply.ID != prompt.ID {
				continue
			}
			if reply.Type == "agent-ready" {
				return nil
			}
			return errors.New(reply.Problem)
		case <-ctx.Done():
			return ctx.Err()
		case <-limit.C:
			return errors.New("the helper did not answer")
		}
	}
}

func (d *Daemon) handleAgentReply(helper *Helper, message HelperMessage) {
	if d.active == nil || d.activeHelper != helper || d.active.ID != message.ID {
		return
	}
	select {
	case d.agentReplies <- message:
	default:
	}
}

func (d *Daemon) handleConfirmation(result confirmation) {
	if d.active == nil || d.cancelConfirm == nil || d.challenge != result.challenge {
		d.Log.Write("approval-result-ignored", guardlog.Fields{"verdict": string(result.result.Verdict)})
		return
	}
	prompt, helper, deadline := *d.active, d.activeHelper, d.challengeUntil
	d.clearActive()
	late := d.Now().Unix() > deadline
	switch {
	case late:
		d.record("request-expired", guardlog.Fields{"id": prompt.ID, "reason": "the unlock finished after the deadline", "user": helper.User}, signed(prompt))
		d.decide(prompt.ID, "expired", nil, "", signed(prompt))
	case result.result.Verdict == ApprovalGranted:
		d.openWindow(prompt, helper.User)
	case result.result.Verdict == ApprovalDismissed:
		d.record("approval-dismissed", guardlog.Fields{"id": prompt.ID, "user": helper.User}, signed(prompt))
		d.queue = append([]request.Prompt{prompt}, d.queue...)
	case result.result.Verdict == ApprovalDenied:
		d.record("approval-denied", guardlog.Fields{"id": prompt.ID, "user": helper.User, "reason": result.result.Reason}, signed(prompt))
		d.decide(prompt.ID, "refused", nil, "", signed(prompt))
	default:
		d.record("approval-unavailable", guardlog.Fields{"id": prompt.ID, "user": helper.User, "reason": result.result.Reason}, signed(prompt))
		d.decide(prompt.ID, "expired", nil, "", signed(prompt))
	}
}
