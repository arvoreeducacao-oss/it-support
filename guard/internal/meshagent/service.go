package meshagent

import (
	"errors"
	"fmt"
)

const (
	StartAutomatic uint32 = 2
	StartDemand    uint32 = 3
	StartDisabled  uint32 = 4
)

type ServiceManager interface {
	StartType(name string) (uint32, error)
	SetStartType(name string, startType uint32) error
	Running(name string) (bool, error)
	Start(name string) error
	Stop(name string) error
	Executable(name string) (string, error)
	KillStray(executable string) (bool, error)
}

type Service struct {
	Name     string
	Fallback string
	Manager  ServiceManager
}

func (s Service) setStartType(startType uint32) error {
	current, err := s.Manager.StartType(s.Name)
	if err != nil {
		return err
	}
	if current == startType {
		return nil
	}
	return s.Manager.SetStartType(s.Name, startType)
}

func (s Service) start() error {
	running, err := s.Manager.Running(s.Name)
	if err != nil || running {
		return err
	}
	return s.Manager.Start(s.Name)
}

func (s Service) DisableAutostart() error {
	return s.setStartType(StartDisabled)
}

func (s Service) Open() error {
	if err := s.setStartType(StartDemand); err != nil {
		return err
	}
	return s.start()
}

func (s Service) Restore() error {
	if err := s.setStartType(StartAutomatic); err != nil {
		return err
	}
	return s.start()
}

func (s Service) Executable() (string, error) {
	path, err := s.Manager.Executable(s.Name)
	if err != nil {
		return s.Fallback, fmt.Errorf("the %s service gives no executable, so the guard uses %s: %w", s.Name, s.Fallback, err)
	}
	return path, nil
}

func (s Service) Close() (bool, error) {
	changed, serviceErr := s.stopService()
	executable, _ := s.Executable()
	if executable == "" {
		return changed, errors.Join(serviceErr, errors.New("the agent executable is unknown"))
	}
	killed, killErr := s.Manager.KillStray(executable)
	return changed || killed, errors.Join(serviceErr, killErr)
}

func (s Service) stopService() (bool, error) {
	disableErr := s.DisableAutostart()
	running, err := s.Manager.Running(s.Name)
	if err != nil {
		return false, errors.Join(disableErr, err)
	}
	if !running {
		return false, disableErr
	}
	return true, errors.Join(disableErr, s.Manager.Stop(s.Name))
}
