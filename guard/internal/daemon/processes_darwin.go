//go:build darwin

package daemon

/*
#include <libproc.h>
*/
import "C"

import (
	"errors"
	"unsafe"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/meshagent"
)

func MacProcesses() ([]meshagent.Process, error) {
	count := C.proc_listallpids(nil, 0)
	if count <= 0 {
		return nil, errors.New("the process list is empty")
	}
	pids := make([]C.int, int(count)+128)
	count = C.proc_listallpids(unsafe.Pointer(&pids[0]), C.int(len(pids))*C.int(unsafe.Sizeof(pids[0])))
	if count <= 0 {
		return nil, errors.New("the process list is empty")
	}
	buffer := make([]C.char, C.PROC_PIDPATHINFO_MAXSIZE)
	processes := make([]meshagent.Process, 0, int(count))
	for _, pid := range pids[:int(count)] {
		length := C.proc_pidpath(pid, unsafe.Pointer(&buffer[0]), C.uint32_t(len(buffer)))
		if length > 0 {
			processes = append(processes, meshagent.Process{PID: int(pid), Path: C.GoStringN(&buffer[0], length)})
		}
	}
	return processes, nil
}
