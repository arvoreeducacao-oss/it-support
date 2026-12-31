package request

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/grantsigner"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/signedgrant"
)

const node = "node//mac-one"

var now = time.Unix(1793361600, 0)

func setup(t *testing.T) (*signedgrant.Verifier, *grantsigner.Signer) {
	t.Helper()
	root, _ := grantsigner.New("rosa@example.com")
	verifier, err := signedgrant.NewVerifier(grantsigner.Origin, grantsigner.RPID, []json.RawMessage{root.PublicEntry()})
	if err != nil {
		t.Fatal(err)
	}
	verifier.Now = func() time.Time { return now }
	return verifier, root
}

func build(fields map[string]any) json.RawMessage {
	request := map[string]any{"id": "0b6f6c1e-7d1a-4c55-9a43-2f0c7c2b9f10", "node": node, "kind": "device", "reason": "lento", "createdAt": now.Unix(), "expiresAt": now.Unix() + 300}
	for name, value := range fields {
		request[name] = value
	}
	data, _ := json.Marshal(request)
	return data
}

func reason(t *testing.T, verifier *signedgrant.Verifier, raw json.RawMessage) string {
	t.Helper()
	if _, err := Check(raw, verifier, node, now); err != nil {
		return signedgrant.ReasonOf(err)
	}
	return "ok"
}

func TestTheKindDecidesWhichScopeTheGrantNeeds(t *testing.T) {
	verifier, root := setup(t)
	device, _ := root.Sign(grantsigner.Grant{Node: node, Scope: "device", Detail: "ai: lento", Exp: now.Unix() + 600}, grantsigner.Tamper{})
	screen, _ := root.Sign(grantsigner.Grant{Node: node, Scope: "screen", Detail: "screen", Exp: now.Unix() + 120}, grantsigner.Tamper{})
	for kind, grant := range map[string]json.RawMessage{"device": device, "ai": device, "screen": screen} {
		raw := build(map[string]any{"kind": kind, "asker": map[string]any{"type": "operator", "name": "Rosa", "grant": grant}})
		prompt, err := Check(raw, verifier, node, now)
		if err != nil || prompt.OperatorEmail != "rosa@example.com" || prompt.Kind != kind {
			t.Fatalf("%s: %+v %v", kind, prompt, err)
		}
	}
	raw := build(map[string]any{"kind": "screen", "asker": map[string]any{"type": "operator", "grant": device}})
	if got := reason(t, verifier, raw); got != "the grant scope does not cover this action" {
		t.Fatal(got)
	}
}

func TestTheRequestEnvelopeIsChecked(t *testing.T) {
	verifier, _ := setup(t)
	self := map[string]any{"type": "self", "channel": "slack", "text": "ajuda"}
	cases := map[string]json.RawMessage{
		"the request has no valid id":                build(map[string]any{"id": "../x", "asker": self}),
		"the request is for another device":          build(map[string]any{"node": "node//other", "asker": self}),
		"the request kind is unknown":                build(map[string]any{"kind": "shell", "asker": self}),
		"the request has expired":                    build(map[string]any{"expiresAt": now.Unix(), "asker": self}),
		"the request lives longer than five minutes": build(map[string]any{"createdAt": now.Unix(), "expiresAt": now.Unix() + 301, "asker": self}),
		"the request reason is missing or too long":  build(map[string]any{"reason": strings.Repeat("x", 201), "asker": self}),
		"the request asker is unknown":               build(map[string]any{"asker": map[string]any{"type": "admin"}}),
		"the request text is missing or too long":    build(map[string]any{"asker": map[string]any{"type": "self", "channel": "slack", "text": strings.Repeat("x", 301)}}),
		"the request email is not a lowercase email": build(map[string]any{"asker": map[string]any{"type": "self", "channel": "slack", "text": "oi", "email": "Ana@x.com"}}),
		"the request is not valid JSON":              json.RawMessage(`[1]`),
	}
	for want, raw := range cases {
		if got := reason(t, verifier, raw); got != want {
			t.Errorf("got %q, want %q", got, want)
		}
	}
	if got := reason(t, verifier, build(map[string]any{"asker": self})); got != "ok" {
		t.Fatal(got)
	}
}

func TestASelfEmailThatCannotBeShownPlainlyIsRefused(t *testing.T) {
	verifier, _ := setup(t)
	raw := build(map[string]any{"asker": map[string]any{"type": "self", "channel": "slack", "text": "ajuda", "email": "ana\u202e@example.com"}})
	if got := reason(t, verifier, raw); got != "the request email is not a lowercase email" {
		t.Fatal(got)
	}
}

func TestShownTextLosesHiddenCharacters(t *testing.T) {
	if got := Clean("Teodoro‮​ Vasconcelos\r\n\tTI"); got != "Teodoro Vasconcelos TI" {
		t.Fatalf("got %q", got)
	}
	verifier, root := setup(t)
	grant, _ := root.Sign(grantsigner.Grant{Node: node, Scope: "device", Detail: "x", Exp: now.Unix() + 60}, grantsigner.Tamper{})
	prompt, err := Check(build(map[string]any{"asker": map[string]any{"type": "operator", "name": strings.Repeat("a", 100), "grant": grant}}), verifier, node, now)
	if err != nil || len([]rune(prompt.OperatorName)) != 80 {
		t.Fatalf("%q %v", prompt.OperatorName, err)
	}
}

func TestAgentMarkNamesTheRequest(t *testing.T) {
	if mark := AgentMark("req-1", "nonce"); mark != "\n\nit-support-guard:req-1:nonce" {
		t.Fatalf("mark %q", mark)
	}
	if AgentMark("req-1", "nonce") == AgentMark("req-1", "other") || AgentMark("req-1", "nonce") == AgentMark("req-2", "nonce") {
		t.Fatal("two requests share a mark")
	}
}
