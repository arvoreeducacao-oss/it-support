package daemon

import "testing"

func TestThisComputerHasABootThatStaysTheSame(t *testing.T) {
	first := MacBootID()
	if first == "" || first != MacBootID() {
		t.Fatalf("boot %q", first)
	}
}
