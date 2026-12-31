package main

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

var sessionKeys = []string{"DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_CURRENT_DESKTOP", "DBUS_SESSION_BUS_ADDRESS", "PATH", "TERMINAL"}

type surface struct {
	tool     string
	terminal []string
	env      []string
}

func parseEnviron(data []byte) map[string]string {
	values := map[string]string{}
	for _, entry := range bytes.Split(data, []byte{0}) {
		if name, value, found := strings.Cut(string(entry), "="); found {
			values[name] = value
		}
	}
	return values
}

func processesOf(proc string, uid int) []string {
	entries, err := os.ReadDir(proc)
	if err != nil {
		return nil
	}
	var pids []int
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid == os.Getpid() {
			continue
		}
		info, err := os.Stat(filepath.Join(proc, entry.Name()))
		if err == nil && ownedBy(info, uid) {
			pids = append(pids, pid)
		}
	}
	sort.Sort(sort.Reverse(sort.IntSlice(pids)))
	names := make([]string, 0, len(pids))
	for _, pid := range pids {
		names = append(names, strconv.Itoa(pid))
	}
	return names
}

func graphicalEnviron(proc string, pids []string) map[string]string {
	for _, pid := range pids {
		data, err := os.ReadFile(filepath.Join(proc, pid, "environ"))
		if err != nil {
			continue
		}
		values := parseEnviron(data)
		if values["DISPLAY"] != "" || values["WAYLAND_DISPLAY"] != "" {
			return values
		}
	}
	return nil
}

func mergedEnv(base []string, session map[string]string) []string {
	merged := append([]string{}, base...)
	for _, name := range sessionKeys {
		if value := session[name]; value != "" {
			merged = append(merged, name+"="+value)
		}
	}
	return merged
}

func lookUp(env []string) func(string) string {
	path := ""
	for _, entry := range env {
		if value, found := strings.CutPrefix(entry, "PATH="); found {
			path = value
		}
	}
	return func(name string) string {
		for _, folder := range filepath.SplitList(path) {
			candidate := filepath.Join(folder, name)
			if info, err := os.Stat(candidate); err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
				return candidate
			}
		}
		return ""
	}
}

func currentSurface() surface {
	session := graphicalEnviron("/proc", processesOf("/proc", os.Getuid()))
	env := mergedEnv(os.Environ(), session)
	if session == nil && os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "" {
		return surface{env: env}
	}
	find := lookUp(env)
	present := func(name string) bool { return find(name) != "" }
	return surface{tool: chooseTool(session["XDG_CURRENT_DESKTOP"], present), terminal: chooseTerminal(session["TERMINAL"], present), env: env}
}

func (s surface) canAsk() bool {
	return s.tool != "" || s.terminal != nil
}

func (s surface) command(ctx context.Context, args []string) *exec.Cmd {
	command := exec.CommandContext(ctx, args[0], args[1:]...)
	command.Env = s.env
	return command
}
