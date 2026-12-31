package meshagent

import "strings"

func ExecutableOf(command string) string {
	command = strings.TrimSpace(command)
	if rest, quoted := strings.CutPrefix(command, `"`); quoted {
		if end := strings.Index(rest, `"`); end >= 0 {
			return rest[:end]
		}
		return rest
	}
	if end := strings.Index(strings.ToLower(command), ".exe"); end >= 0 {
		return command[:end+4]
	}
	return command
}
