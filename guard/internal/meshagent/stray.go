package meshagent

import (
	"crypto/sha256"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

type Process struct {
	PID  int
	Path string
}

type agentImage struct {
	path   string
	name   string
	size   int64
	digest [sha256.Size]byte
	read   bool
}

func imageDigest(path string) (int64, [sha256.Size]byte, error) {
	var digest [sha256.Size]byte
	file, err := os.Open(path)
	if err != nil {
		return 0, digest, err
	}
	defer file.Close()
	hash := sha256.New()
	size, err := io.Copy(hash, file)
	copy(digest[:], hash.Sum(nil))
	return size, digest, err
}

func readAgentImage(executable string) agentImage {
	image := agentImage{path: executable, name: filepath.Base(executable)}
	size, digest, err := imageDigest(executable)
	if err == nil {
		image.size, image.digest, image.read = size, digest, true
	}
	return image
}

func (a agentImage) runs(path string) bool {
	if path == a.path || filepath.Base(path) == a.name {
		return true
	}
	if !a.read {
		return false
	}
	if info, err := os.Stat(path); err != nil || info.Size() != a.size {
		return false
	}
	_, digest, err := imageDigest(path)
	return err == nil && digest == a.digest
}

func (s Switch) isScreenHelper(process Process, executable string) bool {
	if process.Path != executable {
		return false
	}
	text, err := s.Run("/bin/ps", "-o", "uid=", "-o", "args=", "-p", strconv.Itoa(process.PID))
	if err != nil {
		return false
	}
	owner, command, found := strings.Cut(strings.TrimSpace(text), " ")
	return found && owner != "0" && strings.TrimSpace(command) == executable+" -kvmagent"
}

func (s Switch) killStrays() (bool, error) {
	if s.Processes == nil {
		return false, nil
	}
	processes, err := s.Processes()
	if err != nil {
		return false, err
	}
	executable, _ := s.Executable()
	image := readAgentImage(executable)
	killed := false
	var problems []error
	for _, process := range processes {
		if process.PID == os.Getpid() || !image.runs(process.Path) || s.isScreenHelper(process, executable) {
			continue
		}
		if _, err := s.Run("/bin/kill", "-9", strconv.Itoa(process.PID)); err != nil {
			problems = append(problems, err)
			continue
		}
		killed = true
	}
	return killed, errors.Join(problems...)
}
