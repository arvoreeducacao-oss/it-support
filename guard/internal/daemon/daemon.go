package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"time"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/config"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/guardlog"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/panel"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/request"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/signedgrant"
)

const (
	pollEvery          = 10 * time.Second
	enforceEvery       = 30 * time.Second
	InstallGrace       = 2 * time.Minute
	answerSeconds      = 240
	helperSlackSeconds = 15
	handledMemory      = 600
	decisionRetryFor   = 10 * time.Minute
	stateRetryFor      = 2 * time.Minute
	enrollTimeout      = 3 * time.Minute
	enrollRetryAfter   = 10 * time.Minute
	MaxRequestsPerPoll = 20
	MaxKeysPerPoll     = 200
	maxPending         = 50
	maxRemembered      = 2000
	unsignedKeptPerDay = 20
	heldReportEvery    = time.Hour
	maxHeldKinds       = 20
	clockSlackSeconds  = 10
)

type Agent interface {
	Open() error
	Close() (bool, error)
	Executable() (string, error)
}

type identityKeeper interface {
	KeepIdentityPrivate(savedPath string) (bool, error)
}

type strayReporter interface {
	TakeStrays() []map[string]any
}

type Panel interface {
	Requests(ctx context.Context) (panel.Poll, error)
	Decide(ctx context.Context, id string, decision panel.Decision) error
	State(ctx context.Context, state panel.State) error
}

type Window struct {
	Until         int64  `json:"until"`
	SeenAt        int64  `json:"seenAt"`
	Boot          string `json:"boot"`
	RequestID     string `json:"requestId"`
	Kind          string `json:"kind"`
	Asker         string `json:"asker"`
	OperatorName  string `json:"operatorName,omitempty"`
	OperatorEmail string `json:"operatorEmail,omitempty"`
	User          string `json:"user"`
}

type Installed struct {
	InstalledAt int64 `json:"installedAt"`
}

type Options struct {
	Config          config.Config
	Layout          config.Layout
	Verifier        *signedgrant.Verifier
	Panel           Panel
	Agent           Agent
	Log             *guardlog.Log
	Security        *guardlog.Log
	Hub             *Hub
	Version         string
	Now             func() time.Time
	ConsoleSession  func() (uint32, bool)
	Enroll          Enroller
	EnrollOnConnect bool
	Approver        Approver
	Display         func() string
	BootID          func() string
}

type outgoing struct {
	what     string
	deadline time.Time
	send     func(ctx context.Context) error
}

type pollResult struct {
	poll panel.Poll
	err  error
}

type promptMessage struct {
	Type string `json:"type"`
	request.Prompt
	Minutes       int64  `json:"minutes"`
	AnswerSeconds int64  `json:"answerSeconds"`
	Challenge     string `json:"challenge"`
	KeyBlob       string `json:"keyBlob"`
	Setup         string `json:"setup,omitempty"`
	Display       string `json:"display,omitempty"`
}

type stateMessage struct {
	Type          string `json:"type"`
	Open          bool   `json:"open"`
	Until         int64  `json:"until,omitempty"`
	Kind          string `json:"kind,omitempty"`
	Asker         string `json:"asker,omitempty"`
	OperatorName  string `json:"operatorName,omitempty"`
	OperatorEmail string `json:"operatorEmail,omitempty"`
	Display       string `json:"display,omitempty"`
}

type dismissMessage struct {
	Type string `json:"type"`
	ID   string `json:"id"`
}

type Daemon struct {
	Options
	window         *Window
	enforceAfter   time.Time
	handled        map[string]int64
	nonces         map[string]int64
	queue          []request.Prompt
	active         *request.Prompt
	activeHelper   *Helper
	helpers        []*Helper
	panelDown      bool
	droppedSummary string
	enforceError   string
	windowError    string
	identityError  string
	agentNote      string
	lastRejected   time.Time
	lastTruncated  int
	outbox         chan outgoing
	challenge      string
	challengeUntil int64
	enrollReason   map[string]string
	approvalKeys   map[string]ApprovalKey
	enrolling      map[string]bool
	enrollFailed   map[string]time.Time
	setupNeeded    map[string]enrollment
	enrollments    chan enrollment
	confirmations  chan confirmation
	agentReplies   chan HelperMessage
	cancelConfirm  context.CancelFunc
	unsignedDay    int64
	unsignedKept   int
	unsignedHeld   map[string]int
	heldReported   time.Time
}

func New(options Options) *Daemon {
	if options.Now == nil {
		options.Now = time.Now
	}
	return &Daemon{
		Options:       options,
		handled:       map[string]int64{},
		nonces:        map[string]int64{},
		outbox:        make(chan outgoing, 256),
		approvalKeys:  map[string]ApprovalKey{},
		enrolling:     map[string]bool{},
		enrollFailed:  map[string]time.Time{},
		enrollReason:  map[string]string{},
		setupNeeded:   map[string]enrollment{},
		enrollments:   make(chan enrollment, 8),
		confirmations: make(chan confirmation, 8),
		agentReplies:  make(chan HelperMessage, 4),
		unsignedHeld:  map[string]int{},
	}
}

func (d *Daemon) Run(ctx context.Context) {
	d.start()
	polls := make(chan pollResult, 1)
	go d.pollPanel(ctx, polls)
	go d.sendToPanel(ctx)
	enforce := time.NewTicker(enforceEvery)
	defer enforce.Stop()
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			d.Log.Write("stop", nil)
			return
		case result := <-polls:
			d.handlePoll(result)
		case event := <-d.Hub.Events:
			d.handleHelper(event)
		case result := <-d.enrollments:
			d.handleEnrollment(result)
		case result := <-d.confirmations:
			d.handleConfirmation(result)
		case <-enforce.C:
			d.enforce()
		case <-tick.C:
			d.tick()
		}
	}
}

func (d *Daemon) pollPanel(ctx context.Context, results chan<- pollResult) {
	for {
		attempt, cancel := context.WithTimeout(ctx, 20*time.Second)
		poll, err := d.Panel.Requests(attempt)
		cancel()
		select {
		case results <- pollResult{poll: poll, err: err}:
		case <-ctx.Done():
			return
		}
		select {
		case <-time.After(pollEvery):
		case <-ctx.Done():
			return
		}
	}
}

func (d *Daemon) sendToPanel(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case item := <-d.outbox:
			for {
				attempt, cancel := context.WithTimeout(ctx, 20*time.Second)
				err := item.send(attempt)
				cancel()
				if err == nil || ctx.Err() != nil {
					break
				}
				var status panel.StatusError
				if errors.As(err, &status) && status.Final() {
					d.Log.Write("panel-send-refused", guardlog.Fields{"what": item.what, "error": err.Error()})
					break
				}
				if d.Now().After(item.deadline) {
					d.Log.Write("panel-send-failed", guardlog.Fields{"what": item.what, "error": err.Error()})
					break
				}
				select {
				case <-time.After(5 * time.Second):
				case <-ctx.Done():
					return
				}
			}
		}
	}
}

func (d *Daemon) post(item outgoing) {
	select {
	case d.outbox <- item:
	default:
		d.Log.Write("panel-send-dropped", guardlog.Fields{"what": item.what})
	}
}

func signed(prompt request.Prompt) bool {
	return prompt.Asker == "operator"
}

func (d *Daemon) record(event string, fields guardlog.Fields, signed bool) {
	d.Log.Write(event, fields)
	if signed {
		d.Security.Write(event, fields)
		return
	}
	if day := d.Now().Unix() / 86400; day != d.unsignedDay {
		d.unsignedDay, d.unsignedKept = day, 0
	}
	if d.unsignedKept < unsignedKeptPerDay {
		d.unsignedKept++
		d.Security.Write(event, fields)
		return
	}
	kind := event
	if reason, ok := fields["reason"].(string); ok {
		kind += ": " + reason
	}
	if _, known := d.unsignedHeld[kind]; !known && len(d.unsignedHeld) >= maxHeldKinds {
		kind = "other"
	}
	d.unsignedHeld[kind]++
}

func (d *Daemon) reportHeld() {
	if len(d.unsignedHeld) == 0 || d.Now().Sub(d.heldReported) < heldReportEvery {
		return
	}
	total := 0
	for _, count := range d.unsignedHeld {
		total += count
	}
	d.Security.Write("unsigned-events-held", guardlog.Fields{"count": total, "events": d.unsignedHeld})
	d.unsignedHeld = map[string]int{}
	d.heldReported = d.Now()
}

func (d *Daemon) decide(id, decision string, until *int64, user string, signed bool) {
	d.record("decision", guardlog.Fields{"id": id, "decision": decision, "until": until, "user": user}, signed)
	d.sendDecision(id, decision, until, user)
}

func (d *Daemon) sendDecision(id, decision string, until *int64, user string) {
	payload := panel.Decision{Decision: decision, Until: until}
	if user != "" {
		payload.User = &user
	}
	d.post(outgoing{
		what:     "decision " + id,
		deadline: d.Now().Add(decisionRetryFor),
		send:     func(ctx context.Context) error { return d.Panel.Decide(ctx, id, payload) },
	})
}

func (d *Daemon) reportState() {
	state := panel.State{Open: d.window != nil, Version: d.Version}
	if d.window != nil {
		until := d.window.Until
		state.Until = &until
	}
	d.post(outgoing{
		what:     "state",
		deadline: d.Now().Add(stateRetryFor),
		send:     func(ctx context.Context) error { return d.Panel.State(ctx, state) },
	})
}

func (d *Daemon) stateMessage() stateMessage {
	if d.window == nil {
		return stateMessage{Type: "state"}
	}
	return stateMessage{
		Type:          "state",
		Open:          true,
		Until:         d.window.Until,
		Kind:          d.window.Kind,
		Asker:         d.window.Asker,
		OperatorName:  d.window.OperatorName,
		OperatorEmail: d.window.OperatorEmail,
		Display:       d.display(),
	}
}

func (d *Daemon) broadcastState() {
	message := d.stateMessage()
	for _, helper := range d.helpers {
		helper.Send(message)
	}
}

func readJSON(path string, into any) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, into)
}

func WriteJSON(path string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	temporary, err := os.CreateTemp(filepath.Dir(path), ".guard-*")
	if err != nil {
		return err
	}
	defer os.Remove(temporary.Name())
	if err := temporary.Chmod(0o600); err != nil {
		temporary.Close()
		return err
	}
	if _, err := temporary.Write(data); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	return os.Rename(temporary.Name(), path)
}

func (d *Daemon) start() {
	now := d.Now()
	d.Log.Write("start", guardlog.Fields{"version": d.Version, "node": d.Config.Node, "panel": d.Config.Panel})
	var installed Installed
	if readJSON(d.Layout.InstalledPath, &installed) == nil && installed.InstalledAt <= now.Unix() {
		d.enforceAfter = time.Unix(installed.InstalledAt, 0).Add(InstallGrace)
	}
	var revoked []string
	if readJSON(d.Layout.RevokedPath, &revoked) == nil {
		d.Verifier.RememberRevoked(revoked)
	}
	var keys map[string]ApprovalKey
	if readJSON(d.Layout.ApprovalKeys, &keys) == nil {
		for account, key := range keys {
			if _, err := key.publicKey(); err == nil {
				d.approvalKeys[account] = key
			}
		}
	}
	var window Window
	if readJSON(d.Layout.WindowPath, &window) == nil && d.canResume(window, now.Unix()) {
		d.window = &window
		d.record("window-resumed", guardlog.Fields{"id": window.RequestID, "until": window.Until, "user": window.User}, true)
		if err := d.Agent.Open(); err != nil {
			d.Log.Write("agent-open-failed", guardlog.Fields{"error": err.Error()})
		}
	} else {
		os.Remove(d.Layout.WindowPath)
		if now.Before(d.enforceAfter) {
			d.Log.Write("agent-left-on-after-install", guardlog.Fields{"until": d.enforceAfter.Unix()})
		}
		d.enforce()
	}
	d.reportState()
}

func (d *Daemon) canResume(window Window, now int64) bool {
	if window.Until <= now {
		return false
	}
	reason := ""
	switch {
	case window.Boot == "" || window.Boot != d.bootID():
		reason = "the computer started again since the window was saved"
	case now < window.SeenAt || window.SeenAt == 0:
		reason = "the clock is behind the last moment the window was seen open"
	case window.Until > now+int64(d.Config.WindowSeconds):
		reason = "the window ends later than one window from now"
	default:
		return true
	}
	d.record("window-not-resumed", guardlog.Fields{"id": window.RequestID, "until": window.Until, "seenAt": window.SeenAt, "now": now, "reason": reason}, true)
	return false
}

func (d *Daemon) bootID() string {
	if d.BootID == nil {
		return ""
	}
	return d.BootID()
}

func (d *Daemon) saveWindow() {
	if err := WriteJSON(d.Layout.WindowPath, d.window); err != nil {
		if err.Error() != d.windowError {
			d.Log.Write("window-save-failed", guardlog.Fields{"error": err.Error()})
		}
		d.windowError = err.Error()
		return
	}
	d.windowError = ""
}

func (d *Daemon) noteExecutable() {
	path, err := d.Agent.Executable()
	note := path
	if err != nil {
		note += "\n" + err.Error()
	}
	if note == d.agentNote {
		return
	}
	d.agentNote = note
	if err != nil {
		d.Log.Write("agent-executable-fallback", guardlog.Fields{"path": path, "reason": err.Error()})
		return
	}
	d.Log.Write("agent-executable", guardlog.Fields{"path": path})
}

func (d *Daemon) keepIdentityPrivate() {
	keeper, ok := d.Agent.(identityKeeper)
	if !ok {
		return
	}
	changed, err := keeper.KeepIdentityPrivate(d.Layout.AgentIdentity)
	if err != nil {
		if err.Error() != d.identityError {
			d.Log.Write("agent-identity-failed", guardlog.Fields{"error": err.Error()})
		}
		d.identityError = err.Error()
		return
	}
	d.identityError = ""
	if changed {
		d.Log.Write("agent-identity-private", guardlog.Fields{})
	}
}

func (d *Daemon) enforce() {
	defer d.reportStrays()
	d.noteExecutable()
	d.keepIdentityPrivate()
	if d.window != nil {
		d.saveWindow()
		return
	}
	if d.Now().Before(d.enforceAfter) {
		return
	}
	changed, err := d.Agent.Close()
	if err != nil {
		if err.Error() != d.enforceError {
			d.Log.Write("agent-close-failed", guardlog.Fields{"error": err.Error()})
		}
		d.enforceError = err.Error()
		return
	}
	d.enforceError = ""
	if changed {
		d.Log.Write("agent-stopped", guardlog.Fields{"reason": "no open window"})
	}
}

func (d *Daemon) reportStrays() {
	reporter, ok := d.Agent.(strayReporter)
	if !ok {
		return
	}
	for _, stray := range reporter.TakeStrays() {
		d.record("agent-stray-killed", guardlog.Fields(stray), false)
	}
}

func limit(items []json.RawMessage, most int) []json.RawMessage {
	if len(items) > most {
		return items[:most]
	}
	return items
}

func (d *Daemon) trust(poll panel.Poll) {
	known := map[string]bool{}
	for _, credential := range d.Verifier.Revoked() {
		known[credential] = true
	}
	dropped := d.Verifier.Trust(limit(poll.Keys, MaxKeysPerPoll), limit(poll.Revoked, MaxKeysPerPoll))
	if revoked := d.Verifier.Revoked(); len(revoked) != len(known) {
		if err := WriteJSON(d.Layout.RevokedPath, revoked); err != nil {
			d.Log.Write("revocations-save-failed", guardlog.Fields{"error": err.Error()})
		}
		var added []string
		for _, credential := range revoked {
			if !known[credential] {
				added = append(added, credential)
			}
		}
		d.Log.Write("revocations-kept", guardlog.Fields{"count": len(revoked), "added": added})
	}
	reasons := map[string]int{}
	for _, item := range dropped {
		reasons[item.Reason]++
	}
	summary := fmt.Sprint(len(dropped), reasons)
	if summary != d.droppedSummary && len(dropped) > 0 {
		d.Log.Write("keys-ignored", guardlog.Fields{"count": len(dropped), "reasons": reasons})
	}
	d.droppedSummary = summary
}

func (d *Daemon) useNonce(prompt request.Prompt) error {
	if prompt.Nonce == "" {
		return nil
	}
	if _, used := d.nonces[prompt.Nonce]; used {
		return signedgrant.Refusal("the grant was already used for another request")
	}
	remember(d.nonces, prompt.Nonce, prompt.GrantExp, d.Now().Unix())
	return nil
}

func remember(entries map[string]int64, key string, until, now int64) {
	if len(entries) >= maxRemembered {
		for entry, expiry := range entries {
			if expiry < now {
				delete(entries, entry)
			}
		}
	}
	for len(entries) >= maxRemembered {
		oldest, oldestExpiry := "", int64(0)
		for entry, expiry := range entries {
			if oldest == "" || expiry < oldestExpiry {
				oldest, oldestExpiry = entry, expiry
			}
		}
		delete(entries, oldest)
	}
	entries[key] = until
}

func (d *Daemon) handlePoll(result pollResult) {
	if result.err != nil {
		if !d.panelDown {
			d.Log.Write("panel-unreachable", guardlog.Fields{"error": result.err.Error()})
		}
		d.panelDown = true
		return
	}
	if d.panelDown {
		d.Log.Write("panel-reachable", nil)
	}
	d.panelDown = false
	d.trust(result.poll)
	d.endWindow(result.poll.Ended)
	now := d.Now()
	present := map[string]bool{}
	requests := result.poll.Requests
	if len(requests) > MaxRequestsPerPoll {
		if len(requests) != d.lastTruncated {
			d.Log.Write("requests-truncated", guardlog.Fields{"received": len(requests), "read": MaxRequestsPerPoll})
		}
		d.lastTruncated = len(requests)
		requests = requests[:MaxRequestsPerPoll]
	}
	for _, raw := range requests {
		key, hasID := request.Key(raw)
		present[key] = true
		if _, seen := d.handled[key]; seen {
			continue
		}
		remember(d.handled, key, now.Unix()+handledMemory, now.Unix())
		prompt, err := request.Check(raw, d.Verifier, d.Config.Node, now)
		if err == nil && len(d.queue) >= maxPending {
			err = signedgrant.Refusal("too many requests are waiting for the person")
		}
		if err == nil {
			err = d.useNonce(prompt)
		}
		if err != nil {
			d.record("request-refused", guardlog.Fields{
				"id":         key,
				"kind":       prompt.Kind,
				"asker":      prompt.Asker,
				"operator":   prompt.OperatorEmail,
				"credential": prompt.Credential,
				"reason":     signedgrant.ReasonOf(err),
			}, false)
			if hasID {
				d.sendDecision(key, "refused", nil, "")
			}
			continue
		}
		remember(d.handled, key, prompt.ExpiresAt+handledMemory, now.Unix())
		d.record("request-accepted", guardlog.Fields{
			"id":         prompt.ID,
			"kind":       prompt.Kind,
			"asker":      prompt.Asker,
			"operator":   prompt.OperatorEmail,
			"name":       prompt.OperatorName,
			"credential": prompt.Credential,
			"selfEmail":  prompt.SelfEmail,
			"expiresAt":  prompt.ExpiresAt,
		}, signed(prompt))
		d.queue = append(d.queue, prompt)
	}
	sort.SliceStable(d.queue, func(i, j int) bool { return d.queue[i].CreatedAt < d.queue[j].CreatedAt })
	d.withdraw(present)
	d.forget(now.Unix())
}

func (d *Daemon) endWindow(ended []panel.Ended) {
	for _, item := range ended {
		if d.window != nil && item.ID == d.window.RequestID {
			d.closeWindow("ended by the operator", item.By)
		}
	}
}

func (d *Daemon) withdraw(present map[string]bool) {
	kept := d.queue[:0]
	for _, prompt := range d.queue {
		if present[prompt.ID] {
			kept = append(kept, prompt)
			continue
		}
		d.record("request-withdrawn", guardlog.Fields{"id": prompt.ID}, signed(prompt))
	}
	d.queue = kept
	if d.active != nil && !present[d.active.ID] {
		d.record("request-withdrawn", guardlog.Fields{"id": d.active.ID}, signed(*d.active))
		d.activeHelper.Send(dismissMessage{Type: "dismiss", ID: d.active.ID})
		d.clearActive()
	}
}

func (d *Daemon) clearActive() {
	if d.cancelConfirm != nil {
		d.cancelConfirm()
		d.cancelConfirm = nil
	}
	d.active, d.activeHelper, d.challenge, d.challengeUntil = nil, nil, "", 0
}

func (d *Daemon) forget(now int64) {
	for key, until := range d.handled {
		if until < now {
			delete(d.handled, key)
		}
	}
	for nonce, exp := range d.nonces {
		if exp < now {
			delete(d.nonces, nonce)
		}
	}
}

func (d *Daemon) tick() {
	now := d.Now().Unix()
	d.watchWindow(now)
	if d.cancelConfirm != nil && now > d.challengeUntil {
		d.cancelConfirm()
	}
	if d.active != nil && now > d.active.ExpiresAt+helperSlackSeconds {
		d.record("request-expired", guardlog.Fields{"id": d.active.ID, "reason": "the helper did not answer"}, signed(*d.active))
		d.activeHelper.Send(dismissMessage{Type: "dismiss", ID: d.active.ID})
		d.decide(d.active.ID, "expired", nil, "", signed(*d.active))
		d.clearActive()
	}
	d.dispatch(now)
	d.reportHeld()
}

func (d *Daemon) watchWindow(now int64) {
	if d.window == nil {
		return
	}
	switch {
	case now >= d.window.Until:
		d.closeWindow("time is up", "")
	case now < d.window.SeenAt-clockSlackSeconds:
		d.closeWindow("the clock went back", "")
	case now > d.window.SeenAt:
		d.window.SeenAt = now
	}
}

func (d *Daemon) helperFor(session uint32) *Helper {
	for index := len(d.helpers) - 1; index >= 0; index-- {
		if d.helpers[index].Session == session {
			return d.helpers[index]
		}
	}
	return nil
}

func (d *Daemon) dispatch(now int64) {
	kept := d.queue[:0]
	for _, prompt := range d.queue {
		if prompt.ExpiresAt <= now {
			d.record("request-expired", guardlog.Fields{"id": prompt.ID, "reason": "nobody logged in could see the window"}, signed(prompt))
			d.decide(prompt.ID, "expired", nil, "", signed(prompt))
			continue
		}
		kept = append(kept, prompt)
	}
	d.queue = kept
	if d.active != nil || len(d.queue) == 0 {
		return
	}
	session, ok := d.ConsoleSession()
	if !ok {
		return
	}
	helper := d.helperFor(session)
	if helper == nil {
		return
	}
	if d.Approver != nil {
		d.showForApprover(helper, now)
		return
	}
	account := helper.Account
	key, enrolled := d.approvalKeys[account]
	if !enrolled {
		if missing, needed := d.setupNeeded[account]; needed && missing.request == d.queue[0].ID {
			d.showWithoutKey(helper, missing)
			return
		}
		if failedAt, failed := d.enrollFailed[account]; failed && d.Now().Sub(failedAt) < enrollRetryAfter {
			for _, prompt := range d.queue {
				d.record("request-refused", guardlog.Fields{"id": prompt.ID, "user": helper.User, "reason": "no approval key for the person: " + d.enrollReason[account]}, signed(prompt))
				d.decide(prompt.ID, "refused", nil, "", signed(prompt))
			}
			d.queue = d.queue[:0]
			return
		}
		d.enroll(helper.Peer, d.queue[0].ID)
		return
	}
	prompt := d.queue[0]
	deadline := approvalDeadline(prompt, now)
	challenge, err := approvalChallenge(prompt, account, now, deadline)
	if err != nil {
		return
	}
	message := promptMessage{Type: "prompt", Prompt: prompt, Minutes: d.Config.WindowSeconds / 60, AnswerSeconds: answerSeconds, Challenge: challenge, KeyBlob: key.Blob}
	if !helper.Send(message) {
		return
	}
	d.queue = d.queue[1:]
	d.active, d.activeHelper, d.challenge, d.challengeUntil = &prompt, helper, challenge, deadline
}

func (d *Daemon) showWithoutKey(helper *Helper, missing enrollment) {
	prompt := d.queue[0]
	var setup SetupNeeded
	errors.As(missing.err, &setup)
	message := promptMessage{Type: "prompt", Prompt: prompt, Minutes: d.Config.WindowSeconds / 60, AnswerSeconds: answerSeconds, Setup: setup.Setup}
	if !helper.Send(message) {
		return
	}
	d.record("approval-setup-needed", guardlog.Fields{"id": prompt.ID, "user": helper.User, "reason": setup.Reason}, signed(prompt))
	d.queue = d.queue[1:]
	d.active, d.activeHelper, d.challenge, d.challengeUntil = &prompt, helper, "", 0
}

func (d *Daemon) enroll(person Peer, request string) {
	if d.enrolling[person.Account] || d.Enroll == nil {
		return
	}
	d.enrolling[person.Account] = true
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), enrollTimeout)
		defer cancel()
		key, err := d.Enroll(ctx, person)
		if err == nil {
			_, err = key.publicKey()
		}
		d.enrollments <- enrollment{account: person.Account, request: request, key: key, err: err}
	}()
}

func (d *Daemon) handleEnrollment(result enrollment) {
	delete(d.enrolling, result.account)
	delete(d.setupNeeded, result.account)
	var setup SetupNeeded
	if result.err != nil && result.request != "" && errors.As(result.err, &setup) {
		d.setupNeeded[result.account] = result
		if d.enrollReason[result.account] != result.err.Error() {
			d.record("approval-key-failed", guardlog.Fields{"account": result.account, "error": result.err.Error()}, true)
		}
		d.enrollReason[result.account] = result.err.Error()
		return
	}
	if result.err != nil {
		repeated := d.enrollReason[result.account] == result.err.Error()
		d.enrollFailed[result.account] = d.Now()
		d.enrollReason[result.account] = result.err.Error()
		if repeated {
			d.Log.Write("approval-key-failed", guardlog.Fields{"account": result.account, "error": result.err.Error()})
		} else {
			d.record("approval-key-failed", guardlog.Fields{"account": result.account, "error": result.err.Error()}, true)
		}
		return
	}
	delete(d.enrollFailed, result.account)
	delete(d.enrollReason, result.account)
	result.key.CreatedAt = d.Now().Unix()
	d.approvalKeys[result.account] = result.key
	if err := WriteJSON(d.Layout.ApprovalKeys, d.approvalKeys); err != nil {
		d.Log.Write("approval-key-save-failed", guardlog.Fields{"error": err.Error()})
	}
	d.record("approval-key-created", guardlog.Fields{"account": result.account, "publicKey": result.key.PublicKey}, true)
}

func (d *Daemon) replaceApprovalKey(person Peer) {
	delete(d.approvalKeys, person.Account)
	if err := WriteJSON(d.Layout.ApprovalKeys, d.approvalKeys); err != nil {
		d.Log.Write("approval-key-save-failed", guardlog.Fields{"error": err.Error()})
	}
	if d.EnrollOnConnect {
		d.enroll(person, "")
	}
}

func (d *Daemon) handleHelper(event HelperEvent) {
	switch event.Kind {
	case helperRejected:
		if d.Now().Sub(d.lastRejected) > time.Minute {
			d.Log.Write("helper-rejected", guardlog.Fields{"error": event.Err.Error()})
			d.lastRejected = d.Now()
		}
	case helperConnected:
		d.helpers = append(d.helpers, event.Helper)
		d.Log.Write("helper-connected", guardlog.Fields{"user": event.Helper.User, "pid": event.Helper.PID})
		event.Helper.Send(d.stateMessage())
		if _, enrolled := d.approvalKeys[event.Helper.Account]; !enrolled && d.EnrollOnConnect {
			d.enroll(event.Helper.Peer, "")
		}
	case helperGone:
		for index, helper := range d.helpers {
			if helper == event.Helper {
				d.helpers = append(d.helpers[:index], d.helpers[index+1:]...)
				break
			}
		}
		if d.activeHelper == event.Helper {
			d.queue = append([]request.Prompt{*d.active}, d.queue...)
			d.clearActive()
		}
	case helperSaid:
		d.handleMessage(event.Helper, event.Message)
	}
}

func (d *Daemon) handleMessage(helper *Helper, message HelperMessage) {
	switch message.Type {
	case "shown":
		if d.active != nil && d.active.ID == message.ID && d.activeHelper == helper {
			d.Log.Write("window-shown", guardlog.Fields{"id": message.ID, "user": helper.User})
		}
	case "answer":
		if d.active == nil || d.active.ID != message.ID || d.activeHelper != helper {
			d.Log.Write("answer-ignored", guardlog.Fields{"id": message.ID, "user": helper.User})
			return
		}
		if d.Approver != nil && d.routeToApprover(helper, message) {
			return
		}
		prompt, challenge, challengeUntil := *d.active, d.challenge, d.challengeUntil
		d.clearActive()
		switch message.Decision {
		case "approved":
			if !approvalIsValid(d.approvalKeys[helper.Account], challenge, message.Signature) {
				d.record("approval-signature-invalid", guardlog.Fields{"id": prompt.ID, "user": helper.User, "pid": helper.PID}, true)
				d.decide(prompt.ID, "refused", nil, helper.User, signed(prompt))
				return
			}
			if d.Now().Unix() > challengeUntil {
				d.record("request-expired", guardlog.Fields{"id": prompt.ID, "reason": "approved after the challenge expired", "user": helper.User}, signed(prompt))
				d.decide(prompt.ID, "expired", nil, "", signed(prompt))
				return
			}
			d.openWindow(prompt, helper.User)
		case "key-unusable":
			d.record("approval-key-unusable", guardlog.Fields{
				"id":      prompt.ID,
				"user":    helper.User,
				"account": helper.Account,
				"problem": message.Problem,
				"reason":  "the person unlocked the computer, but the approval key could not sign; making a new key",
			}, true)
			d.decide(prompt.ID, "expired", nil, "", signed(prompt))
			d.replaceApprovalKey(helper.Peer)
		case "refused", "timeout":
			d.record("request-refused-by-person", guardlog.Fields{"id": prompt.ID, "user": helper.User, "answer": message.Decision}, signed(prompt))
			d.decide(prompt.ID, "refused", nil, helper.User, signed(prompt))
		case "unavailable":
			d.record("request-expired", guardlog.Fields{"id": prompt.ID, "reason": "the helper could not ask the person", "user": helper.User}, signed(prompt))
			d.decide(prompt.ID, "expired", nil, "", signed(prompt))
		default:
			d.record("request-expired", guardlog.Fields{"id": prompt.ID, "reason": "the screen stayed locked"}, signed(prompt))
			d.decide(prompt.ID, "expired", nil, "", signed(prompt))
		}
	case "agent-ready", "agent-failed":
		d.handleAgentReply(helper, message)
	case "end":
		if d.window != nil {
			d.closeWindow("ended by the person", helper.User)
		}
	}
}

func (d *Daemon) openWindow(prompt request.Prompt, user string) {
	now := d.Now().Unix()
	until := now + d.Config.WindowSeconds
	extended := d.window != nil
	d.window = &Window{
		Until:         until,
		SeenAt:        now,
		Boot:          d.bootID(),
		RequestID:     prompt.ID,
		Kind:          prompt.Kind,
		Asker:         prompt.Asker,
		OperatorName:  prompt.OperatorName,
		OperatorEmail: prompt.OperatorEmail,
		User:          user,
	}
	d.saveWindow()
	d.record("window-open", guardlog.Fields{"id": prompt.ID, "until": until, "user": user, "kind": prompt.Kind, "operator": prompt.OperatorEmail, "extended": extended}, true)
	if err := d.Agent.Open(); err != nil {
		d.Log.Write("agent-open-failed", guardlog.Fields{"error": err.Error()})
	}
	d.decide(prompt.ID, "approved", &until, user, true)
	d.reportState()
	d.broadcastState()
}

func (d *Daemon) closeWindow(reason, user string) {
	window := d.window
	d.window = nil
	os.Remove(d.Layout.WindowPath)
	fields := guardlog.Fields{"reason": reason, "user": user, "id": window.RequestID}
	if _, err := d.Agent.Close(); err != nil {
		fields["error"] = err.Error()
	}
	d.record("window-close", fields, true)
	d.reportState()
	d.broadcastState()
}
