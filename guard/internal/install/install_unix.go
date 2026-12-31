//go:build darwin

package install

import (
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/config"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/daemon"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/devicekey"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/guardlog"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/meshagent"
)

const (
	bootstrapAttempts = 15
	bootstrapPause    = time.Second
)

type Session struct {
	Layout      config.Layout
	Agent       meshagent.Switch
	Run         meshagent.Runner
	SessionUIDs func() []uint32
	Now         func() time.Time
	Requirement string
	CheckCode   func(path, requirement string) error
}

func checkTree(root string, trusted func(os.FileInfo) bool) error {
	return filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if !trusted(info) {
			return fmt.Errorf("%s must belong to root and be writable only by root: extract the package as root without keeping its owner", path)
		}
		return nil
	})
}

func checkSource(executable, bundle string, trusted func(os.FileInfo) bool) error {
	folder, err := os.Stat(filepath.Dir(executable))
	if err != nil {
		return err
	}
	if !trusted(folder) {
		return fmt.Errorf("%s must belong to root and be writable only by root: extract the package as root into a folder only root can write", filepath.Dir(executable))
	}
	if err := checkTree(executable, trusted); err != nil {
		return err
	}
	return checkTree(bundle, trusted)
}

func escape(value string) string {
	var out strings.Builder
	xml.EscapeText(&out, []byte(value))
	return out.String()
}

func plist(label string, arguments []string, extra string) string {
	var program strings.Builder
	for _, argument := range arguments {
		program.WriteString("\n      <string>" + escape(argument) + "</string>")
	}
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>` + escape(label) + `</string>
    <key>ProgramArguments</key>
    <array>` + program.String() + `
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>` + extra + `
  </dict>
</plist>
`
}

func (s Session) daemonPlist() string {
	return plist(s.Layout.DaemonLabel, []string{s.Layout.BinaryPath, "run"}, `
    <key>ThrottleInterval</key>
    <integer>5</integer>`)
}

func (s Session) helperPlist() string {
	return plist(s.Layout.HelperLabel, []string{s.Layout.HelperExecutable}, `
    <key>LimitLoadToSessionType</key>
    <array>
      <string>Aqua</string>
    </array>
    <key>ProcessType</key>
    <string>Interactive</string>`)
}

func (s Session) launchctl(args ...string) error {
	_, err := s.Run("/bin/launchctl", args...)
	return err
}

func (s Session) startDaemon() error {
	var err error
	for attempt := 0; attempt < bootstrapAttempts; attempt++ {
		if attempt > 0 {
			time.Sleep(bootstrapPause)
		}
		if err = s.launchctl("bootstrap", "system", s.Layout.DaemonPlist); err == nil {
			return nil
		}
	}
	return err
}

func (s Session) loadHelper(uid uint32) error {
	domain := "gui/" + strconv.FormatUint(uint64(uid), 10)
	s.launchctl("bootout", domain+"/"+s.Layout.HelperLabel)
	if err := s.launchctl("bootstrap", domain, s.Layout.HelperPlist); err == nil {
		return nil
	}
	return s.launchctl("asuser", strconv.FormatUint(uint64(uid), 10), "/bin/launchctl", "bootstrap", domain, s.Layout.HelperPlist)
}

func (s Session) loadHelpers() guardlog.Fields {
	problems := guardlog.Fields{}
	for _, uid := range s.SessionUIDs() {
		if err := s.loadHelper(uid); err != nil {
			problems[strconv.FormatUint(uint64(uid), 10)] = err.Error()
		}
	}
	return problems
}

func (s Session) unloadHelpers() {
	for _, uid := range s.SessionUIDs() {
		s.launchctl("bootout", "gui/"+strconv.FormatUint(uint64(uid), 10)+"/"+s.Layout.HelperLabel)
	}
}

func (s Session) replace(source, target string) error {
	staging := filepath.Join(filepath.Dir(target), ".installing-"+filepath.Base(target))
	if err := os.RemoveAll(staging); err != nil {
		return err
	}
	if _, err := s.Run("/usr/bin/ditto", source, staging); err != nil {
		return err
	}
	if _, err := s.Run("/usr/sbin/chown", "-R", "root:wheel", staging); err != nil {
		return err
	}
	if _, err := s.Run("/bin/chmod", "-R", "go-w", staging); err != nil {
		return err
	}
	s.Run("/usr/bin/xattr", "-dr", "com.apple.quarantine", staging)
	if err := os.RemoveAll(target); err != nil {
		return err
	}
	return os.Rename(staging, target)
}

func (s Session) placeFiles() error {
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	if executable, err = filepath.EvalSymlinks(executable); err != nil {
		return err
	}
	if executable == s.Layout.BinaryPath {
		return nil
	}
	bundle := filepath.Join(filepath.Dir(executable), filepath.Base(s.Layout.HelperBundle))
	if err := checkSource(executable, bundle, rootOnly); err != nil {
		return err
	}
	if err := s.replace(bundle, s.Layout.HelperBundle); err != nil {
		return err
	}
	return s.replace(executable, s.Layout.BinaryPath)
}

func (s Session) Install(out io.Writer) error {
	if err := requireRoot(); err != nil {
		return err
	}
	if err := config.RequireRootOwned(s.Layout.Dir); err != nil {
		return err
	}
	if s.Requirement == "" || s.CheckCode == nil {
		return errors.New("this guard was built without the helper's code requirement; build it with scripts/build-macos.sh")
	}
	if err := s.placeFiles(); err != nil {
		return err
	}
	if err := s.CheckCode(s.Layout.HelperBundle, s.Requirement); err != nil {
		return err
	}
	for _, path := range []string{s.Layout.Dir, s.Layout.ConfigPath, s.Layout.BinaryPath, s.Layout.HelperExecutable} {
		if err := config.RequireRootOwned(path); err != nil {
			return err
		}
	}
	if _, err := config.Load(s.Layout.ConfigPath); err != nil {
		return err
	}
	log, err := guardlog.Open(s.Layout.LogPath)
	if err != nil {
		return err
	}
	defer log.Close()
	key, created, err := devicekey.LoadOrCreate(s.Layout.DeviceKeyPath)
	if err != nil {
		return err
	}
	line, err := KeyLine(&key.PublicKey)
	if err != nil {
		return err
	}
	if err := daemon.WriteJSON(s.Layout.InstalledPath, daemon.Installed{InstalledAt: s.Now().Unix()}); err != nil {
		return err
	}
	agentHomeChanged, agentHomeErr := s.Agent.KeepAgentHome()
	if err := s.Agent.DisableAutostart(); err != nil {
		return err
	}
	identityPrivate, identityErr := s.Agent.KeepIdentityPrivate(s.Layout.AgentIdentity)
	if err := writeRootFile(s.Layout.DaemonPlist, s.daemonPlist(), 0o644); err != nil {
		return err
	}
	if err := writeRootFile(s.Layout.HelperPlist, s.helperPlist(), 0o644); err != nil {
		return err
	}
	s.launchctl("bootout", "system/"+s.Layout.DaemonLabel)
	if err := s.startDaemon(); err != nil {
		return err
	}
	fields := guardlog.Fields{"newKey": created, "agentStopsAt": s.Now().Add(daemon.InstallGrace).Unix(), "helperProblems": s.loadHelpers(), "agentIdentityLocked": identityPrivate, "agentHomeChanged": agentHomeChanged}
	if identityErr != nil {
		fields["agentIdentityError"] = identityErr.Error()
	}
	if agentHomeErr != nil {
		fields["agentHomeError"] = agentHomeErr.Error()
	}
	log.Write("install", fields)
	if security, err := guardlog.Open(s.Layout.SecurityLog); err == nil {
		security.Write("install", fields)
		security.Close()
	}
	fmt.Fprintln(out, line)
	return nil
}

func (s Session) Uninstall() error {
	if err := requireRoot(); err != nil {
		return err
	}
	var problems []string
	note := func(err error) {
		if err != nil {
			problems = append(problems, err.Error())
		}
	}
	s.launchctl("bootout", "system/"+s.Layout.DaemonLabel)
	s.unloadHelpers()
	note(meshagent.RestoreIdentity(s.Layout.AgentIdentity))
	note(s.Agent.Open())
	for _, path := range []string{s.Layout.DaemonPlist, s.Layout.HelperPlist} {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			note(err)
		}
	}
	note(os.RemoveAll(s.Layout.Dir))
	note(os.RemoveAll(filepath.Dir(s.Layout.SocketPath)))
	for _, path := range []string{s.Layout.LogPath, s.Layout.SecurityLog} {
		if log, err := guardlog.Open(path); err == nil {
			log.Write("uninstall", guardlog.Fields{"problems": problems})
			log.Close()
		}
	}
	if len(problems) > 0 {
		return errors.New(strings.Join(problems, "; "))
	}
	return nil
}
