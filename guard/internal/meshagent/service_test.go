package meshagent

import (
	"errors"
	"reflect"
	"testing"
)

const agentExecutable = `C:\Program Files\Mesh Agent\MeshAgent.exe`

var errNoService = errors.New("the specified service does not exist")

type fakeServices struct {
	startType uint32
	running   bool
	strays    int
	gone      bool
	calls     []string
	stuck     bool
}

func (f *fakeServices) StartType(string) (uint32, error) {
	if f.gone {
		return 0, errNoService
	}
	return f.startType, nil
}

func (f *fakeServices) SetStartType(name string, startType uint32) error {
	if f.stuck {
		return errors.New("the service configuration is locked")
	}
	f.calls = append(f.calls, map[uint32]string{StartAutomatic: "auto", StartDemand: "demand", StartDisabled: "disabled"}[startType])
	f.startType = startType
	return nil
}

func (f *fakeServices) Running(string) (bool, error) {
	return f.running, nil
}

func (f *fakeServices) Start(string) error {
	f.calls = append(f.calls, "start")
	if f.startType == StartDisabled {
		return errors.New("the service cannot be started")
	}
	f.running = true
	return nil
}

func (f *fakeServices) Stop(string) error {
	f.calls = append(f.calls, "stop")
	f.running = false
	return nil
}

func (f *fakeServices) Executable(string) (string, error) {
	if f.gone {
		return "", errNoService
	}
	return agentExecutable, nil
}

func (f *fakeServices) KillStray(executable string) (bool, error) {
	if executable != agentExecutable || f.strays == 0 {
		return false, nil
	}
	f.calls = append(f.calls, "kill")
	f.strays = 0
	return true, nil
}

func service(f *fakeServices) Service {
	return Service{Name: "Mesh Agent", Fallback: agentExecutable, Manager: f}
}

func TestAStartTypeThatCannotChangeStillStopsTheAgent(t *testing.T) {
	services := &fakeServices{startType: StartAutomatic, running: true, stuck: true}
	changed, err := service(services).Close()
	if err == nil {
		t.Fatal("the failed change was hidden, so the guard would not try again")
	}
	if !changed || services.running {
		t.Fatalf("the agent kept running: changed=%v running=%v", changed, services.running)
	}
}

func TestOpenSetsTheAgentToStartOnDemandAndStartsIt(t *testing.T) {
	services := &fakeServices{startType: StartDisabled}
	if err := service(services).Open(); err != nil {
		t.Fatal(err)
	}
	if !services.running || services.startType != StartDemand {
		t.Fatalf("running=%v startType=%d", services.running, services.startType)
	}
	if !reflect.DeepEqual(services.calls, []string{"demand", "start"}) {
		t.Fatalf("calls %v", services.calls)
	}
	services.calls = nil
	if err := service(services).Open(); err != nil || len(services.calls) != 0 {
		t.Fatalf("an open agent was touched again: %v %v", services.calls, err)
	}
}

func TestCloseDisablesAndStopsTheAgentService(t *testing.T) {
	services := &fakeServices{startType: StartAutomatic, running: true}
	changed, err := service(services).Close()
	if err != nil || !changed || services.running || services.startType != StartDisabled {
		t.Fatalf("changed=%v err=%v running=%v startType=%d", changed, err, services.running, services.startType)
	}
	if !reflect.DeepEqual(services.calls, []string{"disabled", "stop"}) {
		t.Fatalf("calls %v", services.calls)
	}
	services.calls = nil
	changed, err = service(services).Close()
	if err != nil || changed || len(services.calls) != 0 {
		t.Fatalf("a closed agent reported a change: %v %v %v", changed, err, services.calls)
	}
}

func TestCloseKillsAnAgentRunningOutsideTheService(t *testing.T) {
	services := &fakeServices{startType: StartDisabled, strays: 2}
	changed, err := service(services).Close()
	if err != nil || !changed || services.strays != 0 {
		t.Fatalf("changed=%v err=%v strays=%d", changed, err, services.strays)
	}
}

func TestCloseStillKillsTheAgentWhenItsServiceIsGone(t *testing.T) {
	services := &fakeServices{gone: true, strays: 1}
	changed, err := service(services).Close()
	if !changed || services.strays != 0 {
		t.Fatalf("an agent kept running after its service went away: changed=%v strays=%d", changed, services.strays)
	}
	if !errors.Is(err, errNoService) {
		t.Fatalf("the missing service was not reported: %v", err)
	}
	if path, err := service(services).Executable(); path != agentExecutable || !errors.Is(err, errNoService) {
		t.Fatalf("the fallback executable was %q with %v", path, err)
	}
}

func TestADisabledAgentCannotBeStartedUntilOpened(t *testing.T) {
	services := &fakeServices{startType: StartDisabled}
	if err := services.Start("Mesh Agent"); err == nil {
		t.Fatal("a disabled service started")
	}
	if err := service(services).Open(); err != nil || !services.running {
		t.Fatalf("open: %v running=%v", err, services.running)
	}
}

func TestRestoreGivesTheAgentBackItsAutomaticStart(t *testing.T) {
	services := &fakeServices{startType: StartDisabled}
	if err := service(services).Restore(); err != nil {
		t.Fatal(err)
	}
	if !services.running || services.startType != StartAutomatic {
		t.Fatalf("running=%v startType=%d", services.running, services.startType)
	}
}
