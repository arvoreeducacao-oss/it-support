//go:build linux

package daemon

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"maps"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/godbus/dbus/v5"
	"golang.org/x/sys/unix"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/brand"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/request"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/texts"
)

const (
	systemBus          = "unix:path=/run/dbus/system_bus_socket"
	polkitName         = "org.freedesktop.PolicyKit1"
	polkitPath         = "/org/freedesktop/PolicyKit1/Authority"
	polkitInterface    = "org.freedesktop.PolicyKit1.Authority"
	logindName         = "org.freedesktop.login1"
	logindPath         = "/org/freedesktop/login1"
	interactiveCheck   = 1
	busCallTimeout     = 5 * time.Second
	cancelCheckTimeout = 3 * time.Second
	cgroupRoot         = "/sys/fs/cgroup"
)

type Console struct {
	Session string
	UID     uint32
	Type    string
	Scope   string
	Locked  bool
}

type polkitSubject struct {
	Kind    string
	Details map[string]dbus.Variant
}

func readConsole(ctx context.Context, conn *dbus.Conn) (Console, bool) {
	var seatPath dbus.ObjectPath
	if conn.Object(logindName, logindPath).CallWithContext(ctx, logindName+".Manager.GetSeat", 0, "seat0").Store(&seatPath) != nil {
		return Console{}, false
	}
	var active struct {
		ID   string
		Path dbus.ObjectPath
	}
	variant, err := conn.Object(logindName, seatPath).GetProperty(logindName + ".Seat.ActiveSession")
	if err != nil || variant.Store(&active) != nil || active.ID == "" {
		return Console{}, false
	}
	var properties map[string]dbus.Variant
	if conn.Object(logindName, active.Path).CallWithContext(ctx, "org.freedesktop.DBus.Properties.GetAll", 0, logindName+".Session").Store(&properties) != nil {
		return Console{}, false
	}
	var owner struct {
		UID  uint32
		Path dbus.ObjectPath
	}
	if variant, found := properties["User"]; !found || variant.Store(&owner) != nil {
		return Console{}, false
	}
	class, _ := properties["Class"].Value().(string)
	remote, _ := properties["Remote"].Value().(bool)
	isActive, _ := properties["Active"].Value().(bool)
	if !strings.HasPrefix(class, "user") || remote || !isActive || owner.UID == 0 {
		return Console{}, false
	}
	console := Console{Session: active.ID, UID: owner.UID}
	console.Type, _ = properties["Type"].Value().(string)
	console.Scope, _ = properties["Scope"].Value().(string)
	console.Locked, _ = properties["LockedHint"].Value().(bool)
	return console, true
}

func connectSystemBus() (*dbus.Conn, error) {
	return dbus.Connect(systemBus)
}

func currentConsole() (Console, bool) {
	conn, err := connectSystemBus()
	if err != nil {
		return Console{}, false
	}
	defer conn.Close()
	ctx, cancel := context.WithTimeout(context.Background(), busCallTimeout)
	defer cancel()
	return readConsole(ctx, conn)
}

func LinuxConsoleUID() (uint32, bool) {
	console, ok := currentConsole()
	if !ok || console.Locked {
		return 0, false
	}
	return console.UID, true
}

func LinuxDisplay() string {
	console, _ := currentConsole()
	return console.Type
}

func LinuxSessionUIDs() []uint32 {
	conn, err := connectSystemBus()
	if err != nil {
		return nil
	}
	defer conn.Close()
	ctx, cancel := context.WithTimeout(context.Background(), busCallTimeout)
	defer cancel()
	var sessions []struct {
		ID   string
		UID  uint32
		Name string
		Seat string
		Path dbus.ObjectPath
	}
	if conn.Object(logindName, logindPath).CallWithContext(ctx, logindName+".Manager.ListSessions", 0).Store(&sessions) != nil {
		return nil
	}
	seen := map[uint32]bool{}
	var uids []uint32
	for _, session := range sessions {
		if session.Seat != "" && session.UID != 0 && !seen[session.UID] {
			seen[session.UID] = true
			uids = append(uids, session.UID)
		}
	}
	return uids
}

func subjectOf(process AgentSubject) polkitSubject {
	return polkitSubject{Kind: "unix-process", Details: map[string]dbus.Variant{
		"pid":        dbus.MakeVariant(process.PID),
		"start-time": dbus.MakeVariant(process.StartTime),
		"uid":        dbus.MakeVariant(int32(process.UID)),
	}}
}

func sessionProcess(console Console) (AgentSubject, error) {
	if console.Scope == "" {
		return AgentSubject{}, errors.New("logind gave no scope for the console session")
	}
	scope := filepath.Join(cgroupRoot, "user.slice", fmt.Sprintf("user-%d.slice", console.UID), console.Scope, "cgroup.procs")
	data, err := os.ReadFile(scope)
	if err != nil {
		return AgentSubject{}, err
	}
	for _, field := range strings.Fields(string(data)) {
		pid, err := strconv.ParseUint(field, 10, 32)
		if err != nil {
			continue
		}
		info, err := os.Stat("/proc/" + field)
		if err != nil {
			continue
		}
		owner, ok := info.Sys().(*syscall.Stat_t)
		if !ok || owner.Uid != console.UID {
			continue
		}
		stat, err := os.ReadFile("/proc/" + field + "/stat")
		if err != nil {
			continue
		}
		start, err := parseStartTime(stat)
		if err != nil {
			continue
		}
		return AgentSubject{PID: uint32(pid), StartTime: start, UID: console.UID}, nil
	}
	return AgentSubject{}, errors.New("the console session has no process of the person")
}

func askPolkit(ctx context.Context, conn *dbus.Conn, subject polkitSubject, details map[string]string, flags uint32, cancellation string) (PolkitAnswer, error) {
	var answer PolkitAnswer
	err := conn.Object(polkitName, polkitPath).CallWithContext(ctx, polkitInterface+".CheckAuthorization", 0, subject, brand.PolkitAction(), details, flags, cancellation).Store(&answer)
	return answer, err
}

func unlockDetails(check ApprovalCheck) map[string]string {
	return map[string]string{
		"guard.summary":  texts.UnlockMessage(check.Prompt, check.Minutes),
		"guard.id":       check.Prompt.ID,
		"guard.kind":     check.Prompt.Kind,
		"guard.nonce":    check.Prompt.Nonce,
		"guard.grant":    check.Prompt.GrantHash,
		"guard.deadline": strconv.FormatInt(check.Deadline, 10),
	}
}

func agentDetails(details map[string]string, prompt request.Prompt) map[string]string {
	marked := maps.Clone(details)
	marked["guard.summary"] += request.AgentMark(prompt.ID, prompt.Nonce)
	return marked
}

func cancellationID() string {
	random := make([]byte, 16)
	rand.Read(random)
	return brand.Slug() + "-" + hex.EncodeToString(random)
}

func PolkitApprover(ctx context.Context, check ApprovalCheck) ApprovalResult {
	conn, err := connectSystemBus()
	if err != nil {
		return ApprovalResult{Verdict: ApprovalUnavailable, Reason: "the system bus is unreachable: " + err.Error()}
	}
	defer conn.Close()
	short, cancel := context.WithTimeout(ctx, busCallTimeout)
	defer cancel()
	console, ok := readConsole(short, conn)
	if !ok || console.UID != check.Person.Session || console.Locked {
		return ApprovalResult{Verdict: ApprovalUnavailable, Reason: "the person is no longer at the unlocked console"}
	}
	if shadow, err := os.ReadFile("/etc/shadow"); err == nil && hasEmptyPassword(shadow, check.Person.User) {
		return ApprovalResult{Verdict: ApprovalDenied, Reason: "the account has an empty password, so the unlock proves nothing"}
	}
	process, err := sessionProcess(console)
	if err != nil {
		return ApprovalResult{Verdict: ApprovalUnavailable, Reason: err.Error()}
	}
	subject := subjectOf(process)
	details := unlockDetails(check)
	preflight, err := askPolkit(short, conn, subject, details, 0, "")
	if err != nil {
		return ApprovalResult{Verdict: ApprovalUnavailable, Reason: "polkit did not answer: " + err.Error()}
	}
	if problem := PreflightProblem(preflight); problem != "" {
		return ApprovalResult{Verdict: ApprovalDenied, Reason: problem}
	}
	result, answer := unlock(ctx, conn, subject, details)
	if !NoAgentAnswered(answer) || check.StartAgent == nil {
		return result
	}
	if err := check.StartAgent(ctx, process); err != nil {
		return ApprovalResult{Verdict: ApprovalUnavailable, Reason: "this session has no polkit agent and the helper could not start one: " + err.Error()}
	}
	defer check.StopAgent()
	result, _ = unlock(ctx, conn, subject, agentDetails(details, check.Prompt))
	return result
}

func unlock(ctx context.Context, conn *dbus.Conn, subject polkitSubject, details map[string]string) (ApprovalResult, PolkitAnswer) {
	cancellation := cancellationID()
	answer, err := askPolkit(ctx, conn, subject, details, interactiveCheck, cancellation)
	if ctx.Err() != nil {
		stop, stopped := context.WithTimeout(context.Background(), cancelCheckTimeout)
		defer stopped()
		conn.Object(polkitName, polkitPath).CallWithContext(stop, polkitInterface+".CancelCheckAuthorization", 0, cancellation)
		return ApprovalResult{Verdict: ApprovalDismissed}, PolkitAnswer{}
	}
	if err != nil {
		return ApprovalResult{Verdict: ApprovalUnavailable, Reason: "polkit did not answer: " + err.Error()}, PolkitAnswer{}
	}
	return VerdictOf(answer), answer
}

func LinuxPeerVerifier(helperExecutable string) PeerVerifier {
	return func(conn net.Conn) (Peer, error) {
		socket, ok := conn.(*net.UnixConn)
		if !ok {
			return Peer{}, errors.New("not a local socket")
		}
		raw, err := socket.SyscallConn()
		if err != nil {
			return Peer{}, err
		}
		var credentials *unix.Ucred
		var readErr error
		if err := raw.Control(func(fd uintptr) {
			credentials, readErr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
		}); err != nil || readErr != nil {
			return Peer{}, errors.New("could not read who connected")
		}
		peer := Peer{Session: credentials.Uid, Account: strconv.FormatUint(uint64(credentials.Uid), 10), PID: int(credentials.Pid), User: usernameOf(credentials.Uid)}
		if credentials.Uid == 0 {
			return peer, fmt.Errorf("process %d runs as root, not as a person", peer.PID)
		}
		executable, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", credentials.Pid))
		if err != nil {
			return peer, fmt.Errorf("process %d has no readable executable: %w", peer.PID, err)
		}
		if executable != helperExecutable {
			return peer, fmt.Errorf("process %d runs %s, not the guard helper", peer.PID, executable)
		}
		return peer, nil
	}
}
