package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/user"
	"strconv"
	"strings"
	"sync"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/brand"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/request"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/texts"
	"github.com/godbus/dbus/v5"
)

const (
	systemBus          = "unix:path=/run/dbus/system_bus_socket"
	authorityName      = "org.freedesktop.PolicyKit1"
	authorityPath      = dbus.ObjectPath("/org/freedesktop/PolicyKit1/Authority")
	authorityInterface = "org.freedesktop.PolicyKit1.Authority"
	agentInterface     = "org.freedesktop.PolicyKit1.AuthenticationAgent"
	helperSocket       = "/run/polkit/agent-helper.socket"
	maxAttempts        = 3
	cancelledError     = "org.freedesktop.PolicyKit1.Error.Cancelled"
	failedError        = "org.freedesktop.PolicyKit1.Error.Failed"
)

var (
	agentPath   = dbus.ObjectPath("/" + strings.ReplaceAll(brand.ID, ".", "/") + "/Agent")
	guardAction = brand.PolkitAction()
)

var helperPrograms = []string{"/usr/lib/polkit-1/polkit-agent-helper-1", "/usr/libexec/polkit-agent-helper-1", "/usr/lib/policykit-1/polkit-agent-helper-1", "/usr/lib64/polkit-1/polkit-agent-helper-1"}

type polkitSubject struct {
	Kind    string
	Details map[string]dbus.Variant
}

type secretAsker func(ctx context.Context, text, prompt string, retry bool) (string, bool)

type noteShower func(ctx context.Context, text string)

type unlockAgent struct {
	conn    *dbus.Conn
	subject polkitSubject
	ask     secretAsker
	note    noteShower
	mark    string
	ctx     context.Context
	stop    context.CancelFunc
	mu      sync.Mutex
	running map[string]context.CancelFunc
}

func setuidHelper() string {
	for _, path := range helperPrograms {
		if info, err := os.Stat(path); err == nil && info.Mode()&os.ModeSetuid != 0 {
			return path
		}
	}
	return ""
}

func helperReachable() bool {
	if info, err := os.Stat(helperSocket); err == nil && info.Mode()&os.ModeSocket != 0 {
		return true
	}
	return setuidHelper() != ""
}

type helperStream struct {
	io.Reader
	io.Writer
	close func()
}

func openHelper(ctx context.Context, account, cookie string) (*helperStream, error) {
	if conn, err := net.Dial("unix", helperSocket); err == nil {
		go func() {
			<-ctx.Done()
			conn.Close()
		}()
		if _, err := fmt.Fprintf(conn, "%s\n%s\n", account, cookie); err != nil {
			conn.Close()
			return nil, err
		}
		return &helperStream{Reader: conn, Writer: conn, close: func() { conn.Close() }}, nil
	}
	path := setuidHelper()
	if path == "" {
		return nil, errors.New("polkit has no socket and no setuid helper here")
	}
	command := exec.CommandContext(ctx, path, account)
	stdin, err := command.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := command.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := command.Start(); err != nil {
		return nil, err
	}
	if _, err := fmt.Fprintf(stdin, "%s\n", cookie); err != nil {
		command.Process.Kill()
		return nil, err
	}
	return &helperStream{Reader: stdout, Writer: stdin, close: func() { stdin.Close(); command.Wait() }}, nil
}

func unescape(text string) string {
	return strings.NewReplacer(`\n`, "\n", `\t`, "\t", `\\`, `\`).Replace(text)
}

func converse(stream io.ReadWriter, answer func(prompt string, echo bool) (string, bool), show func(kind, text string)) (bool, bool) {
	lines := bufio.NewScanner(stream)
	for lines.Scan() {
		kind, text, _ := strings.Cut(lines.Text(), " ")
		switch kind {
		case "PAM_PROMPT_ECHO_OFF", "PAM_PROMPT_ECHO_ON":
			reply, given := answer(unescape(text), kind == "PAM_PROMPT_ECHO_ON")
			if !given {
				return false, true
			}
			if _, err := fmt.Fprintf(stream, "%s\n", reply); err != nil {
				return false, false
			}
		case "PAM_ERROR_MSG", "PAM_TEXT_INFO":
			show(kind, unescape(text))
		case "SUCCESS":
			return true, false
		case "FAILURE":
			return false, false
		}
	}
	return false, false
}

func promptLabel(prompt string) string {
	label := strings.TrimRight(strings.TrimSpace(prompt), ":")
	if strings.EqualFold(label, "password") {
		return texts.PasswordOf
	}
	return label
}

func (a *unlockAgent) attempt(ctx context.Context, account, cookie, message string, retry bool) (bool, bool) {
	stream, err := openHelper(ctx, account, cookie)
	if err != nil {
		return false, true
	}
	defer stream.close()
	note := ""
	closeNote := func() {}
	defer func() { closeNote() }()
	return converse(stream, func(prompt string, echo bool) (string, bool) {
		closeNote()
		text := message
		if note != "" {
			text += "\n\n" + note
		}
		return a.ask(ctx, text, promptLabel(prompt), retry)
	}, func(kind, text string) {
		closeNote()
		note = text
		if kind == "PAM_TEXT_INFO" {
			var noteContext context.Context
			noteContext, closeNote = context.WithCancel(ctx)
			go a.note(noteContext, text)
		}
	})
}

func ownIdentity(identities []polkitSubject, uid int) bool {
	for _, identity := range identities {
		if value, found := identity.Details["uid"]; identity.Kind == "unix-user" && found {
			if own, ok := value.Value().(uint32); ok && int(own) == uid {
				return true
			}
		}
	}
	return false
}

func (a *unlockAgent) follow(cookie string) (context.Context, func()) {
	ctx, cancel := context.WithCancel(a.ctx)
	a.mu.Lock()
	a.running[cookie] = cancel
	a.mu.Unlock()
	return ctx, func() {
		a.mu.Lock()
		delete(a.running, cookie)
		a.mu.Unlock()
		cancel()
	}
}

func (a *unlockAgent) BeginAuthentication(actionID, message, iconName string, details map[string]string, cookie string, identities []polkitSubject) *dbus.Error {
	text, named := strings.CutSuffix(message, a.mark)
	if actionID != guardAction || !named {
		return dbus.NewError(failedError, []any{"this agent only answers the request the guard named"})
	}
	if !ownIdentity(identities, os.Getuid()) {
		return dbus.NewError(failedError, []any{"this agent only unlocks as the person logged in"})
	}
	account, err := user.Current()
	if err != nil {
		return dbus.NewError(failedError, []any{err.Error()})
	}
	ctx, finish := a.follow(cookie)
	defer finish()
	for attempt := 0; attempt < maxAttempts; attempt++ {
		done, stop := a.attempt(ctx, account.Username, cookie, text, attempt > 0)
		if done {
			return nil
		}
		if stop || ctx.Err() != nil {
			return dbus.NewError(cancelledError, []any{"the person cancelled"})
		}
	}
	return dbus.NewError(failedError, []any{"the unlock failed"})
}

func (a *unlockAgent) CancelAuthentication(cookie string) *dbus.Error {
	a.mu.Lock()
	cancel := a.running[cookie]
	a.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	return nil
}

func processSubject(pid uint32, start uint64, uid uint32) polkitSubject {
	return polkitSubject{Kind: "unix-process", Details: map[string]dbus.Variant{
		"pid":        dbus.MakeVariant(pid),
		"start-time": dbus.MakeVariant(start),
		"uid":        dbus.MakeVariant(int32(uid)),
	}}
}

func startAgent(item message, ask secretAsker, note noteShower) (*unlockAgent, error) {
	if uint32(os.Getuid()) != item.UID {
		return nil, errors.New("the request is for uid " + strconv.FormatUint(uint64(item.UID), 10))
	}
	if !helperReachable() {
		return nil, errors.New("polkit has no socket and no setuid helper here")
	}
	conn, err := dbus.Connect(systemBus)
	if err != nil {
		return nil, err
	}
	ctx, stop := context.WithCancel(context.Background())
	agent := &unlockAgent{conn: conn, subject: processSubject(item.PID, item.StartTime, item.UID), ask: ask, note: note, mark: request.AgentMark(item.ID, item.AgentNonce), ctx: ctx, stop: stop, running: map[string]context.CancelFunc{}}
	if err := conn.Export(agent, agentPath, agentInterface); err != nil {
		conn.Close()
		stop()
		return nil, err
	}
	call := conn.Object(authorityName, authorityPath).Call(authorityInterface+".RegisterAuthenticationAgent", 0, agent.subject, "pt_BR.UTF-8", string(agentPath))
	if call.Err != nil {
		conn.Close()
		stop()
		return nil, call.Err
	}
	return agent, nil
}

func (a *unlockAgent) Stop() {
	a.stop()
	a.conn.Object(authorityName, authorityPath).Call(authorityInterface+".UnregisterAuthenticationAgent", 0, a.subject, string(agentPath))
	a.conn.Close()
}
