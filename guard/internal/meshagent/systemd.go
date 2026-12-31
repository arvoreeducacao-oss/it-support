//go:build !windows

package meshagent

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
)

const (
	linuxUnit      = "meshagent.service"
	linuxFallback  = "/usr/local/mesh_services/meshagent/meshagent"
	systemctl      = "/usr/bin/systemctl"
	maxScannedSize = 64 << 20
	maxComm        = 15
)

var (
	execPath   = regexp.MustCompile(`path=([^;]+?) ;`)
	systemUnit = regexp.MustCompile(`^0::/system\.slice/([^/]+\.service)$`)
	namedParts = [][2]string{{"agent", ".ashx"}, {"ILib", "Duktape"}, {"meshService", "Name"}}
)

type executableID struct {
	device uint64
	inode  uint64
	size   int64
	mtime  int64
}

type savedBinary struct {
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

type Systemd struct {
	Unit     string
	Fallback string
	Proc     string
	Saved    string
	Guard    string
	Run      Runner
	Kill     func(pid int) error
	mu       sync.Mutex
	verdicts map[executableID]bool
	binary   savedBinary
	binaryID executableID
	strays   []map[string]any
}

func Linux(savedPath, guardUnit string) *Systemd {
	return &Systemd{
		Unit:     linuxUnit,
		Fallback: linuxFallback,
		Proc:     "/proc",
		Saved:    savedPath,
		Guard:    guardUnit,
		Run:      run,
		Kill:     func(pid int) error { return syscall.Kill(pid, syscall.SIGKILL) },
		verdicts: map[executableID]bool{},
	}
}

func (s *Systemd) systemctl(args ...string) (string, error) {
	return s.Run(systemctl, args...)
}

func (s *Systemd) show(unit string) map[string]string {
	output, err := s.systemctl("show", unit, "-p", "LoadState", "-p", "ActiveState", "-p", "UnitFileState", "-p", "ExecStart", "-p", "MainPID")
	properties := map[string]string{}
	if err != nil {
		return properties
	}
	for _, line := range strings.Split(output, "\n") {
		if name, value, found := strings.Cut(line, "="); found {
			properties[name] = value
		}
	}
	return properties
}

func executableOfUnit(execStart string) string {
	match := execPath.FindStringSubmatch(execStart)
	if match == nil {
		return ""
	}
	return strings.TrimSpace(match[1])
}

func (s *Systemd) readSaved() savedBinary {
	var saved savedBinary
	if data, err := os.ReadFile(s.Saved); err == nil {
		json.Unmarshal(data, &saved)
	}
	return saved
}

func (s *Systemd) Executable() (string, error) {
	path := executableOfUnit(s.show(s.Unit)["ExecStart"])
	if strings.HasPrefix(path, "/") {
		return path, nil
	}
	reason := fmt.Sprintf("the unit %s gives no executable", s.Unit)
	if saved := s.readSaved(); saved.Path != "" {
		return saved.Path, fmt.Errorf("%s, so the guard uses the saved path", reason)
	}
	return s.Fallback, fmt.Errorf("%s, so the guard uses the default path", reason)
}

func identify(path string) (executableID, os.FileInfo, error) {
	info, err := os.Stat(path)
	if err != nil {
		return executableID{}, nil, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return executableID{}, nil, errors.New("no file identity")
	}
	return executableID{device: uint64(stat.Dev), inode: uint64(stat.Ino), size: info.Size(), mtime: info.ModTime().UnixNano()}, info, nil
}

func digest(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func (s *Systemd) learnBinary() {
	path, err := s.Executable()
	if err != nil {
		if s.binary.Path == "" {
			s.binary = s.readSaved()
		}
		return
	}
	id, _, err := identify(path)
	if err != nil || (id == s.binaryID && s.binary.Path == path) {
		return
	}
	sum, err := digest(path)
	if err != nil {
		return
	}
	s.binary, s.binaryID = savedBinary{Path: path, Size: id.size, SHA256: sum}, id
	s.verdicts = map[executableID]bool{}
	if data, err := json.Marshal(s.binary); err == nil {
		os.WriteFile(s.Saved, data, 0o600)
	}
}

func looksLikeTheAgent(path string) bool {
	file, err := os.Open(path)
	if err != nil {
		return false
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxScannedSize))
	if err != nil {
		return false
	}
	for _, parts := range namedParts {
		if !bytes.Contains(data, []byte(parts[0]+parts[1])) {
			return false
		}
	}
	return true
}

func clipComm(name string) string {
	if len(name) > maxComm {
		return name[:maxComm]
	}
	return name
}

func (s *Systemd) isAgent(pid string) bool {
	exe := filepath.Join(s.Proc, pid, "exe")
	id, info, err := identify(exe)
	if err != nil {
		return false
	}
	if s.binary.Path != "" {
		comm, _ := os.ReadFile(filepath.Join(s.Proc, pid, "comm"))
		if strings.TrimSpace(string(comm)) == clipComm(filepath.Base(s.binary.Path)) {
			return true
		}
	}
	if id == s.binaryID {
		return true
	}
	verdict, known := s.verdicts[id]
	if known {
		return verdict
	}
	if info.Size() == s.binary.Size {
		if sum, err := digest(exe); err == nil && sum == s.binary.SHA256 {
			verdict = true
		}
	}
	if !verdict && info.Size() <= maxScannedSize {
		verdict = looksLikeTheAgent(exe)
	}
	s.verdicts[id] = verdict
	return verdict
}

func (s *Systemd) unitLedBy(pid string) string {
	data, err := os.ReadFile(filepath.Join(s.Proc, pid, "cgroup"))
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(data), "\n") {
		match := systemUnit.FindStringSubmatch(line)
		if match != nil && match[1] != s.Guard && s.show(match[1])["MainPID"] == pid {
			return match[1]
		}
	}
	return ""
}

func (s *Systemd) Strays() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.learnBinary()
	entries, err := os.ReadDir(s.Proc)
	if err != nil {
		return nil
	}
	self := strconv.Itoa(os.Getpid())
	var pids []string
	for _, entry := range entries {
		name := entry.Name()
		if _, err := strconv.Atoi(name); err != nil || name == self {
			continue
		}
		if s.isAgent(name) {
			pids = append(pids, name)
		}
	}
	return pids
}

func (s *Systemd) stopUnit(unit string) (bool, error) {
	properties := s.show(unit)
	if properties["LoadState"] == "" || properties["LoadState"] == "not-found" {
		return false, nil
	}
	changed := false
	var problems []error
	switch properties["UnitFileState"] {
	case "enabled":
		_, err := s.systemctl("disable", unit)
		problems = append(problems, err)
		changed = true
	case "enabled-runtime":
		_, err := s.systemctl("disable", "--runtime", unit)
		problems = append(problems, err)
		changed = true
	}
	switch properties["ActiveState"] {
	case "inactive", "failed", "":
	default:
		_, err := s.systemctl("stop", "--no-block", unit)
		problems = append(problems, err)
		s.systemctl("kill", "--kill-who=all", "--signal=SIGKILL", unit)
		changed = true
	}
	return changed, errors.Join(problems...)
}

func (s *Systemd) DisableAutostart() error {
	if s.show(s.Unit)["UnitFileState"] != "enabled" {
		return nil
	}
	_, err := s.systemctl("disable", s.Unit)
	return err
}

func (s *Systemd) killStrays() (bool, error) {
	killed := false
	var problems []error
	for _, pid := range s.Strays() {
		if unit := s.unitLedBy(pid); unit != "" {
			_, err := s.stopUnit(unit)
			problems = append(problems, err)
		}
		number, _ := strconv.Atoi(pid)
		description := s.describe(pid)
		err := s.Kill(number)
		if err != nil && !errors.Is(err, syscall.ESRCH) {
			problems = append(problems, fmt.Errorf("process %s: %w", pid, err))
			continue
		}
		s.strays = append(s.strays, description)
		killed = true
	}
	return killed, errors.Join(problems...)
}

func (s *Systemd) describe(pid string) map[string]any {
	description := map[string]any{"pid": pid}
	if executable, err := os.Readlink(filepath.Join(s.Proc, pid, "exe")); err == nil {
		description["executable"] = executable
	}
	if info, err := os.Stat(filepath.Join(s.Proc, pid)); err == nil {
		if stat, ok := info.Sys().(*syscall.Stat_t); ok {
			description["uid"] = stat.Uid
		}
	}
	return description
}

func (s *Systemd) TakeStrays() []map[string]any {
	taken := s.strays
	s.strays = nil
	return taken
}

func (s *Systemd) Close() (bool, error) {
	stopped, stopErr := s.stopUnit(s.Unit)
	killed, killErr := s.killStrays()
	return stopped || killed, errors.Join(stopErr, killErr)
}

func (s *Systemd) Open() error {
	state := s.show(s.Unit)["ActiveState"]
	if state != "active" {
		if _, err := s.killStrays(); err != nil {
			return err
		}
	}
	if _, err := s.systemctl("enable", s.Unit); err != nil {
		return err
	}
	_, err := s.systemctl("start", s.Unit)
	return err
}

func (s *Systemd) Restore() error {
	if _, err := s.systemctl("enable", s.Unit); err != nil {
		return err
	}
	_, err := s.systemctl("start", s.Unit)
	return err
}

func (s *Systemd) IdentityFile() string {
	executable, _ := s.Executable()
	return identityFileOf(executable)
}

func (s *Systemd) KeepIdentityPrivate(savedPath string) (bool, error) {
	return keepPrivate(s.IdentityFile(), savedPath)
}
