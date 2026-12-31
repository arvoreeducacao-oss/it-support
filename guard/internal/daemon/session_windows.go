package daemon

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	helperObjectSecurity = "D:P(A;;GA;;;SY)(A;;;;;OW)"
	helperIntegrity      = "S-1-16-8196"
	diagnosticsOff       = "DOTNET_EnableDiagnostics=0"
)

var machineVariables = []string{
	"ALLUSERSPROFILE", "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432", "ComSpec", "COMPUTERNAME",
	"NUMBER_OF_PROCESSORS", "OS", "Path", "PATHEXT", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "PROCESSOR_LEVEL",
	"PROCESSOR_REVISION", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "PUBLIC", "SystemDrive",
	"SystemRoot", "windir",
}

func helperEnvironment(machine func(string) (string, bool), profile, user, domain string) []string {
	var environment []string
	for _, name := range machineVariables {
		if value, ok := machine(name); ok {
			environment = append(environment, name+"="+value)
		}
	}
	local := filepath.Join(profile, "AppData", "Local")
	temporary := filepath.Join(local, "Temp")
	environment = append(environment,
		"USERPROFILE="+profile,
		"APPDATA="+filepath.Join(profile, "AppData", "Roaming"),
		"LOCALAPPDATA="+local,
		"TEMP="+temporary,
		"TMP="+temporary,
		"USERNAME="+user,
		"USERDOMAIN="+domain,
		diagnosticsOff,
	)
	sort.Slice(environment, func(i, j int) bool { return strings.ToUpper(environment[i]) < strings.ToUpper(environment[j]) })
	return environment
}

func environmentForPerson(token windows.Token) ([]string, error) {
	profile, err := token.GetUserProfileDirectory()
	if err != nil {
		return nil, err
	}
	owner, err := token.GetTokenUser()
	if err != nil {
		return nil, err
	}
	user, domain, _, err := owner.User.Sid.LookupAccount("")
	if err != nil {
		return nil, err
	}
	return helperEnvironment(os.LookupEnv, profile, user, domain), nil
}

func environmentBlock(environment []string) *uint16 {
	var block []uint16
	for _, entry := range environment {
		encoded, err := windows.UTF16FromString(entry)
		if err == nil {
			block = append(block, encoded...)
		}
	}
	block = append(block, 0)
	return &block[0]
}

func tokenForHelper(token windows.Token) (windows.Token, error) {
	var helper windows.Token
	if err := windows.DuplicateTokenEx(token, windows.MAXIMUM_ALLOWED, nil, windows.SecurityIdentification, windows.TokenPrimary, &helper); err != nil {
		return 0, err
	}
	integrity, err := windows.StringToSid(helperIntegrity)
	if err != nil {
		helper.Close()
		return 0, err
	}
	label := windows.Tokenmandatorylabel{Label: windows.SIDAndAttributes{Sid: integrity, Attributes: windows.SE_GROUP_INTEGRITY}}
	if err := windows.SetTokenInformation(helper, windows.TokenIntegrityLevel, (*byte)(unsafe.Pointer(&label)), label.Size()); err != nil {
		helper.Close()
		return 0, err
	}
	return helper, nil
}

func launchAsPerson(token windows.Token, executable string, arguments []string, output windows.Handle) (windows.Handle, uint32, error) {
	descriptor, err := windows.SecurityDescriptorFromString(helperObjectSecurity)
	if err != nil {
		return 0, 0, err
	}
	helperToken, err := tokenForHelper(token)
	if err != nil {
		return 0, 0, err
	}
	defer helperToken.Close()
	environment, err := environmentForPerson(helperToken)
	if err != nil {
		return 0, 0, err
	}
	objectSecurity := windows.SecurityAttributes{SecurityDescriptor: descriptor}
	objectSecurity.Length = uint32(unsafe.Sizeof(objectSecurity))
	commandLine := windows.ComposeCommandLine(append([]string{executable}, arguments...))
	startup := windows.StartupInfoEx{StartupInfo: windows.StartupInfo{Desktop: windows.StringToUTF16Ptr(`winsta0\default`)}}
	startup.Cb = uint32(unsafe.Sizeof(startup))
	flags := uint32(windows.CREATE_UNICODE_ENVIRONMENT)
	inherit := false
	attributes, err := windows.NewProcThreadAttributeList(1)
	if err != nil {
		return 0, 0, err
	}
	defer attributes.Delete()
	handles := []windows.Handle{output}
	if output != 0 {
		if err := attributes.Update(windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, unsafe.Pointer(&handles[0]), unsafe.Sizeof(handles[0])); err != nil {
			return 0, 0, err
		}
		startup.ProcThreadAttributeList = attributes.List()
		flags |= windows.EXTENDED_STARTUPINFO_PRESENT
		startup.Flags |= windows.STARTF_USESTDHANDLES
		startup.StdOutput, startup.StdErr = output, output
		inherit = true
	}
	var info windows.ProcessInformation
	err = windows.CreateProcessAsUser(
		helperToken,
		windows.StringToUTF16Ptr(executable),
		windows.StringToUTF16Ptr(commandLine),
		&objectSecurity, &objectSecurity, inherit, flags,
		environmentBlock(environment),
		windows.StringToUTF16Ptr(filepath.Dir(executable)),
		&startup.StartupInfo, &info,
	)
	if err != nil {
		return 0, 0, err
	}
	windows.CloseHandle(info.Thread)
	return info.Process, info.ProcessId, nil
}
