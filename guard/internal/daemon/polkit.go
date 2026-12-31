package daemon

import (
	"bytes"
	"errors"
	"strconv"
	"strings"
)

type PolkitAnswer struct {
	Authorized bool
	Challenge  bool
	Details    map[string]string
}

func PreflightProblem(answer PolkitAnswer) string {
	if answer.Authorized {
		return "polkit allows this action without asking the person, so a rule on this computer must be removed"
	}
	if !answer.Challenge {
		return "polkit does not offer the unlock to this session"
	}
	return ""
}

func NoAgentAnswered(answer PolkitAnswer) bool {
	return !answer.Authorized && answer.Challenge
}

func VerdictOf(answer PolkitAnswer) ApprovalResult {
	switch {
	case answer.Authorized:
		return ApprovalResult{Verdict: ApprovalGranted}
	case answer.Challenge:
		return ApprovalResult{Verdict: ApprovalUnavailable, Reason: "this session has no polkit authentication agent"}
	default:
		return ApprovalResult{Verdict: ApprovalDismissed}
	}
}

func parseStartTime(stat []byte) (uint64, error) {
	end := bytes.LastIndexByte(stat, ')')
	if end < 0 {
		return 0, errors.New("the process status has no name field")
	}
	fields := strings.Fields(string(stat[end+1:]))
	if len(fields) < 20 {
		return 0, errors.New("the process status is too short")
	}
	return strconv.ParseUint(fields[19], 10, 64)
}

func hasEmptyPassword(shadow []byte, account string) bool {
	for _, line := range strings.Split(string(shadow), "\n") {
		fields := strings.Split(line, ":")
		if len(fields) > 1 && fields[0] == account {
			return fields[1] == ""
		}
	}
	return false
}
