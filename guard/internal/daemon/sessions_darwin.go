//go:build darwin

package daemon

/*
#include <string.h>
#include <utmpx.h>
*/
import "C"

import (
	"os/user"
	"sort"
	"strconv"
)

func MacSessionUIDs() []uint32 {
	seen := map[uint32]bool{}
	if uid, ok := MacConsoleUID(); ok {
		seen[uid] = true
	}
	C.setutxent()
	for entry := C.getutxent(); entry != nil; entry = C.getutxent() {
		line := C.GoStringN(&entry.ut_line[0], C.int(C.strnlen(&entry.ut_line[0], C.size_t(len(entry.ut_line)))))
		if entry.ut_type != C.USER_PROCESS || line != "console" {
			continue
		}
		name := C.GoStringN(&entry.ut_user[0], C.int(C.strnlen(&entry.ut_user[0], C.size_t(len(entry.ut_user)))))
		account, err := user.Lookup(name)
		if err != nil {
			continue
		}
		if uid, err := strconv.ParseUint(account.Uid, 10, 32); err == nil && uid != 0 {
			seen[uint32(uid)] = true
		}
	}
	C.endutxent()
	uids := make([]uint32, 0, len(seen))
	for uid := range seen {
		uids = append(uids, uid)
	}
	sort.Slice(uids, func(i, j int) bool { return uids[i] < uids[j] })
	return uids
}
