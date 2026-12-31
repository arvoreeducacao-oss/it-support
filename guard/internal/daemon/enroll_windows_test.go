package daemon

import (
	"context"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestAComputerWithoutWindowsHelloIsNamedInTheLog(t *testing.T) {
	if err := describeWindowsEnrollFailure(noWindowsHelloExit, []byte("Windows Hello is not set up for this account\n")); err != ErrNoWindowsHello {
		t.Fatalf("got %v", err)
	}
	if err := describeWindowsEnrollFailure(5, []byte("the person cancelled creating the approval key\n")); err == ErrNoWindowsHello || !strings.Contains(err.Error(), "cancelled") {
		t.Fatalf("got %v", err)
	}
}

func TestACopiedWriteHandleDoesNotHoldTheEnrollment(t *testing.T) {
	var reader, writer windows.Handle
	if err := windows.CreatePipe(&reader, &writer, nil, 0); err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(reader)
	defer windows.CloseHandle(writer)
	var written uint32
	if err := windows.WriteFile(writer, []byte(`{"algorithm":"RS256"}`), &written, nil); err != nil {
		t.Fatal(err)
	}
	exited := make(chan struct{})
	close(exited)
	started := time.Now()
	data := readEnrollOutput(context.Background(), reader, exited)
	if string(data) != `{"algorithm":"RS256"}` {
		t.Fatalf("read %q", data)
	}
	if waited := time.Since(started); waited > enrollOutputGrace+2*time.Second {
		t.Fatalf("the read waited %v after the helper exited", waited)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	started = time.Now()
	readEnrollOutput(ctx, reader, make(chan struct{}))
	if waited := time.Since(started); waited > 2*time.Second {
		t.Fatalf("the read ignored the deadline for %v", waited)
	}
}
