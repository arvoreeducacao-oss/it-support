package config

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/brand"
)

func valid() Config {
	return Config{
		Panel:         "https://it.example.com",
		Node:          "node//abc$def",
		Origin:        "https://it.example.com",
		RPID:          "it.example.com",
		RootKeys:      []json.RawMessage{json.RawMessage(`{}`)},
		WindowSeconds: 1800,
	}
}

func TestTheProductionConfigIsValid(t *testing.T) {
	if err := valid().Validate(); err != nil {
		t.Fatal(err)
	}
	local := valid()
	local.Panel = "http://127.0.0.1:8787"
	if err := local.Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestConfigMistakesAreRefused(t *testing.T) {
	cases := map[string]func(*Config){
		"panel must be an https":  func(c *Config) { c.Panel = "http://it.example.com" },
		"panel must have no path": func(c *Config) { c.Panel = "https://it.example.com/x" },
		"node must be":            func(c *Config) { c.Node = "abc" },
		"origin must be":          func(c *Config) { c.Origin = "https://it.example.com/" },
		"rpId must be":            func(c *Config) { c.RPID = "example.net" },
		"rootKeys must list":      func(c *Config) { c.RootKeys = nil },
		"windowSeconds must be":   func(c *Config) { c.WindowSeconds = 10 },
	}
	for want, change := range cases {
		cfg := valid()
		change(&cfg)
		if err := cfg.Validate(); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: got %v", want, err)
		}
	}
}

func TestTheLayoutsFollowTheBrandOfTheBuild(t *testing.T) {
	name, id, helper := brand.Name, brand.ID, brand.HelperName
	t.Cleanup(func() { brand.Name, brand.ID, brand.HelperName = name, id, helper })
	brand.Name, brand.ID, brand.HelperName = "Northwind Guard", "com.example.northwind.guard", "Northwind Help"
	mac, windows, linux := MacLayout(), WindowsLayout(), LinuxLayout()
	for _, pair := range [][2]string{
		{mac.Dir, "/Library/Application Support/Northwind Guard"},
		{mac.HelperExecutable, "/Library/Application Support/Northwind Guard/Helper.app/Contents/MacOS/Northwind Help"},
		{mac.LogPath, "/Library/Logs/Northwind Guard/guard.log"},
		{mac.SocketPath, "/var/run/northwind-guard/helper.sock"},
		{mac.HelperPlist, "/Library/LaunchAgents/com.example.northwind.guard.helper.plist"},
		{windows.ProgramDir, `C:\Program Files\Northwind Guard`},
		{windows.SocketPath, `\\.\pipe\northwind-guard-helper`},
		{windows.DaemonLabel, "NorthwindGuard"},
		{linux.Dir, "/var/lib/northwind-guard"},
		{linux.DaemonUnit, "/etc/systemd/system/northwind-guard.service"},
		{linux.PolkitPolicy, "/usr/share/polkit-1/actions/com.example.northwind.guard.policy"},
		{brand.ApprovalKeyName(), "NorthwindGuardApproval"},
	} {
		if pair[0] != pair[1] {
			t.Errorf("got %q, want %q", pair[0], pair[1])
		}
	}
}
