package brand

import "strings"

var (
	Name       = "IT Support Guard"
	ID         = "org.example.itsupport.guard"
	Product    = "IT Support"
	HelperName = "IT Support"
	Company    = "IT Support"
	AgentName  = ""
)

func Slug() string {
	return strings.ToLower(strings.ReplaceAll(Name, " ", "-"))
}

func Compact() string {
	return strings.ReplaceAll(Name, " ", "")
}

func HelperID() string {
	return ID + ".helper"
}

func PolkitAction() string {
	return ID + ".approve"
}

func ApprovalKeyName() string {
	return Compact() + "Approval"
}

func WindowsAgentNames() []string {
	names := []string{"MeshAgent.exe"}
	if AgentName != "" {
		names = append(names, AgentName+".exe")
	}
	return names
}
