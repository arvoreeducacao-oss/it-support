package meshagent

import "testing"

func TestTheAgentExecutableIsReadFromTheServiceCommand(t *testing.T) {
	cases := map[string]string{
		`"C:\Program Files\Mesh Agent\MeshAgent.exe" `:        `C:\Program Files\Mesh Agent\MeshAgent.exe`,
		`"C:\Program Files\Mesh Agent\MeshAgent.exe" -x`:      `C:\Program Files\Mesh Agent\MeshAgent.exe`,
		`C:\Program Files\Mesh Agent\MeshAgent.exe --service`: `C:\Program Files\Mesh Agent\MeshAgent.exe`,
		`C:\Agent\MeshAgent.EXE`:                              `C:\Agent\MeshAgent.EXE`,
	}
	for command, want := range cases {
		if got := ExecutableOf(command); got != want {
			t.Errorf("%q: got %q", command, got)
		}
	}
}
