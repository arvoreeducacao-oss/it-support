//go:build darwin

package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
)

const noSecureEnclaveExit = 4

var ErrNoSecureEnclave = errors.New("this Mac has no Secure Enclave, so nobody can approve access on it")

func describeEnrollFailure(err error, stderr string) error {
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == noSecureEnclaveExit {
		return ErrNoSecureEnclave
	}
	problem := strings.TrimSpace(stderr)
	if len(problem) > 300 {
		problem = problem[:300]
	}
	return fmt.Errorf("the helper could not create the approval key: %v: %s", err, problem)
}

func MacEnroller(helperExecutable string) Enroller {
	return func(ctx context.Context, person Peer) (ApprovalKey, error) {
		id := strconv.FormatUint(uint64(person.Session), 10)
		command := exec.CommandContext(ctx, "/bin/launchctl", "asuser", id, "/usr/bin/sudo", "-n", "-u", "#"+id, helperExecutable, "--enroll")
		var stdout, stderr bytes.Buffer
		command.Stdout, command.Stderr = &stdout, &stderr
		if err := command.Run(); err != nil {
			return ApprovalKey{}, describeEnrollFailure(err, stderr.String())
		}
		var key ApprovalKey
		if err := json.Unmarshal(stdout.Bytes(), &key); err != nil {
			return ApprovalKey{}, fmt.Errorf("the helper did not print an approval key")
		}
		return key, nil
	}
}
