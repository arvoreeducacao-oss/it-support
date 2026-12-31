package daemon

import (
	"fmt"
	"net"
	"runtime"
	"time"

	"golang.org/x/sys/windows"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/winproc"
)

type pipeConn interface {
	Handle() windows.Handle
	ConnectedAt() time.Time
}

type windowsPeer struct {
	Peer
	SID *windows.SID
}

const (
	helloLine     = `{"type":"hello"}`
	helloWait     = 5 * time.Second
	maxHelloBytes = 256
)

var impersonateNamedPipeClient = windows.NewLazySystemDLL("advapi32.dll").NewProc("ImpersonateNamedPipeClient")

func readHello(conn net.Conn) error {
	conn.SetReadDeadline(time.Now().Add(helloWait))
	defer conn.SetReadDeadline(time.Time{})
	line := make([]byte, 0, maxHelloBytes)
	one := make([]byte, 1)
	for len(line) < maxHelloBytes {
		if _, err := conn.Read(one); err != nil {
			return fmt.Errorf("the client did not say hello: %w", err)
		}
		if one[0] == '\n' {
			if string(line) != helloLine {
				return fmt.Errorf("the client's first line is not hello")
			}
			return nil
		}
		line = append(line, one[0])
	}
	return fmt.Errorf("the client's first line is too long")
}

func pipeClientAccount(pipe windows.Handle) (*windows.SID, error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if ok, _, err := impersonateNamedPipeClient.Call(uintptr(pipe)); ok == 0 {
		return nil, err
	}
	var token windows.Token
	err := windows.OpenThreadToken(windows.CurrentThread(), windows.TOKEN_QUERY, true, &token)
	if revertErr := windows.RevertToSelf(); revertErr != nil {
		panic(revertErr)
	}
	if err != nil {
		return nil, err
	}
	defer token.Close()
	user, err := token.GetTokenUser()
	if err != nil {
		return nil, err
	}
	return user.User.Sid.Copy()
}

func WindowsConsoleSession() (uint32, bool) {
	session := windows.WTSGetActiveConsoleSessionId()
	if session == 0xFFFFFFFF {
		return 0, false
	}
	var token windows.Token
	if err := windows.WTSQueryUserToken(session, &token); err != nil {
		return 0, false
	}
	token.Close()
	return session, true
}

func identifyPeer(conn net.Conn, executable string) (windowsPeer, error) {
	pipe, ok := conn.(pipeConn)
	if !ok {
		return windowsPeer{}, fmt.Errorf("not a named pipe")
	}
	connected := pipe.ConnectedAt()
	if err := readHello(conn); err != nil {
		return windowsPeer{}, err
	}
	connectedAs, err := pipeClientAccount(pipe.Handle())
	if err != nil {
		return windowsPeer{}, fmt.Errorf("could not read the account that connected: %w", err)
	}
	var pid uint32
	if err := windows.GetNamedPipeClientProcessId(pipe.Handle(), &pid); err != nil {
		return windowsPeer{}, fmt.Errorf("could not read who connected: %w", err)
	}
	peer := windowsPeer{Peer: Peer{PID: int(pid)}}
	if err := windows.ProcessIdToSessionId(pid, &peer.Session); err != nil {
		return peer, fmt.Errorf("could not read the session of process %d: %w", pid, err)
	}
	process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return peer, fmt.Errorf("could not open process %d: %w", pid, err)
	}
	defer windows.CloseHandle(process)
	var created, exited, kernel, user windows.Filetime
	if err := windows.GetProcessTimes(process, &created, &exited, &kernel, &user); err != nil {
		return peer, fmt.Errorf("could not read when process %d started: %w", pid, err)
	}
	if time.Unix(0, created.Nanoseconds()).After(connected) {
		return peer, fmt.Errorf("process %d started after the connection, so it is not the one that connected", pid)
	}
	path, err := winproc.ImagePath(process)
	if err != nil {
		return peer, fmt.Errorf("could not read the program of process %d: %w", pid, err)
	}
	if !winproc.SamePath(path, executable) {
		return peer, fmt.Errorf("process %d runs %s, not the guard helper", pid, path)
	}
	var token windows.Token
	if err := windows.OpenProcessToken(process, windows.TOKEN_QUERY, &token); err != nil {
		return peer, fmt.Errorf("could not read the account of process %d: %w", pid, err)
	}
	defer token.Close()
	owner, err := token.GetTokenUser()
	if err != nil {
		return peer, err
	}
	peer.SID, err = owner.User.Sid.Copy()
	if err != nil {
		return peer, err
	}
	if !peer.SID.Equals(connectedAs) {
		return peer, fmt.Errorf("process %d runs as another account than the one that connected", pid)
	}
	peer.Account = peer.SID.String()
	peer.User = winproc.AccountName(peer.SID)
	return peer, nil
}
