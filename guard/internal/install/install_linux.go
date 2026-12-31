//go:build linux

package install

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/brand"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/config"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/daemon"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/devicekey"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/guardlog"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/meshagent"
)

const (
	systemctl        = "/usr/bin/systemctl"
	runuser          = "/usr/sbin/runuser"
	UserManagerLimit = 10 * time.Second
)

type Session struct {
	Layout      config.Layout
	Agent       *meshagent.Systemd
	Run         meshagent.Runner
	UserRun     meshagent.Runner
	SessionUIDs func() []uint32
	Now         func() time.Time
}

func (s Session) systemctl(args ...string) error {
	_, err := s.Run(systemctl, args...)
	return err
}

func checkSource(paths ...string) error {
	for _, path := range paths {
		info, err := os.Lstat(path)
		if err != nil {
			return err
		}
		if !rootOnly(info) || info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%s must belong to root and be writable only by root: extract the package as root into a folder only root can write", path)
		}
	}
	return nil
}

func copyProgram(source, target string) error {
	staging := filepath.Join(filepath.Dir(target), ".installing-"+filepath.Base(target))
	os.Remove(staging)
	in, err := os.Open(source)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(staging, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		os.Remove(staging)
		return err
	}
	if err := out.Close(); err != nil {
		os.Remove(staging)
		return err
	}
	if err := os.Chown(staging, 0, 0); err != nil {
		return err
	}
	if err := os.Chmod(staging, 0o755); err != nil {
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
	source := filepath.Dir(executable)
	helper := filepath.Join(source, filepath.Base(s.Layout.HelperExecutable))
	if err := checkSource(source, executable, helper); err != nil {
		return err
	}
	if err := os.MkdirAll(s.Layout.ProgramDir, 0o755); err != nil {
		return err
	}
	if err := os.Chown(s.Layout.ProgramDir, 0, 0); err != nil {
		return err
	}
	if err := os.Chmod(s.Layout.ProgramDir, 0o755); err != nil {
		return err
	}
	if err := copyProgram(helper, s.Layout.HelperExecutable); err != nil {
		return err
	}
	return copyProgram(executable, s.Layout.BinaryPath)
}

func (s Session) DaemonUnitFile() string {
	return `[Unit]
Description=` + brand.Company + ` device guard
Wants=network-online.target
After=network-online.target dbus.service

[Service]
ExecStart=` + s.Layout.BinaryPath + ` run
Restart=always
RestartSec=5
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
RuntimeDirectory=` + brand.Slug() + `
RuntimeDirectoryMode=0755

[Install]
WantedBy=multi-user.target
`
}

func (s Session) HelperUnitFile() string {
	return `[Unit]
Description=` + brand.Product + `

[Service]
ExecStart=` + s.Layout.HelperExecutable + `
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`
}

func PolkitPolicy() string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE policyconfig PUBLIC "-//freedesktop//DTD PolicyKit Policy Configuration 1.0//EN" "http://www.freedesktop.org/standards/PolicyKit/1/policyconfig.dtd">
<policyconfig>
  <vendor>` + brand.Company + `</vendor>
  <action id="` + brand.PolkitAction() + `">
    <description>Permitir o acesso do suporte de TI</description>
    <message>$(guard.summary)</message>
    <icon_name>dialog-password</icon_name>
    <defaults>
      <allow_any>no</allow_any>
      <allow_inactive>no</allow_inactive>
      <allow_active>auth_self</allow_active>
    </defaults>
  </action>
</policyconfig>
`
}

func accountOf(uid uint32) string {
	id := strconv.FormatUint(uint64(uid), 10)
	account, err := user.LookupId(id)
	if err != nil {
		return id
	}
	return account.Username
}

func (s Session) inSession(uid uint32, args ...string) error {
	runtimeDir := "XDG_RUNTIME_DIR=/run/user/" + strconv.FormatUint(uint64(uid), 10)
	_, err := s.UserRun(runuser, append([]string{"-u", accountOf(uid), "--", "/usr/bin/env", "-i", "PATH=/usr/bin:/bin", runtimeDir, systemctl, "--user"}, args...)...)
	return err
}

func (s Session) startHelpers() guardlog.Fields {
	problems := guardlog.Fields{}
	for _, uid := range s.SessionUIDs() {
		err := s.inSession(uid, "daemon-reload")
		if err == nil {
			err = s.inSession(uid, "restart", "--no-block", s.Layout.HelperLabel)
		}
		if err != nil {
			problems[strconv.FormatUint(uint64(uid), 10)] = err.Error()
		}
	}
	return problems
}

func (s Session) Install(out io.Writer) error {
	if err := requireRoot(); err != nil {
		return err
	}
	if err := config.RequireRootOwned(s.Layout.Dir); err != nil {
		return err
	}
	if err := os.Chmod(s.Layout.Dir, 0o700); err != nil {
		return err
	}
	removed, err := removeUntrusted(s.Layout.Dir, rootOnly)
	if err != nil {
		return err
	}
	if err := s.placeFiles(); err != nil {
		return err
	}
	for _, path := range []string{s.Layout.Dir, s.Layout.ConfigPath, s.Layout.ProgramDir, s.Layout.BinaryPath, s.Layout.HelperExecutable} {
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
	if err := config.RequireRootOwned(s.Layout.DeviceKeyPath); err != nil {
		return err
	}
	line, err := KeyLine(&key.PublicKey)
	if err != nil {
		return err
	}
	if err := daemon.WriteJSON(s.Layout.InstalledPath, daemon.Installed{InstalledAt: s.Now().Unix()}); err != nil {
		return err
	}
	if err := s.Agent.DisableAutostart(); err != nil {
		return err
	}
	s.Agent.Strays()
	identityLocked, identityErr := s.Agent.KeepIdentityPrivate(s.Layout.AgentIdentity)
	for path, content := range map[string]string{s.Layout.DaemonUnit: s.DaemonUnitFile(), s.Layout.HelperUnit: s.HelperUnitFile(), s.Layout.PolkitPolicy: PolkitPolicy()} {
		if err := writeRootFile(path, content, 0o644); err != nil {
			return err
		}
	}
	if err := s.systemctl("daemon-reload"); err != nil {
		return err
	}
	if err := s.systemctl("enable", s.Layout.DaemonLabel); err != nil {
		return err
	}
	if err := s.systemctl("restart", s.Layout.DaemonLabel); err != nil {
		return err
	}
	if err := s.systemctl("--global", "enable", s.Layout.HelperLabel); err != nil {
		return err
	}
	fields := guardlog.Fields{"newKey": created, "agentStopsAt": s.Now().Add(daemon.InstallGrace).Unix(), "helperProblems": s.startHelpers(), "agentIdentityLocked": identityLocked}
	if len(removed) > 0 {
		fields["removed"] = removed
	}
	if identityErr != nil {
		fields["agentIdentityError"] = identityErr.Error()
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
	s.systemctl("disable", "--now", s.Layout.DaemonLabel)
	for _, uid := range s.SessionUIDs() {
		s.inSession(uid, "stop", "--no-block", s.Layout.HelperLabel)
	}
	s.systemctl("--global", "disable", s.Layout.HelperLabel)
	note(meshagent.RestoreIdentity(s.Layout.AgentIdentity))
	note(s.Agent.Restore())
	for _, path := range []string{s.Layout.DaemonUnit, s.Layout.HelperUnit, s.Layout.PolkitPolicy} {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			note(err)
		}
	}
	note(s.systemctl("daemon-reload"))
	note(os.RemoveAll(s.Layout.Dir))
	note(os.RemoveAll(s.Layout.ProgramDir))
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
