package meshagent

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const afterKill = time.Second

type Runner func(name string, args ...string) (string, error)

type Switch struct {
	Label       string
	Plist       string
	Fallback    string
	ScreenLabel string
	SessionUIDs func() []uint32
	Processes   func() ([]Process, error)
	Run         Runner
}

func Mac() Switch {
	return Switch{
		Label:       "meshagent",
		Plist:       "/Library/LaunchDaemons/meshagent.plist",
		Fallback:    "/usr/local/mesh_services/meshagent/meshagent/meshagent",
		ScreenLabel: "meshagent-launchagent",
		Run:         run,
	}
}

func run(name string, args ...string) (string, error) {
	return finish(exec.Command(name, args...), name, args)
}

func RunWithin(limit time.Duration) Runner {
	return func(name string, args ...string) (string, error) {
		ctx, cancel := context.WithTimeout(context.Background(), limit)
		defer cancel()
		command := exec.CommandContext(ctx, name, args...)
		command.WaitDelay = afterKill
		return finish(command, name, args)
	}
}

func finish(command *exec.Cmd, name string, args []string) (string, error) {
	output, err := command.CombinedOutput()
	text := strings.TrimSpace(string(output))
	if err != nil {
		return text, fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, text)
	}
	return text, nil
}

func (s Switch) service() string {
	return "system/" + s.Label
}

func (s Switch) launchctl(args ...string) (string, error) {
	return s.Run("/bin/launchctl", args...)
}

func (s Switch) Loaded() bool {
	_, err := s.launchctl("print", s.service())
	return err == nil
}

func (s Switch) Executable() (string, error) {
	executable, err := s.Run("/usr/bin/plutil", "-extract", "ProgramArguments.0", "raw", "-o", "-", s.Plist)
	if err != nil {
		return s.Fallback, fmt.Errorf("the agent's plist gives no executable, so the guard uses %s: %w", s.Fallback, err)
	}
	if !path.IsAbs(executable) && !filepath.IsAbs(executable) {
		return s.Fallback, fmt.Errorf("the agent's plist names %q, not an absolute path, so the guard uses %s", executable, s.Fallback)
	}
	return executable, nil
}

func (s Switch) DisableAutostart() error {
	_, err := s.launchctl("disable", s.service())
	return err
}

func (s Switch) restartScreenHelpers() {
	if s.SessionUIDs == nil {
		return
	}
	for _, uid := range s.SessionUIDs() {
		s.launchctl("kickstart", "-k", "gui/"+strconv.FormatUint(uint64(uid), 10)+"/"+s.ScreenLabel)
	}
}

func (s Switch) Open() error {
	if _, err := s.launchctl("enable", s.service()); err != nil {
		return err
	}
	wasStopped := !s.Loaded()
	if wasStopped {
		if _, err := s.launchctl("bootstrap", "system", s.Plist); err != nil && !s.Loaded() {
			return err
		}
	}
	if _, err := s.launchctl("kickstart", s.service()); err != nil {
		return err
	}
	if wasStopped {
		s.restartScreenHelpers()
	}
	return nil
}

func (s Switch) Close() (bool, error) {
	disableErr := s.DisableAutostart()
	stopped, stopErr := s.bootout()
	killed, killErr := s.killStrays()
	if stopped {
		s.restartScreenHelpers()
	}
	return stopped || killed, errors.Join(disableErr, stopErr, killErr)
}

func (s Switch) bootout() (bool, error) {
	if !s.Loaded() {
		return false, nil
	}
	if _, err := s.launchctl("bootout", s.service()); err != nil && s.Loaded() {
		return false, err
	}
	return true, nil
}
