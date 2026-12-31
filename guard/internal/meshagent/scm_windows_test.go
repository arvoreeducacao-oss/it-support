package meshagent

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/brand"
)

const waitEnvironment = "GUARD_TEST_WAIT"

func TestMain(m *testing.M) {
	if os.Getenv(waitEnvironment) != "" {
		time.Sleep(2 * time.Minute)
		os.Exit(0)
	}
	os.Exit(m.Run())
}

type runningCopy struct {
	command *exec.Cmd
	exited  chan struct{}
}

func startCopy(t *testing.T, path string, data []byte) runningCopy {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o755); err != nil {
		t.Fatal(err)
	}
	command := exec.Command(path)
	command.Env = append(os.Environ(), waitEnvironment+"=1")
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	started := runningCopy{command: command, exited: make(chan struct{})}
	go func() {
		command.Wait()
		close(started.exited)
	}()
	t.Cleanup(func() { command.Process.Kill() })
	return started
}

func (r runningCopy) endsWithin(wait time.Duration) bool {
	select {
	case <-r.exited:
		return true
	case <-time.After(wait):
		return false
	}
}

func TestAnAgentRenamedOrCopiedOutsideTheServiceIsKilled(t *testing.T) {
	configured := brand.AgentName
	brand.AgentName = "ITSupport"
	t.Cleanup(func() { brand.AgentName = configured })
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	agent := filepath.Join(dir, "Mesh Agent", "MeshAgent.exe")
	if err := os.MkdirAll(filepath.Dir(agent), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(agent, data, 0o755); err != nil {
		t.Fatal(err)
	}
	renamed := startCopy(t, filepath.Join(dir, "Downloads", "updater.exe"), data)
	moved := startCopy(t, filepath.Join(dir, "AppData", "MeshAgent.exe"), append(append([]byte{}, data...), 'x'))
	branded := startCopy(t, filepath.Join(dir, "Northwind", "ITSupport.exe"), append(append([]byte{}, data...), 'z'))
	unrelated := startCopy(t, filepath.Join(dir, "Tools", "unrelated.exe"), append(append([]byte{}, data...), 'y'))

	killed, err := SCM{}.KillStray(agent)
	if err != nil || !killed {
		t.Fatalf("killed=%v err=%v", killed, err)
	}
	if !renamed.endsWithin(5 * time.Second) {
		t.Fatal("a renamed copy of the agent kept running")
	}
	if !moved.endsWithin(5 * time.Second) {
		t.Fatal("an agent run from another folder kept running")
	}
	if !branded.endsWithin(5 * time.Second) {
		t.Fatal("an agent with our installer's name kept running")
	}
	if unrelated.endsWithin(time.Second) {
		t.Fatal("a program that is not the agent was killed")
	}
}
