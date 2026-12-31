package texts

import (
	"strings"
	"testing"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/request"
)

func TestTheUnlockMessageNamesOnlyTheVerifiedEmailAndFixedWords(t *testing.T) {
	prompt := request.Prompt{Asker: "operator", Kind: "screen", OperatorEmail: "ana@example.com", OperatorName: "<b>Fake</b>", Reason: "$(polkit.message)"}
	message := UnlockMessage(prompt, 30)
	want := "Confirme para permitir que ana@example.com, do suporte de TI, possa ver a sua tela por 30 minutos."
	if message != want {
		t.Fatalf("message %q", message)
	}
}

func TestAnEmailCannotCarryMarkupOrVariablesIntoTheSystemDialog(t *testing.T) {
	prompt := request.Prompt{Asker: "operator", Kind: "device", OperatorEmail: "a<b>$(x)&'\"@example.com"}
	message := UnlockMessage(prompt, 30)
	for _, forbidden := range []string{"<", ">", "$", "(x)", "&", "'", "\""} {
		if strings.Contains(message, forbidden) {
			t.Fatalf("%q survived in %q", forbidden, message)
		}
	}
}

func TestNoTextPromisesLessThanTheWholeAccess(t *testing.T) {
	shown := []string{
		Title("device", "operator"),
		Activity("device"),
		MenuDetail("ana@example.com", "device", "operator", "15:00"),
		UnlockMessage(request.Prompt{Asker: "operator", Kind: "device", OperatorEmail: "ana@example.com"}, 30),
	}
	for _, text := range shown {
		if strings.Contains(text, "verificação") {
			t.Fatalf("%q promises only a check", text)
		}
	}
	if footer := Footer(30); !strings.Contains(footer, "acesso completo a este computador: tela, terminal e arquivos") {
		t.Fatalf("the footer does not say what the access covers: %q", footer)
	}
}

func TestASelfRequestSaysItCameFromTheSlackMessage(t *testing.T) {
	message := UnlockMessage(request.Prompt{Asker: "self", Kind: "ai", SelfText: "minha internet caiu"}, 30)
	if !strings.Contains(message, "como você pediu no Slack") || strings.Contains(message, "internet") {
		t.Fatalf("message %q", message)
	}
}

func TestASelfRequestNamesTheSlackAccountThatAsked(t *testing.T) {
	if got := SelfAccount("ana@example.com"); got != "Pedido pela conta de Slack ana@example.com" {
		t.Fatal(got)
	}
	if got := SelfAccount(""); got != "Conta de Slack não informada" {
		t.Fatal(got)
	}
}

func TestTheUnlockMessageOfASlackRequestNamesTheAccount(t *testing.T) {
	cases := map[string]string{
		"ana@example.com": "Pedido pela conta de Slack ana@example.com.",
		"":                  "Conta de Slack não informada.",
		"a<b>$(x)@example":   "Pedido pela conta de Slack abx@example.",
	}
	for email, want := range cases {
		message := UnlockMessage(request.Prompt{Asker: "self", Kind: "ai", SelfEmail: email}, 30)
		if !strings.HasSuffix(message, want) || strings.Contains(message, "conferido") {
			t.Fatalf("%q: %q", email, message)
		}
	}
}

func TestWaylandOnlyBlocksTheScreen(t *testing.T) {
	if !WaylandBlocksScreen("screen", "wayland") || WaylandBlocksScreen("device", "wayland") || WaylandBlocksScreen("screen", "x11") {
		t.Fatal("wrong rule")
	}
}
