package meshagent

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

type fakeLaunchd struct {
	loaded     bool
	enabled    bool
	executable string
	running    []Process
	commands   map[int]string
	calls      []string
	failing    map[string]bool
}

func (f *fakeLaunchd) processes() ([]Process, error) {
	return append([]Process(nil), f.running...), nil
}

func (f *fakeLaunchd) run(name string, args ...string) (string, error) {
	call := strings.Join(append([]string{name}, args...), " ")
	f.calls = append(f.calls, call)
	if f.failing[call] {
		return "", errors.New("launchctl failed")
	}
	switch {
	case call == "/bin/launchctl print system/meshagent":
		if !f.loaded {
			return "", errors.New("113")
		}
	case call == "/bin/launchctl enable system/meshagent":
		f.enabled = true
	case call == "/bin/launchctl disable system/meshagent":
		f.enabled = false
	case call == "/bin/launchctl bootstrap system /Library/LaunchDaemons/meshagent.plist":
		if !f.enabled {
			return "", errors.New("5: Input/output error")
		}
		f.loaded = true
	case call == "/bin/launchctl bootout system/meshagent":
		f.loaded = false
	case call == "/usr/bin/plutil -extract ProgramArguments.0 raw -o - /Library/LaunchDaemons/meshagent.plist":
		if f.executable == "" {
			return "", errors.New("/Library/LaunchDaemons/meshagent.plist: (The file couldn't be opened because there is no such file.)")
		}
		return f.executable, nil
	case strings.HasPrefix(call, "/bin/ps -o uid= -o args= -p "):
		pid, _ := strconv.Atoi(strings.TrimPrefix(call, "/bin/ps -o uid= -o args= -p "))
		return f.commands[pid], nil
	case strings.HasPrefix(call, "/bin/kill -9 "):
		pid, _ := strconv.Atoi(strings.TrimPrefix(call, "/bin/kill -9 "))
		kept := f.running[:0]
		for _, process := range f.running {
			if process.PID != pid {
				kept = append(kept, process)
			}
		}
		f.running = kept
	}
	return "", nil
}

func switchWith(f *fakeLaunchd) Switch {
	agent := Mac()
	agent.Run = f.run
	agent.SessionUIDs = func() []uint32 { return []uint32{501, 502} }
	agent.Processes = f.processes
	return agent
}

func TestOpenEnablesBootstrapsAndStartsTheAgent(t *testing.T) {
	launchd := &fakeLaunchd{}
	if err := switchWith(launchd).Open(); err != nil {
		t.Fatal(err)
	}
	if !launchd.loaded || !launchd.enabled {
		t.Fatalf("loaded=%v enabled=%v", launchd.loaded, launchd.enabled)
	}
	want := []string{
		"/bin/launchctl enable system/meshagent",
		"/bin/launchctl print system/meshagent",
		"/bin/launchctl bootstrap system /Library/LaunchDaemons/meshagent.plist",
		"/bin/launchctl kickstart system/meshagent",
		"/bin/launchctl kickstart -k gui/501/meshagent-launchagent",
		"/bin/launchctl kickstart -k gui/502/meshagent-launchagent",
	}
	if !reflect.DeepEqual(launchd.calls, want) {
		t.Fatalf("calls %v", launchd.calls)
	}
}

func TestOpeningARunningAgentLeavesTheScreenHelpersAlone(t *testing.T) {
	launchd := &fakeLaunchd{loaded: true, enabled: true}
	if err := switchWith(launchd).Open(); err != nil {
		t.Fatal(err)
	}
	for _, call := range launchd.calls {
		if strings.Contains(call, "meshagent-launchagent") {
			t.Fatalf("a running session would be cut: %v", launchd.calls)
		}
	}
}

func TestCloseDisablesAndStopsTheAgent(t *testing.T) {
	launchd := &fakeLaunchd{loaded: true, enabled: true}
	changed, err := switchWith(launchd).Close()
	if err != nil || !changed || launchd.loaded || launchd.enabled {
		t.Fatalf("changed=%v err=%v loaded=%v enabled=%v", changed, err, launchd.loaded, launchd.enabled)
	}
	if last := launchd.calls[len(launchd.calls)-1]; last != "/bin/launchctl kickstart -k gui/502/meshagent-launchagent" {
		t.Fatalf("the screen helpers did not restart when the window closed: %v", launchd.calls)
	}
	launchd.calls = nil
	changed, err = switchWith(launchd).Close()
	if err != nil || changed {
		t.Fatalf("a closed agent reported a change: %v %v", changed, err)
	}
}

func TestAFailedDisableStillStopsAndKillsTheAgent(t *testing.T) {
	launchd := &fakeLaunchd{
		loaded:   true,
		enabled:  true,
		running:  []Process{{PID: 70, Path: "/usr/local/mesh_services/meshagent/meshagent/meshagent"}},
		commands: map[int]string{70: "0 ./meshagent connect"},
		failing:  map[string]bool{"/bin/launchctl disable system/meshagent": true},
	}
	changed, err := switchWith(launchd).Close()
	if err == nil {
		t.Fatal("the failed disable was hidden, so the guard would not try again")
	}
	if !changed || launchd.loaded || len(launchd.running) != 0 {
		t.Fatalf("the agent survived a failed disable: changed=%v loaded=%v running=%v", changed, launchd.loaded, launchd.running)
	}
}

func TestAFailedBootoutStillKillsTheAgent(t *testing.T) {
	launchd := &fakeLaunchd{
		loaded:   true,
		enabled:  true,
		running:  []Process{{PID: 70, Path: "/usr/local/mesh_services/meshagent/meshagent/meshagent"}},
		commands: map[int]string{70: "0 ./meshagent connect"},
		failing:  map[string]bool{"/bin/launchctl bootout system/meshagent": true},
	}
	changed, err := switchWith(launchd).Close()
	if err == nil {
		t.Fatal("the failed bootout was hidden, so the guard would not try again")
	}
	if !changed || len(launchd.running) != 0 || launchd.enabled {
		t.Fatalf("the agent survived a failed bootout: changed=%v running=%v enabled=%v", changed, launchd.running, launchd.enabled)
	}
}

func TestCloseKillsAnAgentStartedOutsideLaunchd(t *testing.T) {
	launchd := &fakeLaunchd{running: []Process{{PID: 70, Path: "/usr/local/mesh_services/meshagent/meshagent/meshagent"}}, commands: map[int]string{70: "0 ./meshagent connect"}}
	changed, err := switchWith(launchd).Close()
	if err != nil || !changed || len(launchd.running) != 0 {
		t.Fatalf("changed=%v err=%v running=%v", changed, err, launchd.running)
	}
	if last := launchd.calls[len(launchd.calls)-1]; last != "/bin/kill -9 70" {
		t.Fatalf("last call %s", last)
	}
}

func TestTheAgentProcessIsTheExecutableInItsPlist(t *testing.T) {
	for _, item := range []struct {
		name       string
		executable string
		want       string
		process    string
		fellBack   bool
	}{
		{"custom agent", "/usr/local/mesh_services/Example/meshagent/HelpAgent", "/usr/local/mesh_services/Example/meshagent/HelpAgent", "HelpAgent", false},
		{"old agent", "/usr/local/mesh_services/meshagent/meshagent/meshagent", "/usr/local/mesh_services/meshagent/meshagent/meshagent", "meshagent", false},
		{"no plist", "", "/usr/local/mesh_services/meshagent/meshagent/meshagent", "meshagent", true},
		{"relative path", "HelpAgent", "/usr/local/mesh_services/meshagent/meshagent/meshagent", "meshagent", true},
	} {
		launchd := &fakeLaunchd{executable: item.executable, running: []Process{{PID: 70, Path: "/tmp/elsewhere/" + item.process}}, commands: map[int]string{70: "0 ./" + item.process + " connect"}}
		agent := switchWith(launchd)
		path, err := agent.Executable()
		if path != item.want || (err != nil) != item.fellBack {
			t.Fatalf("%s: executable %q, error %v", item.name, path, err)
		}
		if item.fellBack && !strings.Contains(err.Error(), "so the guard uses /usr/local/mesh_services/meshagent/meshagent/meshagent") {
			t.Fatalf("%s: the fallback does not say what it uses: %v", item.name, err)
		}
		changed, err := agent.Close()
		if err != nil || !changed || len(launchd.running) != 0 {
			t.Fatalf("%s: changed=%v err=%v running=%v", item.name, changed, err, launchd.running)
		}
		if last := launchd.calls[len(launchd.calls)-1]; last != "/bin/kill -9 70" {
			t.Fatalf("%s: last call %s", item.name, last)
		}
	}
}

func TestTheRealPlistOnThisMacIsRead(t *testing.T) {
	agent := Mac()
	if _, err := os.Stat(agent.Plist); err != nil {
		t.Skip("no agent installed here")
	}
	path, err := agent.Executable()
	if err != nil || !filepath.IsAbs(path) {
		t.Fatalf("executable %q, error %v", path, err)
	}
	t.Logf("the agent here runs %s", path)
}

func TestEveryCopyOfTheAgentIsKilledButNotThePersonsScreenHelper(t *testing.T) {
	folder := t.TempDir()
	write := func(name, content string) string {
		path := filepath.Join(folder, name)
		if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
			t.Fatal(err)
		}
		return path
	}
	agent := write("HelpAgent", "the agent binary")
	renamed := write("planilha", "the agent binary")
	sameSize := write("calculadora", "not the  binary!")
	launchd := &fakeLaunchd{
		executable: agent,
		running: []Process{
			{PID: 10, Path: agent},
			{PID: 11, Path: agent},
			{PID: 12, Path: "/Users/pessoa/HelpAgent"},
			{PID: 13, Path: renamed},
			{PID: 14, Path: agent},
			{PID: 20, Path: agent},
			{PID: 21, Path: sameSize},
			{PID: 22, Path: "/usr/bin/true"},
		},
		commands: map[int]string{
			10: "0 " + agent,
			11: "501 " + agent + " connect",
			12: "501 /Users/pessoa/HelpAgent connect",
			13: "501 " + renamed + " connect",
			14: "0 " + agent + " -kvmagent",
			20: "  501 " + agent + " -kvmagent",
		},
	}
	changed, err := switchWith(launchd).Close()
	if err != nil || !changed {
		t.Fatalf("changed=%v err=%v", changed, err)
	}
	var kept []int
	for _, process := range launchd.running {
		kept = append(kept, process.PID)
	}
	if !reflect.DeepEqual(kept, []int{20, 21, 22}) {
		t.Fatalf("still running: %v", kept)
	}
	launchd.calls = nil
	if changed, err := switchWith(launchd).Close(); err != nil || changed {
		t.Fatalf("nothing left to stop, but changed=%v err=%v calls=%v", changed, err, launchd.calls)
	}
}
