package pipe

import (
	"errors"
	"net"
	"os"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const bufferSize = 64 * 1024

type Listener struct {
	name      string
	security  *windows.SecurityAttributes
	stop      windows.Handle
	mu        sync.Mutex
	pending   windows.Handle
	accepting bool
	closed    bool
}

type Conn struct {
	file      *os.File
	handle    windows.Handle
	name      string
	connected time.Time
}

type Addr string

func (a Addr) Network() string { return "pipe" }
func (a Addr) String() string  { return string(a) }

func Listen(name, sddl string) (*Listener, error) {
	descriptor, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return nil, err
	}
	stop, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return nil, err
	}
	listener := &Listener{
		name:     name,
		security: &windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: descriptor},
		stop:     stop,
	}
	first, err := listener.instance(true)
	if err != nil {
		windows.CloseHandle(stop)
		return nil, err
	}
	listener.pending = first
	return listener, nil
}

func (l *Listener) instance(first bool) (windows.Handle, error) {
	openMode := uint32(windows.PIPE_ACCESS_DUPLEX | windows.FILE_FLAG_OVERLAPPED)
	if first {
		openMode |= windows.FILE_FLAG_FIRST_PIPE_INSTANCE
	}
	pipeMode := uint32(windows.PIPE_TYPE_BYTE | windows.PIPE_READMODE_BYTE | windows.PIPE_WAIT | windows.PIPE_REJECT_REMOTE_CLIENTS)
	return windows.CreateNamedPipe(windows.StringToUTF16Ptr(l.name), openMode, pipeMode, windows.PIPE_UNLIMITED_INSTANCES, bufferSize, bufferSize, 0, l.security)
}

func (l *Listener) Accept() (net.Conn, error) {
	for {
		l.mu.Lock()
		if l.closed {
			l.mu.Unlock()
			return nil, net.ErrClosed
		}
		handle := l.pending
		l.pending = 0
		if handle == 0 {
			created, err := l.instance(false)
			if err != nil {
				l.mu.Unlock()
				return nil, err
			}
			handle = created
		}
		l.accepting = true
		l.mu.Unlock()
		err := l.connect(handle)
		l.mu.Lock()
		l.accepting = false
		closed := l.closed
		l.mu.Unlock()
		if closed {
			windows.CloseHandle(handle)
			return nil, net.ErrClosed
		}
		if err != nil {
			windows.CloseHandle(handle)
			if errors.Is(err, windows.ERROR_NO_DATA) {
				continue
			}
			return nil, err
		}
		return &Conn{file: os.NewFile(uintptr(handle), l.name), handle: handle, name: l.name, connected: time.Now()}, nil
	}
}

func (l *Listener) connect(handle windows.Handle) error {
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(event)
	overlapped := windows.Overlapped{HEvent: event}
	err = windows.ConnectNamedPipe(handle, &overlapped)
	switch {
	case err == nil, errors.Is(err, windows.ERROR_PIPE_CONNECTED):
		return nil
	case !errors.Is(err, windows.ERROR_IO_PENDING):
		return err
	}
	which, err := windows.WaitForMultipleObjects([]windows.Handle{event, l.stop}, false, windows.INFINITE)
	var transferred uint32
	if err != nil || which != windows.WAIT_OBJECT_0 {
		windows.CancelIoEx(handle, &overlapped)
		windows.GetOverlappedResult(handle, &overlapped, &transferred, true)
		return net.ErrClosed
	}
	return windows.GetOverlappedResult(handle, &overlapped, &transferred, false)
}

func (l *Listener) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return nil
	}
	l.closed = true
	windows.SetEvent(l.stop)
	if !l.accepting && l.pending != 0 {
		windows.CloseHandle(l.pending)
		l.pending = 0
	}
	return nil
}

func (l *Listener) Addr() net.Addr {
	return Addr(l.name)
}

func Dial(name string, timeout time.Duration) (*Conn, error) {
	deadline := time.Now().Add(timeout)
	path := windows.StringToUTF16Ptr(name)
	for {
		handle, err := windows.CreateFile(path, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OVERLAPPED, 0)
		if err == nil {
			return &Conn{file: os.NewFile(uintptr(handle), name), handle: handle, name: name, connected: time.Now()}, nil
		}
		if !errors.Is(err, windows.ERROR_PIPE_BUSY) || time.Now().After(deadline) {
			return nil, err
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func (c *Conn) Handle() windows.Handle               { return c.handle }
func (c *Conn) ConnectedAt() time.Time               { return c.connected }
func (c *Conn) Read(data []byte) (int, error)        { return c.file.Read(data) }
func (c *Conn) Write(data []byte) (int, error)       { return c.file.Write(data) }
func (c *Conn) Close() error                         { return c.file.Close() }
func (c *Conn) LocalAddr() net.Addr                  { return Addr(c.name) }
func (c *Conn) RemoteAddr() net.Addr                 { return Addr(c.name) }
func (c *Conn) SetDeadline(deadline time.Time) error { return c.file.SetDeadline(deadline) }
func (c *Conn) SetReadDeadline(deadline time.Time) error {
	return c.file.SetReadDeadline(deadline)
}
func (c *Conn) SetWriteDeadline(deadline time.Time) error {
	return c.file.SetWriteDeadline(deadline)
}
