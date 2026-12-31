package config

import (
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"os"
	"strings"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/brand"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/signedgrant"
)

type Config struct {
	Panel         string            `json:"panel"`
	Node          string            `json:"node"`
	Origin        string            `json:"origin"`
	RPID          string            `json:"rpId"`
	RootKeys      []json.RawMessage `json:"rootKeys"`
	WindowSeconds int64             `json:"windowSeconds"`
}

type Layout struct {
	Dir              string
	ConfigPath       string
	DeviceKeyPath    string
	WindowPath       string
	InstalledPath    string
	RevokedPath      string
	ApprovalKeys     string
	AgentIdentity    string
	AgentBinary      string
	ProgramDir       string
	BinaryPath       string
	HelperBundle     string
	HelperExecutable string
	LogPath          string
	SecurityLog      string
	SocketPath       string
	DaemonLabel      string
	HelperLabel      string
	DaemonPlist      string
	HelperPlist      string
	DaemonUnit       string
	HelperUnit       string
	PolkitPolicy     string
}

func MacLayout() Layout {
	dir := "/Library/Application Support/" + brand.Name
	logs := "/Library/Logs/" + brand.Name
	return Layout{
		Dir:              dir,
		ConfigPath:       dir + "/config.json",
		DeviceKeyPath:    dir + "/device-key.pem",
		WindowPath:       dir + "/window.json",
		InstalledPath:    dir + "/installed.json",
		RevokedPath:      dir + "/revoked.json",
		ApprovalKeys:     dir + "/approval-keys.json",
		AgentIdentity:    dir + "/agent-identity.json",
		BinaryPath:       dir + "/guard",
		HelperBundle:     dir + "/Helper.app",
		HelperExecutable: dir + "/Helper.app/Contents/MacOS/" + brand.HelperName,
		LogPath:          logs + "/guard.log",
		SecurityLog:      logs + "/security.log",
		SocketPath:       "/var/run/" + brand.Slug() + "/helper.sock",
		DaemonLabel:      brand.ID,
		HelperLabel:      brand.HelperID(),
		DaemonPlist:      "/Library/LaunchDaemons/" + brand.ID + ".plist",
		HelperPlist:      "/Library/LaunchAgents/" + brand.HelperID() + ".plist",
	}
}

func WindowsLayout() Layout {
	dir := `C:\ProgramData\` + brand.Name
	program := `C:\Program Files\` + brand.Name
	return Layout{
		Dir:              dir,
		ConfigPath:       dir + `\config.json`,
		DeviceKeyPath:    dir + `\device-key.pem`,
		WindowPath:       dir + `\window.json`,
		InstalledPath:    dir + `\installed.json`,
		RevokedPath:      dir + `\revoked.json`,
		ApprovalKeys:     dir + `\approval-keys.json`,
		AgentIdentity:    dir + `\agent-identity.json`,
		ProgramDir:       program,
		BinaryPath:       program + `\guard.exe`,
		HelperBundle:     program + `\helper`,
		HelperExecutable: program + `\helper\guard-helper.exe`,
		LogPath:          dir + `\logs\guard.log`,
		SecurityLog:      dir + `\logs\security.log`,
		SocketPath:       `\\.\pipe\` + brand.Slug() + "-helper",
		DaemonLabel:      brand.Compact(),
	}
}

func LinuxLayout() Layout {
	slug := brand.Slug()
	dir := "/var/lib/" + slug
	program := "/opt/" + slug
	logs := "/var/log/" + slug
	return Layout{
		Dir:              dir,
		ConfigPath:       dir + "/config.json",
		DeviceKeyPath:    dir + "/device-key.pem",
		WindowPath:       dir + "/window.json",
		InstalledPath:    dir + "/installed.json",
		RevokedPath:      dir + "/revoked.json",
		AgentIdentity:    dir + "/agent-identity.json",
		AgentBinary:      dir + "/agent-binary.json",
		ProgramDir:       program,
		BinaryPath:       program + "/guard",
		HelperExecutable: program + "/guard-helper",
		LogPath:          logs + "/guard.log",
		SecurityLog:      logs + "/security.log",
		SocketPath:       "/run/" + slug + "/helper.sock",
		DaemonLabel:      slug + ".service",
		HelperLabel:      slug + "-helper.service",
		DaemonUnit:       "/etc/systemd/system/" + slug + ".service",
		HelperUnit:       "/usr/lib/systemd/user/" + slug + "-helper.service",
		PolkitPolicy:     "/usr/share/polkit-1/actions/" + brand.ID + ".policy",
	}
}

func Load(path string) (Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return Config{}, err
	}
	var cfg Config
	if err := json.Unmarshal(data, &cfg); err != nil {
		return Config{}, fmt.Errorf("%s is not valid JSON: %w", path, err)
	}
	return cfg, cfg.Validate()
}

func isLoopback(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func (c Config) Validate() error {
	panel, err := url.Parse(c.Panel)
	if err != nil || panel.Host == "" || (panel.Scheme != "https" && !(panel.Scheme == "http" && isLoopback(panel.Hostname()))) {
		return fmt.Errorf("panel must be an https address, or http on this computer for tests")
	}
	if panel.RawQuery != "" || panel.Fragment != "" || strings.Trim(panel.Path, "/") != "" {
		return fmt.Errorf("panel must have no path")
	}
	if !signedgrant.IsNodeID(c.Node) {
		return fmt.Errorf("node must be a MeshCentral node id such as node//<id>")
	}
	origin, err := url.Parse(c.Origin)
	if err != nil || origin.Scheme != "https" || origin.Scheme+"://"+origin.Host != c.Origin {
		return fmt.Errorf("origin must be an https origin with no path")
	}
	host := origin.Hostname()
	if c.RPID == "" || (host != c.RPID && !strings.HasSuffix(host, "."+c.RPID)) {
		return fmt.Errorf("rpId must be the origin host or one of its parent domains")
	}
	if len(c.RootKeys) == 0 {
		return fmt.Errorf("rootKeys must list at least one key")
	}
	if c.WindowSeconds < 60 || c.WindowSeconds > 4*3600 {
		return fmt.Errorf("windowSeconds must be between 60 and 14400")
	}
	return nil
}
