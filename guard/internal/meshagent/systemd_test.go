//go:build !windows

package meshagent

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

const (
	realExecStart = "ExecStart={ path=/usr/local/mesh_services/Example/meshagent/HelpAgent ; argv[]=/usr/local/mesh_services/Example/meshagent/HelpAgent --no-embedded=1 ; ignore_errors=no ; pid=32741 }"
)

type fakeSystem struct {
	calls  []string
	state  map[string]map[string]string
	killed []int
	proc   string
}

func newFakeSystem(t *testing.T) *fakeSystem {
	return &fakeSystem{state: map[string]map[string]string{}, proc: t.TempDir()}
}

func (f *fakeSystem) run(name string, args ...string) (string, error) {
	call := strings.Join(args, " ")
	if args[0] != "show" {
		f.calls = append(f.calls, call)
		return "", nil
	}
	properties, known := f.state[args[1]]
	if !known {
		return "LoadState=not-found\nActiveState=inactive\nUnitFileState=\nExecStart=", nil
	}
	var lines []string
	for key, value := range properties {
		lines = append(lines, key+"="+value)
	}
	return strings.Join(lines, "\n"), nil
}

func (f *fakeSystem) unit(name, active, enabled, executable string) {
	f.state[name] = map[string]string{
		"LoadState":     "loaded",
		"ActiveState":   active,
		"UnitFileState": enabled,
		"ExecStart":     fmt.Sprintf("{ path=%s ; argv[]=%s ; ignore_errors=no }", executable, executable),
	}
}

func (f *fakeSystem) process(t *testing.T, pid int, executable, comm, cgroup string) {
	dir := filepath.Join(f.proc, fmt.Sprint(pid))
	os.MkdirAll(dir, 0o755)
	if err := os.Symlink(executable, filepath.Join(dir, "exe")); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(dir, "comm"), []byte(comm+"\n"), 0o644)
	os.WriteFile(filepath.Join(dir, "cgroup"), []byte(cgroup+"\n"), 0o644)
}

func (f *fakeSystem) agent(t *testing.T) *Systemd {
	return &Systemd{
		Unit:     linuxUnit,
		Fallback: linuxFallback,
		Proc:     f.proc,
		Saved:    filepath.Join(t.TempDir(), "agent-binary.json"),
		Guard:    "it-support-guard.service",
		Run:      f.run,
		Kill: func(pid int) error {
			f.killed = append(f.killed, pid)
			return nil
		},
		verdicts: map[executableID]bool{},
	}
}

func agentFile(t *testing.T, dir, name, salt string) string {
	path := filepath.Join(dir, name)
	body := "ELF " + salt + " agent" + ".ashx ILib" + "Duktape meshService" + "Name"
	if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestTheExecutableComesFromTheServiceExactlyAsSystemdPrintsIt(t *testing.T) {
	if got := executableOfUnit(strings.TrimPrefix(realExecStart, "ExecStart=")); got != "/usr/local/mesh_services/Example/meshagent/HelpAgent" {
		t.Fatalf("got %q", got)
	}
	if got := executableOfUnit("{ path=/opt/Minha Empresa/agente ; argv[]=/opt/Minha Empresa/agente ; ignore_errors=no }"); got != "/opt/Minha Empresa/agente" {
		t.Fatalf("got %q", got)
	}
	if got := executableOfUnit(""); got != "" {
		t.Fatalf("got %q", got)
	}
}

func TestWithoutTheServiceTheGuardUsesTheDefaultPathAndSaysSo(t *testing.T) {
	system := newFakeSystem(t)
	path, err := system.agent(t).Executable()
	if path != linuxFallback || err == nil || !strings.Contains(err.Error(), "default path") {
		t.Fatalf("path %q, error %v", path, err)
	}
}

func TestAPathOnceSeenSurvivesTheServiceGoingAway(t *testing.T) {
	system := newFakeSystem(t)
	dir := t.TempDir()
	real := agentFile(t, dir, "HelpAgent", "one")
	system.unit(linuxUnit, "inactive", "disabled", real)
	agent := system.agent(t)
	agent.Strays()
	delete(system.state, linuxUnit)
	fresh := system.agent(t)
	fresh.Saved = agent.Saved
	path, err := fresh.Executable()
	if path != real || err == nil || !strings.Contains(err.Error(), "saved path") {
		t.Fatalf("path %q, error %v", path, err)
	}
}

func TestCloseDisablesAndStopsTheUnitWithoutWaitingForIt(t *testing.T) {
	system := newFakeSystem(t)
	system.unit(linuxUnit, "active", "enabled", "/nonexistent/HelpAgent")
	changed, err := system.agent(t).Close()
	if err != nil || !changed {
		t.Fatalf("changed %v, error %v", changed, err)
	}
	want := []string{"disable meshagent.service", "stop --no-block meshagent.service", "kill --kill-who=all --signal=SIGKILL meshagent.service"}
	if !reflect.DeepEqual(system.calls, want) {
		t.Fatalf("calls %v", system.calls)
	}
}

func TestARuntimeEnableIsUndoneToo(t *testing.T) {
	system := newFakeSystem(t)
	system.unit(linuxUnit, "inactive", "enabled-runtime", "/nonexistent/HelpAgent")
	changed, err := system.agent(t).Close()
	if err != nil || !changed || !reflect.DeepEqual(system.calls, []string{"disable --runtime meshagent.service"}) {
		t.Fatalf("changed %v, error %v, calls %v", changed, err, system.calls)
	}
}

func TestCloseOnAClosedAgentChangesNothing(t *testing.T) {
	system := newFakeSystem(t)
	system.unit(linuxUnit, "inactive", "disabled", "/nonexistent/HelpAgent")
	changed, err := system.agent(t).Close()
	if err != nil || changed || len(system.calls) != 0 {
		t.Fatalf("changed %v, error %v, calls %v", changed, err, system.calls)
	}
}

func TestOpenEnablesAndStartsTheUnit(t *testing.T) {
	system := newFakeSystem(t)
	system.unit(linuxUnit, "inactive", "disabled", "/nonexistent/HelpAgent")
	if err := system.agent(t).Open(); err != nil {
		t.Fatal(err)
	}
	want := []string{"enable meshagent.service", "start meshagent.service"}
	if !reflect.DeepEqual(system.calls, want) {
		t.Fatalf("calls %v", system.calls)
	}
}

func TestOpenLeavesAScreenHelperOfARunningAgentAlone(t *testing.T) {
	system := newFakeSystem(t)
	dir := t.TempDir()
	real := agentFile(t, dir, "HelpAgent", "one")
	system.unit(linuxUnit, "active", "enabled", real)
	system.process(t, 700, real, "HelpAgent", "0::/user.slice/user-1001.slice/session-3.scope")
	if err := system.agent(t).Open(); err != nil {
		t.Fatal(err)
	}
	if len(system.killed) != 0 {
		t.Fatalf("a running session was cut: %v", system.killed)
	}
}

func TestOpeningAStoppedAgentClearsTheScreenHelperOfTheOldOne(t *testing.T) {
	system := newFakeSystem(t)
	dir := t.TempDir()
	real := agentFile(t, dir, "HelpAgent", "one")
	system.unit(linuxUnit, "inactive", "disabled", real)
	system.process(t, 700, real, "HelpAgent", "0::/user.slice/user-1001.slice/session-3.scope")
	if err := system.agent(t).Open(); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(system.killed, []int{700}) {
		t.Fatalf("killed %v", system.killed)
	}
}

func TestTheLoopFindsARenamedCopyARewrittenCopyAndOneRunningAsThePerson(t *testing.T) {
	system := newFakeSystem(t)
	dir := t.TempDir()
	real := agentFile(t, dir, "HelpAgent", "one")
	copied := filepath.Join(dir, "firefox-helper")
	data, _ := os.ReadFile(real)
	os.WriteFile(copied, data, 0o755)
	patched := agentFile(t, dir, "chrome-updater", "another build")
	innocent := filepath.Join(dir, "bash")
	os.WriteFile(innocent, []byte("just a shell"), 0o755)
	system.unit(linuxUnit, "inactive", "disabled", real)
	person := "0::/user.slice/user-1001.slice/session-3.scope"
	system.process(t, 700, copied, "firefox-helper", person)
	system.process(t, 701, patched, "chrome-updater", person)
	system.process(t, 702, innocent, "bash", person)
	system.process(t, 703, innocent, "HelpAgent", person)
	changed, err := system.agent(t).Close()
	if err != nil || !changed {
		t.Fatalf("changed %v, error %v", changed, err)
	}
	if !reflect.DeepEqual(system.killed, []int{700, 701, 703}) {
		t.Fatalf("killed %v", system.killed)
	}
}

func TestEveryKilledCopyIsReportedOnce(t *testing.T) {
	system := newFakeSystem(t)
	dir := t.TempDir()
	real := agentFile(t, dir, "HelpAgent", "one")
	system.unit(linuxUnit, "inactive", "disabled", real)
	system.process(t, 700, real, "HelpAgent", "0::/user.slice/user-1001.slice/session-3.scope")
	agent := system.agent(t)
	agent.Close()
	strays := agent.TakeStrays()
	if len(strays) != 1 || strays[0]["pid"] != "700" || strays[0]["executable"] != real {
		t.Fatalf("strays %v", strays)
	}
	if again := agent.TakeStrays(); len(again) != 0 {
		t.Fatalf("reported twice: %v", again)
	}
}

func TestTheLoopStillFindsTheAgentWhenItsServiceAndFileAreGone(t *testing.T) {
	system := newFakeSystem(t)
	dir := t.TempDir()
	real := agentFile(t, dir, "HelpAgent", "one")
	system.unit(linuxUnit, "inactive", "disabled", real)
	first := system.agent(t)
	first.Strays()
	running := filepath.Join(dir, "running")
	data, _ := os.ReadFile(real)
	os.WriteFile(running, data, 0o755)
	os.Remove(real)
	delete(system.state, linuxUnit)
	system.process(t, 700, running, "whatever", "0::/user.slice/user-1001.slice/session-3.scope")
	fresh := system.agent(t)
	fresh.Saved = first.Saved
	if _, err := fresh.Close(); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(system.killed, []int{700}) {
		t.Fatalf("killed %v", system.killed)
	}
}

func TestAServiceThatIsTheAgentIsStoppedToo(t *testing.T) {
	system := newFakeSystem(t)
	dir := t.TempDir()
	real := agentFile(t, dir, "HelpAgent", "one")
	other := agentFile(t, dir, "renamed", "two")
	system.unit(linuxUnit, "inactive", "disabled", real)
	system.unit("printer-update.service", "active", "enabled", other)
	system.state["printer-update.service"]["MainPID"] = "700"
	system.process(t, 700, other, "renamed", "0::/system.slice/printer-update.service")
	if _, err := system.agent(t).Close(); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(strings.Join(system.calls, "\n"), "disable printer-update.service") {
		t.Fatalf("calls %v", system.calls)
	}
}

func TestACopyStartedInsideAnotherServiceNeverStopsThatService(t *testing.T) {
	system := newFakeSystem(t)
	dir := t.TempDir()
	real := agentFile(t, dir, "HelpAgent", "one")
	other := agentFile(t, dir, "renamed", "two")
	system.unit(linuxUnit, "inactive", "disabled", real)
	system.unit("cron.service", "active", "enabled", "/usr/sbin/cron")
	system.state["cron.service"]["MainPID"] = "600"
	system.process(t, 700, other, "renamed", "0::/system.slice/cron.service")
	if _, err := system.agent(t).Close(); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(system.killed, []int{700}) {
		t.Fatalf("killed %v", system.killed)
	}
	for _, call := range system.calls {
		if strings.Contains(call, "cron") {
			t.Fatalf("a program of the person could stop any service this way: %v", system.calls)
		}
	}
}

func TestTheGuardNeverStopsItsOwnService(t *testing.T) {
	system := newFakeSystem(t)
	dir := t.TempDir()
	other := agentFile(t, dir, "renamed", "two")
	system.unit("it-support-guard.service", "active", "enabled", other)
	system.process(t, 700, other, "renamed", "0::/system.slice/it-support-guard.service")
	if _, err := system.agent(t).Close(); err != nil {
		t.Fatal(err)
	}
	for _, call := range system.calls {
		if strings.Contains(call, "it-support-guard") {
			t.Fatalf("calls %v", system.calls)
		}
	}
}

func TestTheGuardItselfDoesNotLookLikeTheAgent(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if looksLikeTheAgent(self) {
		t.Fatal("the guard would kill its own install command")
	}
}

func TestTheIdentityFileClosesOnceAndComesBack(t *testing.T) {
	system := newFakeSystem(t)
	dir := t.TempDir()
	real := agentFile(t, dir, "HelpAgent", "one")
	identity := real + ".db"
	os.WriteFile(identity, []byte("node key"), 0o644)
	os.Chmod(identity, 0o644)
	system.unit(linuxUnit, "inactive", "disabled", real)
	agent := system.agent(t)
	saved := filepath.Join(t.TempDir(), "agent-identity.json")
	changed, err := agent.KeepIdentityPrivate(saved)
	if err != nil || !changed {
		t.Fatalf("changed %v, error %v", changed, err)
	}
	info, _ := os.Stat(identity)
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode %o", info.Mode().Perm())
	}
	if changed, err := agent.KeepIdentityPrivate(saved); err != nil || changed {
		t.Fatalf("a closed file changed again: %v %v", changed, err)
	}
	os.Chmod(identity, 0o666)
	if changed, _ := agent.KeepIdentityPrivate(saved); !changed {
		t.Fatal("the loop did not close the file again")
	}
	if err := RestoreIdentity(saved); err != nil {
		t.Fatal(err)
	}
	info, _ = os.Stat(identity)
	if info.Mode().Perm() != 0o644 {
		t.Fatalf("mode %o after restore", info.Mode().Perm())
	}
}

func TestALinkInPlaceOfTheIdentityFileIsNotFollowed(t *testing.T) {
	system := newFakeSystem(t)
	dir := t.TempDir()
	real := agentFile(t, dir, "HelpAgent", "one")
	victim := filepath.Join(dir, "shadow")
	os.WriteFile(victim, nil, 0o644)
	os.Symlink(victim, real+".db")
	system.unit(linuxUnit, "inactive", "disabled", real)
	if _, err := system.agent(t).KeepIdentityPrivate(filepath.Join(t.TempDir(), "saved.json")); err == nil {
		t.Fatal("a link was accepted")
	}
	info, _ := os.Stat(victim)
	if info.Mode().Perm() != 0o644 {
		t.Fatalf("the link's target changed to %o", info.Mode().Perm())
	}
}

func TestALimitedCommandCannotHoldTheCaller(t *testing.T) {
	start := time.Now()
	_, err := RunWithin(100*time.Millisecond)("/bin/sh", "-c", "sleep 30 & wait")
	if err == nil {
		t.Fatal("a command past its limit must fail")
	}
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Fatalf("it held the caller for %v", elapsed)
	}
}

func TestALimitedCommandReturnsItsOutput(t *testing.T) {
	output, err := RunWithin(5*time.Second)("/bin/sh", "-c", "echo pronto")
	if err != nil || output != "pronto" {
		t.Fatalf("output %q err %v", output, err)
	}
}
