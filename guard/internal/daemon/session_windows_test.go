package daemon

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/winproc"
)

const helperImage = "guard-helper.exe"

const plantedFolder = `C:\Users\Public\planted`

var plantedVariables = map[string]string{
	"DOTNET_STARTUP_HOOKS":      `C:\Users\Public\hook.dll`,
	"CORECLR_ENABLE_PROFILING":  "1",
	"CORECLR_PROFILER":          "{00000000-0000-0000-0000-000000000001}",
	"CORECLR_PROFILER_PATH":     `C:\Users\Public\profiler.dll`,
	"COR_ENABLE_PROFILING":      "1",
	"COMPlus_EnableDiagnostics": "1",
	"SystemRoot":                plantedFolder,
	"windir":                    plantedFolder,
	"CommonProgramFiles":        plantedFolder,
	"Path":                      plantedFolder,
	"GUARD_TEST_CONTROL":        plantedFolder,
}

func TestTheHelpersGetOnlyMachineAndProfileVariables(t *testing.T) {
	machine := map[string]string{"SystemRoot": `C:\Windows`, "Path": `C:\Windows\system32`, "DOTNET_ROOT": `C:\x`, "PSModulePath": `C:\x`}
	got := helperEnvironment(func(name string) (string, bool) {
		value, ok := machine[name]
		return value, ok
	}, `C:\Users\marina`, "marina", "PC")
	want := []string{
		`APPDATA=C:\Users\marina\AppData\Roaming`,
		diagnosticsOff,
		`LOCALAPPDATA=C:\Users\marina\AppData\Local`,
		`Path=C:\Windows\system32`,
		`SystemRoot=C:\Windows`,
		`TEMP=C:\Users\marina\AppData\Local\Temp`,
		`TMP=C:\Users\marina\AppData\Local\Temp`,
		"USERDOMAIN=PC",
		"USERNAME=marina",
		`USERPROFILE=C:\Users\marina`,
	}
	if !slices.Equal(got, want) {
		t.Fatalf("got %q\nwant %q", got, want)
	}
}

func TestAProgramStartedForThePersonIsClosedAndHasNoPlantedVariables(t *testing.T) {
	if !currentUser(t).IsWellKnown(windows.WinLocalSystemSid) {
		t.Skip("needs SYSTEM, like the guard service")
	}
	person, ok := personAtScreen()
	if !ok {
		t.Skip("nobody is signed in on this computer")
	}
	defer person.token.Close()
	environment, err := registry.OpenKey(registry.USERS, person.sid.String()+`\Environment`, registry.SET_VALUE)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { environment.Close() })
	for name, value := range plantedVariables {
		if err := environment.SetStringValue(name, value); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { environment.DeleteValue(name) })
	}
	planted, err := person.token.Environ(false)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(planted, "GUARD_TEST_CONTROL="+plantedFolder) {
		t.Fatalf("the planted variables did not reach the person's environment, so the test proves nothing: %q", planted)
	}
	reached := 0
	for _, entry := range planted {
		if strings.HasSuffix(entry, "="+plantedFolder) {
			reached++
		}
	}
	t.Logf("%d planted values reached an ordinary program of the person", reached)

	folder, err := os.MkdirTemp(`C:\Users\Public`, "guard-test-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(folder)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	program := filepath.Join(folder, "child.exe")
	if err := os.WriteFile(program, data, 0o755); err != nil {
		t.Fatal(err)
	}
	inheritable := windows.SecurityAttributes{InheritHandle: 1}
	inheritable.Length = uint32(unsafe.Sizeof(inheritable))
	var reader, writer windows.Handle
	if err := windows.CreatePipe(&reader, &writer, &inheritable, 0); err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(reader)
	windows.SetHandleInformation(reader, windows.HANDLE_FLAG_INHERIT, 0)
	process, _, err := launchAsPerson(person.token, program, []string{printEnvironmentArgument}, writer)
	windows.CloseHandle(writer)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(process)
	descriptor, err := windows.GetSecurityInfo(process, windows.SE_KERNEL_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	if text := descriptor.String(); !strings.Contains(text, "D:P") || !strings.Contains(text, ";;;SY)") || !strings.Contains(text, ";;;OW)") || strings.Contains(text, person.sid.String()) {
		t.Fatalf("the process is open to others: %s", text)
	}
	exited := make(chan struct{})
	go func() {
		windows.WaitForSingleObject(process, windows.INFINITE)
		close(exited)
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	output := string(readEnrollOutput(ctx, reader, exited))
	if strings.Contains(strings.ToLower(output), strings.ToLower(plantedFolder)) {
		t.Fatalf("a planted value reached the helper:\n%s", output)
	}
	for _, name := range []string{"DOTNET_STARTUP_HOOKS", "CORECLR_", "COR_ENABLE_PROFILING", "COMPLUS_", "GUARD_TEST_CONTROL"} {
		if strings.Contains(strings.ToUpper(output), name) {
			t.Fatalf("%s reached the helper", name)
		}
	}
	systemRoot, _ := os.LookupEnv("SystemRoot")
	for _, want := range []string{diagnosticsOff, "SystemRoot=" + systemRoot} {
		if !strings.Contains(output, want) {
			t.Fatalf("%s is missing from the helper's environment:\n%s", want, output)
		}
	}
}

func helperProcessIDs(t *testing.T) []uint32 {
	t.Helper()
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(snapshot)
	entry := windows.ProcessEntry32{Size: uint32(unsafe.Sizeof(windows.ProcessEntry32{}))}
	var found []uint32
	for err = windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		if strings.EqualFold(windows.UTF16ToString(entry.ExeFile[:]), helperImage) {
			found = append(found, entry.ProcessID)
		}
	}
	return found
}

func threadsOf(t *testing.T, pid uint32) []uint32 {
	t.Helper()
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPTHREAD, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(snapshot)
	entry := windows.ThreadEntry32{Size: uint32(unsafe.Sizeof(windows.ThreadEntry32{}))}
	var found []uint32
	for err = windows.Thread32First(snapshot, &entry); err == nil; err = windows.Thread32Next(snapshot, &entry) {
		if entry.OwnerProcessID == pid {
			found = append(found, entry.ThreadID)
		}
	}
	return found
}

func TestAProgramOfThePersonCannotTouchTheRunningHelper(t *testing.T) {
	if currentUser(t).IsWellKnown(windows.WinLocalSystemSid) || windows.GetCurrentProcessToken().IsElevated() {
		t.Skip("runs as the standard user of the computer, next to the installed guard")
	}
	helpers := helperProcessIDs(t)
	if len(helpers) == 0 {
		t.Skip("no helper is running on this computer")
	}
	processRights := map[string]uint32{
		"PROCESS_DUP_HANDLE":      windows.PROCESS_DUP_HANDLE,
		"PROCESS_VM_WRITE":        windows.PROCESS_VM_WRITE,
		"PROCESS_VM_OPERATION":    windows.PROCESS_VM_OPERATION,
		"PROCESS_VM_READ":         windows.PROCESS_VM_READ,
		"PROCESS_TERMINATE":       windows.PROCESS_TERMINATE,
		"PROCESS_CREATE_THREAD":   windows.PROCESS_CREATE_THREAD,
		"PROCESS_SET_INFORMATION": windows.PROCESS_SET_INFORMATION,
		"PROCESS_SUSPEND_RESUME":  windows.PROCESS_SUSPEND_RESUME,
		"WRITE_DAC":               windows.WRITE_DAC,
		"WRITE_OWNER":             windows.WRITE_OWNER,
		"READ_CONTROL":            windows.READ_CONTROL,
	}
	threadRights := map[string]uint32{
		"THREAD_SET_CONTEXT":     windows.THREAD_SET_CONTEXT,
		"THREAD_GET_CONTEXT":     windows.THREAD_GET_CONTEXT,
		"THREAD_SUSPEND_RESUME":  windows.THREAD_SUSPEND_RESUME,
		"THREAD_TERMINATE":       windows.THREAD_TERMINATE,
		"THREAD_SET_INFORMATION": windows.THREAD_SET_INFORMATION,
		"WRITE_DAC":              windows.WRITE_DAC,
		"WRITE_OWNER":            windows.WRITE_OWNER,
	}
	for _, pid := range helpers {
		for name, right := range processRights {
			if handle, err := windows.OpenProcess(right, false, pid); err == nil {
				windows.CloseHandle(handle)
				t.Errorf("a program of the person opened helper %d with %s", pid, name)
			}
		}
		threads := threadsOf(t, pid)
		if len(threads) == 0 {
			t.Fatalf("helper %d shows no threads", pid)
		}
		for _, thread := range threads {
			for name, right := range threadRights {
				if handle, err := windows.OpenThread(right, false, thread); err == nil {
					windows.CloseHandle(handle)
					t.Errorf("a program of the person opened thread %d of helper %d with %s", thread, pid, name)
				}
			}
		}
		t.Logf("as %s, not elevated: helper %d: %d rights refused on the process, %d rights on each of %d threads", winproc.AccountName(currentUser(t)), pid, len(processRights), len(threadRights), len(threads))
	}
}
