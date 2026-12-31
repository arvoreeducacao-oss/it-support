package daemon

import "testing"

func TestThisComputerHasABootThatStaysTheSame(t *testing.T) {
	first := LinuxBootID()
	if first == "" || first != LinuxBootID() {
		t.Fatalf("boot %q", first)
	}
}
