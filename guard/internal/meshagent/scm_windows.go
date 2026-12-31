package meshagent

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/brand"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/winproc"
)

const stopWait = 20 * time.Second

type SCM struct{}

func Windows() Service {
	return Service{Name: "Mesh Agent", Fallback: `C:\Program Files\Mesh Agent\MeshAgent.exe`, Manager: SCM{}}
}

func withService(name string, access uint32, use func(service *mgr.Service) error) error {
	manager, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
	if err != nil {
		return err
	}
	defer windows.CloseServiceHandle(manager)
	handle, err := windows.OpenService(manager, windows.StringToUTF16Ptr(name), access)
	if err != nil {
		return err
	}
	service := &mgr.Service{Name: name, Handle: handle}
	defer service.Close()
	return use(service)
}

func (SCM) StartType(name string) (uint32, error) {
	var startType uint32
	err := withService(name, windows.SERVICE_QUERY_CONFIG, func(service *mgr.Service) error {
		config, err := service.Config()
		startType = config.StartType
		return err
	})
	return startType, err
}

func (SCM) SetStartType(name string, startType uint32) error {
	return withService(name, windows.SERVICE_CHANGE_CONFIG, func(service *mgr.Service) error {
		return windows.ChangeServiceConfig(service.Handle, windows.SERVICE_NO_CHANGE, startType, windows.SERVICE_NO_CHANGE, nil, nil, nil, nil, nil, nil, nil)
	})
}

func (SCM) Running(name string) (bool, error) {
	running := false
	err := withService(name, windows.SERVICE_QUERY_STATUS, func(service *mgr.Service) error {
		status, err := service.Query()
		running = status.State != svc.Stopped
		return err
	})
	return running, err
}

func (SCM) Start(name string) error {
	return withService(name, windows.SERVICE_START, func(service *mgr.Service) error {
		if err := service.Start(); err != nil && !errors.Is(err, windows.ERROR_SERVICE_ALREADY_RUNNING) {
			return err
		}
		return nil
	})
}

func (SCM) Stop(name string) error {
	return withService(name, windows.SERVICE_STOP|windows.SERVICE_QUERY_STATUS, func(service *mgr.Service) error {
		if _, err := service.Control(svc.Stop); err != nil && !errors.Is(err, windows.ERROR_SERVICE_NOT_ACTIVE) && !errors.Is(err, windows.ERROR_SERVICE_CANNOT_ACCEPT_CTRL) {
			return err
		}
		deadline := time.Now().Add(stopWait)
		for {
			status, err := service.Query()
			if err != nil {
				return err
			}
			if status.State == svc.Stopped {
				return nil
			}
			if time.Now().After(deadline) {
				return terminate(status.ProcessId)
			}
			time.Sleep(250 * time.Millisecond)
		}
	})
}

func terminate(pid uint32) error {
	if pid == 0 {
		return errors.New("the service did not stop")
	}
	process, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, pid)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(process)
	return windows.TerminateProcess(process, 1)
}

func (SCM) Executable(name string) (string, error) {
	var executable string
	err := withService(name, windows.SERVICE_QUERY_CONFIG, func(service *mgr.Service) error {
		config, err := service.Config()
		executable = ExecutableOf(config.BinaryPathName)
		return err
	})
	return executable, err
}

func isAgentName(name string) bool {
	for _, agent := range brand.WindowsAgentNames() {
		if strings.EqualFold(name, agent) {
			return true
		}
	}
	return false
}

func runsAgent(image agentImage, path string) bool {
	name := filepath.Base(path)
	return winproc.SamePath(path, image.path) || strings.EqualFold(name, image.name) || isAgentName(name) || image.runs(path)
}

func (SCM) KillStray(executable string) (bool, error) {
	agent := readAgentImage(executable)
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return false, err
	}
	defer windows.CloseHandle(snapshot)
	entry := windows.ProcessEntry32{Size: uint32(unsafe.Sizeof(windows.ProcessEntry32{}))}
	killed := false
	var problem error
	self := uint32(os.Getpid())
	for err = windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		if entry.ProcessID == 0 || entry.ProcessID == self {
			continue
		}
		listed := windows.UTF16ToString(entry.ExeFile[:])
		named := strings.EqualFold(listed, agent.name) || isAgentName(listed)
		process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_TERMINATE, false, entry.ProcessID)
		if err != nil {
			if named {
				problem = err
			}
			continue
		}
		path, err := winproc.ImagePath(process)
		if err == nil && runsAgent(agent, path) {
			if err := windows.TerminateProcess(process, 1); err != nil {
				problem = err
			} else {
				killed = true
			}
		}
		windows.CloseHandle(process)
	}
	return killed, problem
}
