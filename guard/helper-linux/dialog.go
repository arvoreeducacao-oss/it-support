package main

import (
	"context"
	"errors"
	"html"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/texts"
)

const (
	dialogWidth   = "480"
	dialogIcon    = "dialog-password"
	zenityTimeout = 5
	x11Sessions   = "/usr/share/xsessions/*.desktop"
)

type block struct {
	text   string
	strong bool
	small  bool
}

func blocks(prompt message) []block {
	lines := []block{{text: texts.Title(prompt.Kind, prompt.Asker), strong: true}, {text: texts.Subtitle}}
	if texts.WaylandBlocksScreen(prompt.Kind, prompt.Display) {
		lines = append(lines, block{text: texts.WaylandTitle, strong: true}, block{text: waylandAdvice(), small: true})
	}
	if prompt.Asker == "self" {
		lines = append(lines, block{text: texts.SelfAccount(prompt.SelfEmail), strong: true}, block{text: texts.SelfRequest(prompt.SelfText)}, block{text: texts.SelfExplain})
	} else {
		lines = append(lines, block{text: prompt.OperatorEmail + "  " + texts.Verified, strong: true})
		if prompt.OperatorName != "" {
			lines = append(lines, block{text: texts.PanelName(prompt.OperatorName), small: true})
		}
		if prompt.Reason != "" {
			lines = append(lines, block{text: texts.Reason(prompt.Reason)})
		}
	}
	return append(lines, block{text: texts.Footer(prompt.Minutes), small: true})
}

func waylandAdvice() string {
	if sessions, _ := filepath.Glob(x11Sessions); len(sessions) > 0 {
		return texts.WaylandBody
	}
	return texts.WaylandOnly
}

func pangoMarkup(lines []block) string {
	var out []string
	for _, line := range lines {
		text := strings.ReplaceAll(html.EscapeString(line.text), `\`, `\\`)
		switch {
		case line.strong:
			text = "<b>" + text + "</b>"
		case line.small:
			text = "<small>" + text + "</small>"
		}
		out = append(out, text)
	}
	return strings.Join(out, "\n\n")
}

func richText(lines []block) string {
	var out strings.Builder
	out.WriteString("<qt>")
	for _, line := range lines {
		text := html.EscapeString(line.text)
		switch {
		case line.strong:
			text = "<b>" + text + "</b>"
		case line.small:
			text = "<small>" + text + "</small>"
		}
		out.WriteString("<p>" + text + "</p>")
	}
	out.WriteString("</qt>")
	return out.String()
}

func dialogCommand(tool string, prompt message) []string {
	lines := blocks(prompt)
	switch tool {
	case "zenity":
		return []string{"zenity", "--question", "--title=" + texts.AppName, "--width=" + dialogWidth, "--icon=" + dialogIcon, "--ok-label=" + texts.Allow, "--cancel-label=" + texts.Refuse, "--text=" + pangoMarkup(lines)}
	case "kdialog":
		return []string{"kdialog", "--title", texts.AppName, "--icon", dialogIcon, "--yes-label", texts.Allow, "--no-label", texts.Refuse, "--yesno", richText(lines)}
	}
	return nil
}

const (
	unavailable = "unavailable"
	lineWidth   = 68
)

func decisionOf(ctx context.Context, err error) (string, bool) {
	if ctx.Err() == context.DeadlineExceeded {
		return "timeout", true
	}
	if ctx.Err() != nil {
		return "", false
	}
	var exit *exec.ExitError
	if err == nil {
		return "approved", true
	}
	if errors.As(err, &exit) && exit.ExitCode() == 1 {
		return "refused", true
	}
	if errors.As(err, &exit) && exit.ExitCode() == zenityTimeout {
		return "timeout", true
	}
	return unavailable, true
}

func plainLines(lines []block) []string {
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		out = append(out, line.text)
	}
	return out
}

func ask(ctx context.Context, s surface, prompt message) (string, bool) {
	if command := dialogCommand(s.tool, prompt); command != nil {
		return decisionOf(ctx, s.command(ctx, command).Run())
	}
	if s.terminal == nil {
		return unavailable, true
	}
	reply, err := inTerminal(ctx, s, terminalRequest{Kind: kindAsk, Lines: plainLines(blocks(prompt))})
	switch {
	case ctx.Err() == context.DeadlineExceeded:
		return "timeout", true
	case ctx.Err() != nil:
		return "", false
	case err != nil:
		return unavailable, true
	case reply.Answer == "approved":
		return "approved", true
	}
	return "refused", true
}

func wrapped(text string, width int) string {
	var lines []string
	for _, paragraph := range strings.Split(text, "\n") {
		line := ""
		for _, word := range strings.Fields(paragraph) {
			if line != "" && len([]rune(line))+1+len([]rune(word)) > width {
				lines = append(lines, line)
				line = ""
			}
			line = strings.TrimSpace(line + " " + word)
		}
		lines = append(lines, line)
	}
	return strings.Join(lines, "\n")
}

func secretText(text string, retry bool) string {
	if retry {
		text = texts.WrongSecret + "\n\n" + text
	}
	return wrapped(text, lineWidth)
}

func askSecret(ctx context.Context, s surface, text, prompt string, retry bool) (string, bool) {
	text = secretText(text, retry)
	var args []string
	switch s.tool {
	case "zenity":
		args = []string{"zenity", "--entry", "--hide-text", "--title=" + texts.AppName, "--width=" + dialogWidth, "--ok-label=" + texts.Confirm, "--cancel-label=" + texts.Cancel, "--text=" + strings.ReplaceAll(html.EscapeString(text), `\`, `\\`)}
	case "kdialog":
		args = []string{"kdialog", "--title", texts.AppName, "--password", text}
	}
	if args != nil {
		output, err := s.command(ctx, args).Output()
		if err != nil {
			return "", false
		}
		return strings.TrimRight(string(output), "\r\n"), true
	}
	if s.terminal == nil {
		return "", false
	}
	reply, err := inTerminal(ctx, s, terminalRequest{Kind: kindSecret, Lines: strings.Split(text, "\n\n"), Prompt: prompt})
	if err != nil || reply.Answer != "given" {
		return "", false
	}
	return reply.Secret, true
}

func inform(ctx context.Context, s surface, text string) {
	switch {
	case s.tool == "zenity":
		s.command(ctx, []string{"zenity", "--info", "--title=" + texts.AppName, "--width=" + dialogWidth, "--ok-label=" + texts.Confirm, "--text=" + html.EscapeString(text)}).Run()
	case s.tool == "kdialog":
		s.command(ctx, []string{"kdialog", "--title", texts.AppName, "--msgbox", text}).Run()
	default:
		if s.terminal != nil {
			if _, err := inTerminal(ctx, s, terminalRequest{Kind: kindInform, Lines: []string{text}}); err == nil {
				return
			}
		}
		s.command(ctx, []string{"notify-send", "--urgency=critical", texts.AppName, text}).Run()
	}
}
