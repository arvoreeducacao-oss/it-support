package daemon

import "testing"

func TestThisComputerHasABootThatStaysTheSame(t *testing.T) {
	first := WindowsBootID()
	if first == "" || first != WindowsBootID() {
		t.Fatalf("boot %q", first)
	}
}
