package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/godbus/dbus/v5"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/request"
)

type fakeStream struct {
	reader  *strings.Reader
	written bytes.Buffer
}

func (f *fakeStream) Read(data []byte) (int, error) {
	return f.reader.Read(data)
}

func (f *fakeStream) Write(data []byte) (int, error) {
	return f.written.Write(data)
}

func operatorPrompt() message {
	return message{Minutes: 30, Prompt: request.Prompt{ID: "a", Kind: "screen", Asker: "operator", OperatorEmail: "ana@example.com", OperatorName: "<b>Ana</b>", Reason: `abre o <VPN> & \n reinicia`}}
}

func TestTheVerifiedEmailComesFirstAndTheNameIsSmallerAndMarked(t *testing.T) {
	lines := blocks(operatorPrompt())
	email, name := -1, -1
	for index, line := range lines {
		if strings.Contains(line.text, "ana@example.com") && strings.Contains(line.text, "conferido") && line.strong {
			email = index
		}
		if strings.Contains(line.text, "nome informado pelo painel") && line.small {
			name = index
		}
	}
	if email < 0 || name != email+1 {
		t.Fatalf("email at %d, name at %d", email, name)
	}
}

func TestASlackRequestNamesTheAccountThatAsked(t *testing.T) {
	for email, want := range map[string]string{"ana@example.com": "Pedido pela conta de Slack ana@example.com", "": "Conta de Slack não informada"} {
		lines := blocks(message{Prompt: request.Prompt{Kind: "ai", Asker: "self", SelfEmail: email, SelfText: "minha internet caiu"}, Minutes: 30})
		found := false
		for _, line := range lines {
			found = found || (line.strong && line.text == want)
			if strings.Contains(line.text, "conferido") {
				t.Fatalf("a Slack account is the panel's word, not verified: %+v", lines)
			}
		}
		if !found {
			t.Fatalf("the window does not say %q: %+v", want, lines)
		}
	}
}

func TestMarkupFromThePanelStaysText(t *testing.T) {
	pango := pangoMarkup(blocks(operatorPrompt()))
	rich := richText(blocks(operatorPrompt()))
	for _, text := range []string{pango, rich} {
		if strings.Contains(text, "<VPN>") || strings.Contains(text, "<b>Ana</b>") {
			t.Fatalf("markup survived: %s", text)
		}
	}
	if !strings.Contains(pango, `\\n reinicia`) {
		t.Fatalf("zenity would turn the backslash into a line break: %s", pango)
	}
}

func TestWaylandIsSaidPlainlyOnlyForTheScreen(t *testing.T) {
	prompt := operatorPrompt()
	prompt.Display = "wayland"
	if !strings.Contains(pangoMarkup(blocks(prompt)), "Wayland") {
		t.Fatal("the person is not told")
	}
	prompt.Kind = "device"
	if strings.Contains(pangoMarkup(blocks(prompt)), "Wayland") {
		t.Fatal("a device request does not need the warning")
	}
	prompt.Kind, prompt.Display = "screen", "x11"
	if strings.Contains(pangoMarkup(blocks(prompt)), "Wayland") {
		t.Fatal("x11 does not need the warning")
	}
}

func TestTheDesktopPicksItsOwnDialog(t *testing.T) {
	both := func(string) bool { return true }
	if chooseTool("ubuntu:GNOME", both) != "zenity" || chooseTool("KDE", both) != "kdialog" {
		t.Fatal("wrong dialog for the desktop")
	}
	onlyZenity := func(name string) bool { return name == "zenity" }
	if chooseTool("KDE", onlyZenity) != "zenity" {
		t.Fatal("a missing dialog must fall to the other")
	}
	if chooseTool("GNOME", func(string) bool { return false }) != "" {
		t.Fatal("no dialog at all must say so")
	}
}

func TestASessionWithNoDesktopFallsToItsTerminal(t *testing.T) {
	only := func(names ...string) func(string) bool {
		return func(name string) bool {
			for _, candidate := range names {
				if candidate == name {
					return true
				}
			}
			return false
		}
	}
	if got := chooseTool("i3", only("i3-sensible-terminal")); got != "" {
		t.Fatalf("tool %q", got)
	}
	if got := chooseTerminal("", only("i3-sensible-terminal", "xterm")); strings.Join(got, " ") != "i3-sensible-terminal -e" {
		t.Fatalf("terminal %v", got)
	}
	if got := chooseTerminal("/usr/bin/foot", only("foot", "xterm")); strings.Join(got, " ") != "foot" {
		t.Fatalf("the person's own terminal comes first: %v", got)
	}
	if got := chooseTerminal("my-term", only("my-term")); strings.Join(got, " ") != "my-term -e" {
		t.Fatalf("an unknown terminal takes -e: %v", got)
	}
	if got := chooseTerminal("", only()); got != nil {
		t.Fatalf("terminal %v", got)
	}
}

func TestTheSessionIsFoundInAProcessOfThePerson(t *testing.T) {
	proc := t.TempDir()
	write := func(pid, content string) {
		os.MkdirAll(filepath.Join(proc, pid), 0o755)
		os.WriteFile(filepath.Join(proc, pid, "environ"), []byte(content), 0o644)
	}
	write("10", "HOME=/home/marina\x00")
	write("20", "DISPLAY=:1\x00XAUTHORITY=/home/marina/.Xauthority\x00XDG_CURRENT_DESKTOP=i3\x00")
	found := graphicalEnviron(proc, []string{"10", "20"})
	if found["DISPLAY"] != ":1" || found["XDG_CURRENT_DESKTOP"] != "i3" {
		t.Fatalf("found %v", found)
	}
	merged := mergedEnv([]string{"HOME=/home/marina"}, found)
	if !strings.Contains(strings.Join(merged, " "), "XAUTHORITY=/home/marina/.Xauthority") {
		t.Fatalf("merged %v", merged)
	}
	if graphicalEnviron(proc, []string{"10"}) != nil {
		t.Fatal("a process with no display is not the session")
	}
}

func TestTheConversationAnswersThePromptAndReadsTheResult(t *testing.T) {
	script := "PAM_TEXT_INFO Passe o dedo\nPAM_PROMPT_ECHO_OFF Password: \nSUCCESS\n"
	stream := &fakeStream{reader: strings.NewReader(script)}
	var shown, asked string
	done, cancelled := converse(stream, func(prompt string, echo bool) (string, bool) {
		asked = prompt
		return "segredo", true
	}, func(kind, text string) { shown = text })
	if !done || cancelled || shown != "Passe o dedo" || asked != "Password: " || stream.written.String() != "segredo\n" {
		t.Fatalf("done %v cancelled %v shown %q asked %q written %q", done, cancelled, shown, asked, stream.written.String())
	}
}

func TestAFailureOrACancelEndsTheConversation(t *testing.T) {
	done, cancelled := converse(&fakeStream{reader: strings.NewReader("FAILURE\n")}, nil, func(string, string) {})
	if done || cancelled {
		t.Fatalf("done %v cancelled %v", done, cancelled)
	}
	done, cancelled = converse(&fakeStream{reader: strings.NewReader("PAM_PROMPT_ECHO_OFF Password:\n")}, func(string, bool) (string, bool) { return "", false }, func(string, string) {})
	if done || !cancelled {
		t.Fatalf("done %v cancelled %v", done, cancelled)
	}
}

func TestTheAgentOnlyUnlocksAsThePersonLoggedIn(t *testing.T) {
	person := polkitSubject{Kind: "unix-user", Details: map[string]dbus.Variant{"uid": dbus.MakeVariant(uint32(1001))}}
	other := polkitSubject{Kind: "unix-user", Details: map[string]dbus.Variant{"uid": dbus.MakeVariant(uint32(0))}}
	group := polkitSubject{Kind: "unix-group", Details: map[string]dbus.Variant{"gid": dbus.MakeVariant(uint32(1001))}}
	if !ownIdentity([]polkitSubject{other, person}, 1001) {
		t.Fatal("the person's own identity is enough")
	}
	if ownIdentity([]polkitSubject{other, group}, 1001) {
		t.Fatal("an identity of someone else is not")
	}
}

func TestTheAgentOnlyAnswersTheRequestTheDaemonNamed(t *testing.T) {
	agent := &unlockAgent{mark: request.AgentMark("req-1", "nonce")}
	person := []polkitSubject{{Kind: "unix-user", Details: map[string]dbus.Variant{"uid": dbus.MakeVariant(uint32(os.Getuid()))}}}
	calls := map[string][2]string{
		"no mark":      {guardAction, "Confirme"},
		"other id":     {guardAction, "Confirme" + request.AgentMark("req-2", "nonce")},
		"other nonce":  {guardAction, "Confirme" + request.AgentMark("req-1", "other")},
		"mark inside":  {guardAction, "Confirme" + request.AgentMark("req-1", "nonce") + " e mais"},
		"other action": {"org.freedesktop.policykit.exec", "Confirme" + request.AgentMark("req-1", "nonce")},
	}
	for name, call := range calls {
		if err := agent.BeginAuthentication(call[0], call[1], "", nil, "cookie", person); err == nil || err.Name != failedError {
			t.Fatalf("%s answered: %v", name, err)
		}
	}
}

func TestLongTextBreaksBetweenWords(t *testing.T) {
	got := wrapped("Confirme para permitir que suporte@example.com possa entrar\n\nfim", 20)
	want := "Confirme para\npermitir que\nsuporte@example.com\npossa entrar\n\nfim"
	if got != want {
		t.Fatalf("got %q", got)
	}
}

func TestThePasswordPromptIsInPortuguese(t *testing.T) {
	if got := promptLabel("Password: "); got != "Senha" {
		t.Fatalf("label %q", got)
	}
	if got := promptLabel("Senha: "); got != "Senha" {
		t.Fatalf("label %q", got)
	}
}

func TestAWrongPasswordIsSaidBeforeTheText(t *testing.T) {
	if got := secretText("Confirme", true); !strings.HasPrefix(got, "A senha não confere") || !strings.HasSuffix(got, "Confirme") {
		t.Fatalf("text %q", got)
	}
	if got := secretText("Confirme", false); got != "Confirme" {
		t.Fatalf("text %q", got)
	}
}

func TestADialogThatCannotOpenIsNeverAnApproval(t *testing.T) {
	failure := exec.Command("sh", "-c", "exit 255").Run()
	decision, spoke := decisionOf(context.Background(), failure)
	if decision != unavailable || !spoke {
		t.Fatalf("decision %q spoke %v", decision, spoke)
	}
	if decision, _ := ask(context.Background(), surface{}, operatorPrompt()); decision != unavailable {
		t.Fatalf("a session with nothing to show decided %q", decision)
	}
	refused := exec.Command("sh", "-c", "exit 1").Run()
	if decision, _ := decisionOf(context.Background(), refused); decision != "refused" {
		t.Fatalf("decision %q", decision)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, spoke := decisionOf(ctx, errors.New("killed")); spoke {
		t.Fatal("a dismissed dialog must not answer")
	}
}
