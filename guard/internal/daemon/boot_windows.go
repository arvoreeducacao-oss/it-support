package daemon

import (
	"strconv"

	"golang.org/x/sys/windows/registry"
)

const bootCounterKey = `SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management\PrefetchParameters`

func WindowsBootID() string {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, bootCounterKey, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer key.Close()
	id, _, err := key.GetIntegerValue("BootId")
	if err != nil {
		return ""
	}
	return strconv.FormatUint(id, 10)
}
