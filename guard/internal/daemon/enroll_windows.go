package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	noWindowsHelloExit = 4
	maxEnrollOutput    = 64 * 1024
	enrollOutputPoll   = 50 * time.Millisecond
	enrollOutputGrace  = time.Second
)

var peekNamedPipe = windows.NewLazySystemDLL("kernel32.dll").NewProc("PeekNamedPipe")

var ErrNoWindowsHello = SetupNeeded{Reason: "this computer has no Windows Hello, so nobody can approve access on it", Setup: "windows-hello"}

func describeWindowsEnrollFailure(code uint32, output []byte) error {
	if code == noWindowsHelloExit {
		return ErrNoWindowsHello
	}
	problem := strings.TrimSpace(string(output))
	if len(problem) > 300 {
		problem = problem[:300]
	}
	return fmt.Errorf("the helper could not create the approval key: exit %d: %s", code, problem)
}

func available(reader windows.Handle) (uint32, error) {
	var count uint32
	result, _, err := peekNamedPipe.Call(uintptr(reader), 0, 0, 0, uintptr(unsafe.Pointer(&count)), 0)
	if result == 0 {
		return 0, err
	}
	return count, nil
}

func readEnrollOutput(ctx context.Context, reader windows.Handle, exited <-chan struct{}) []byte {
	var data []byte
	var finishedAt time.Time
	for len(data) < maxEnrollOutput {
		count, err := available(reader)
		if err != nil {
			return data
		}
		if count > 0 {
			chunk := make([]byte, min(int(count), maxEnrollOutput-len(data)))
			var read uint32
			if windows.ReadFile(reader, chunk, &read, nil) != nil {
				return data
			}
			data = append(data, chunk[:read]...)
			continue
		}
		select {
		case <-ctx.Done():
			return data
		case <-exited:
			if finishedAt.IsZero() {
				finishedAt = time.Now()
			}
			if time.Since(finishedAt) >= enrollOutputGrace {
				return data
			}
		default:
		}
		time.Sleep(enrollOutputPoll)
	}
	return data
}

func WindowsEnroller(helperExecutable string) Enroller {
	return func(ctx context.Context, person Peer) (ApprovalKey, error) {
		var token windows.Token
		if err := windows.WTSQueryUserToken(person.Session, &token); err != nil {
			return ApprovalKey{}, fmt.Errorf("nobody is logged in to session %d: %w", person.Session, err)
		}
		defer token.Close()
		user, err := token.GetTokenUser()
		if err != nil {
			return ApprovalKey{}, err
		}
		if user.User.Sid.String() != person.Account {
			return ApprovalKey{}, fmt.Errorf("session %d no longer belongs to %s", person.Session, person.User)
		}
		inheritable := windows.SecurityAttributes{InheritHandle: 1}
		inheritable.Length = uint32(unsafe.Sizeof(inheritable))
		var reader, writer windows.Handle
		if err := windows.CreatePipe(&reader, &writer, &inheritable, 0); err != nil {
			return ApprovalKey{}, err
		}
		windows.SetHandleInformation(reader, windows.HANDLE_FLAG_INHERIT, 0)
		defer windows.CloseHandle(reader)
		process, _, err := launchAsPerson(token, helperExecutable, []string{"--enroll"}, writer)
		windows.CloseHandle(writer)
		if err != nil {
			return ApprovalKey{}, err
		}
		defer windows.CloseHandle(process)
		exited := make(chan struct{})
		go func() {
			windows.WaitForSingleObject(process, windows.INFINITE)
			close(exited)
		}()
		data := readEnrollOutput(ctx, reader, exited)
		if ctx.Err() != nil {
			windows.TerminateProcess(process, 1)
		}
		<-exited
		var code uint32
		if err := windows.GetExitCodeProcess(process, &code); err != nil {
			return ApprovalKey{}, err
		}
		if code != 0 {
			return ApprovalKey{}, describeWindowsEnrollFailure(code, data)
		}
		var key ApprovalKey
		if err := json.Unmarshal(bytes.TrimSpace(data), &key); err != nil {
			return ApprovalKey{}, fmt.Errorf("the helper did not print an approval key")
		}
		if key.Algorithm != AlgorithmWindowsHello {
			return ApprovalKey{}, fmt.Errorf("the helper printed a key of another kind")
		}
		return key, nil
	}
}
