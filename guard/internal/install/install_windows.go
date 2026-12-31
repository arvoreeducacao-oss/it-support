package install

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/brand"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/config"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/daemon"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/devicekey"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/guardlog"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/meshagent"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/winproc"
)

const (
	renameAttempts     = 15
	renameWait         = time.Second
	ProtectedFolder    = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"
	ProgramFolder      = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)"
	serviceDescription = "Keeps the remote support agent off until the person at this computer allows access."
	serviceStopWait    = 30 * time.Second
)

type Session struct {
	Layout config.Layout
	Agent  meshagent.Service
	Now    func() time.Time
}

func Elevated() bool {
	return windows.GetCurrentProcessToken().IsElevated()
}

func requireElevated() error {
	if !Elevated() {
		return errors.New("run this as SYSTEM or as an administrator")
	}
	return nil
}

func Protect(path string) error {
	return applyFolderSecurity(path, ProtectedFolder)
}

func applyFolderSecurity(path, sddl string) error {
	descriptor, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return err
	}
	dacl, _, err := descriptor.DACL()
	if err != nil {
		return err
	}
	return windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil)
}

func copyFile(source, target string) error {
	in, err := os.Open(source)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

func copyTree(source, target string) error {
	return filepath.WalkDir(source, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		relative, err := filepath.Rel(source, path)
		if err != nil {
			return err
		}
		destination := filepath.Join(target, relative)
		if entry.IsDir() {
			return os.MkdirAll(destination, 0o755)
		}
		if !entry.Type().IsRegular() {
			return fmt.Errorf("%s is not a regular file", path)
		}
		return copyFile(path, destination)
	})
}

func randomSuffix() string {
	random := make([]byte, 6)
	rand.Read(random)
	return hex.EncodeToString(random)
}

func removeTree(dir string) error {
	if err := os.RemoveAll(dir); err == nil {
		return nil
	}
	filepath.WalkDir(dir, func(path string, entry os.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return nil
		}
		if os.Remove(path) == nil {
			return nil
		}
		parked := filepath.Join(os.TempDir(), brand.Slug()+"-"+randomSuffix()+"-"+entry.Name())
		if os.Rename(path, parked) == nil {
			windows.MoveFileEx(windows.StringToUTF16Ptr(parked), nil, windows.MOVEFILE_DELAY_UNTIL_REBOOT)
		}
		return nil
	})
	return os.RemoveAll(dir)
}

func createProtected(path string) error {
	descriptor, err := windows.SecurityDescriptorFromString(ProtectedFolder)
	if err != nil {
		return err
	}
	attributes := windows.SecurityAttributes{SecurityDescriptor: descriptor}
	attributes.Length = uint32(unsafe.Sizeof(attributes))
	return windows.CreateDirectory(windows.StringToUTF16Ptr(path), &attributes)
}

func isReparsePoint(path string) bool {
	info, err := os.Lstat(path)
	if err != nil {
		return true
	}
	attributes, ok := info.Sys().(*syscall.Win32FileAttributeData)
	return !ok || attributes.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0
}

func removeUntrusted(dir string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var removed []string
	for _, entry := range entries {
		path := filepath.Join(dir, entry.Name())
		if !isReparsePoint(path) && config.RequireRootOwned(path) == nil {
			if !entry.IsDir() {
				continue
			}
			inside, err := removeUntrusted(path)
			for _, name := range inside {
				removed = append(removed, filepath.Join(entry.Name(), name))
			}
			if err != nil {
				return removed, err
			}
			continue
		}
		if err := os.RemoveAll(path); err != nil {
			return removed, fmt.Errorf("%s does not belong to SYSTEM and could not be removed: %w", path, err)
		}
		removed = append(removed, entry.Name())
	}
	return removed, nil
}

func checkSource(paths ...string) error {
	for _, root := range paths {
		err := filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if entry.Type()&os.ModeSymlink != 0 {
				return fmt.Errorf("%s is a link", path)
			}
			return config.RequireRootOwned(path)
		})
		if err != nil {
			return fmt.Errorf("the extracted package is not safe to copy: %w", err)
		}
	}
	return nil
}

func renameWhenFree(from, to string) error {
	var err error
	for attempt := 0; attempt < renameAttempts; attempt++ {
		if err = os.Rename(from, to); err == nil {
			return nil
		}
		time.Sleep(renameWait)
	}
	return err
}

func (s Session) placeFiles() error {
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	if winproc.SamePath(executable, s.Layout.BinaryPath) {
		return nil
	}
	source := filepath.Dir(executable)
	helper := filepath.Join(source, filepath.Base(s.Layout.HelperBundle))
	if err := checkSource(source, executable, helper); err != nil {
		return err
	}
	staging := s.Layout.ProgramDir + ".installing-" + randomSuffix()
	if err := createProtected(staging); err != nil {
		return err
	}
	defer os.RemoveAll(staging)
	if err := copyFile(executable, filepath.Join(staging, filepath.Base(s.Layout.BinaryPath))); err != nil {
		return err
	}
	if err := copyTree(helper, filepath.Join(staging, filepath.Base(s.Layout.HelperBundle))); err != nil {
		return err
	}
	if err := checkSource(staging); err != nil {
		return err
	}
	if err := applyFolderSecurity(staging, ProgramFolder); err != nil {
		return err
	}
	retired := s.Layout.ProgramDir + ".old-" + randomSuffix()
	if _, err := os.Stat(s.Layout.ProgramDir); err == nil {
		if err := renameWhenFree(s.Layout.ProgramDir, retired); err != nil {
			return err
		}
	}
	if err := os.Rename(staging, s.Layout.ProgramDir); err != nil {
		os.Rename(retired, s.Layout.ProgramDir)
		return err
	}
	return removeTree(retired)
}

func withManager(use func(manager *mgr.Mgr) error) error {
	manager, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer manager.Disconnect()
	return use(manager)
}

func stopService(service *mgr.Service) error {
	status, err := service.Query()
	if err != nil {
		return err
	}
	if status.State == svc.Stopped {
		return nil
	}
	if _, err := service.Control(svc.Stop); err != nil && !errors.Is(err, windows.ERROR_SERVICE_NOT_ACTIVE) {
		return err
	}
	deadline := time.Now().Add(serviceStopWait)
	for time.Now().Before(deadline) {
		if status, err := service.Query(); err == nil && status.State == svc.Stopped {
			return nil
		}
		time.Sleep(250 * time.Millisecond)
	}
	return fmt.Errorf("the %s service did not stop", service.Name)
}

func (s Session) stopGuard() error {
	return withManager(func(manager *mgr.Mgr) error {
		service, err := manager.OpenService(s.Layout.DaemonLabel)
		if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
			return nil
		}
		if err != nil {
			return err
		}
		defer service.Close()
		return stopService(service)
	})
}

func (s Session) registerGuard() error {
	return withManager(func(manager *mgr.Mgr) error {
		command := windows.ComposeCommandLine([]string{s.Layout.BinaryPath, "run"})
		service, err := manager.OpenService(s.Layout.DaemonLabel)
		switch {
		case errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST):
			service, err = manager.CreateService(s.Layout.DaemonLabel, s.Layout.BinaryPath, mgr.Config{
				StartType:   mgr.StartAutomatic,
				DisplayName: brand.Name,
				Description: serviceDescription,
			}, "run")
			if err != nil {
				return err
			}
		case err != nil:
			return err
		default:
			if err := windows.ChangeServiceConfig(service.Handle, windows.SERVICE_WIN32_OWN_PROCESS, mgr.StartAutomatic, windows.SERVICE_ERROR_NORMAL, windows.StringToUTF16Ptr(command), nil, nil, nil, windows.StringToUTF16Ptr("LocalSystem"), nil, windows.StringToUTF16Ptr(brand.Name)); err != nil {
				service.Close()
				return err
			}
		}
		defer service.Close()
		restart := mgr.RecoveryAction{Type: mgr.ServiceRestart, Delay: 5 * time.Second}
		if err := service.SetRecoveryActions([]mgr.RecoveryAction{restart, restart, restart}, 3600); err != nil {
			return err
		}
		if err := service.SetRecoveryActionsOnNonCrashFailures(true); err != nil {
			return err
		}
		if err := service.Start(); err != nil && !errors.Is(err, windows.ERROR_SERVICE_ALREADY_RUNNING) {
			return err
		}
		return nil
	})
}

func (s Session) Install(out io.Writer) error {
	if err := requireElevated(); err != nil {
		return err
	}
	if err := config.RequireRootOwned(s.Layout.Dir); err != nil {
		return err
	}
	if err := Protect(s.Layout.Dir); err != nil {
		return err
	}
	removed, err := removeUntrusted(s.Layout.Dir)
	if err != nil {
		return err
	}
	if err := s.stopGuard(); err != nil {
		return err
	}
	if err := s.killHelpers(); err != nil {
		return err
	}
	if err := s.placeFiles(); err != nil {
		return err
	}
	for _, path := range []string{s.Layout.Dir, s.Layout.ConfigPath, s.Layout.ProgramDir, s.Layout.BinaryPath, s.Layout.HelperExecutable} {
		if err := config.RequireRootOwned(path); err != nil {
			return err
		}
	}
	if _, err := config.Load(s.Layout.ConfigPath); err != nil {
		return err
	}
	log, err := guardlog.Open(s.Layout.LogPath)
	if err != nil {
		return err
	}
	defer log.Close()
	key, created, err := devicekey.LoadOrCreate(s.Layout.DeviceKeyPath)
	if err != nil {
		return err
	}
	if err := config.RequireRootOwned(s.Layout.DeviceKeyPath); err != nil {
		return err
	}
	line, err := KeyLine(&key.PublicKey)
	if err != nil {
		return err
	}
	if err := daemon.WriteJSON(s.Layout.InstalledPath, daemon.Installed{InstalledAt: s.Now().Unix()}); err != nil {
		return err
	}
	if err := s.Agent.DisableAutostart(); err != nil {
		return err
	}
	identityPrivate, identityErr := s.Agent.KeepIdentityPrivate(s.Layout.AgentIdentity)
	if err := s.registerGuard(); err != nil {
		return err
	}
	fields := guardlog.Fields{"newKey": created, "agentStopsAt": s.Now().Add(daemon.InstallGrace).Unix()}
	if len(removed) > 0 {
		fields["removed"] = removed
	}
	fields["agentIdentityLocked"] = identityPrivate
	if identityErr != nil {
		fields["agentIdentityError"] = identityErr.Error()
	}
	log.Write("install", fields)
	fmt.Fprintln(out, line)
	return nil
}

func (s Session) removeGuard() error {
	return withManager(func(manager *mgr.Mgr) error {
		service, err := manager.OpenService(s.Layout.DaemonLabel)
		if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
			return nil
		}
		if err != nil {
			return err
		}
		defer service.Close()
		stopErr := stopService(service)
		if err := service.Delete(); err != nil {
			return err
		}
		return stopErr
	})
}

func (s Session) killHelpers() error {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(snapshot)
	entry := windows.ProcessEntry32{Size: uint32(unsafe.Sizeof(windows.ProcessEntry32{}))}
	for err = windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		if !strings.EqualFold(windows.UTF16ToString(entry.ExeFile[:]), filepath.Base(s.Layout.HelperExecutable)) {
			continue
		}
		process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_TERMINATE|windows.SYNCHRONIZE, false, entry.ProcessID)
		if err != nil {
			continue
		}
		if path, err := winproc.ImagePath(process); err == nil && winproc.SamePath(path, s.Layout.HelperExecutable) {
			windows.TerminateProcess(process, 0)
			windows.WaitForSingleObject(process, 5000)
		}
		windows.CloseHandle(process)
	}
	return nil
}

func (s Session) uninstallFromCopy(out io.Writer) error {
	folder := filepath.Join(os.TempDir(), brand.Slug()+"-uninstall-"+randomSuffix())
	if err := createProtected(folder); err != nil {
		return err
	}
	defer removeTree(folder)
	copied := filepath.Join(folder, "guard.exe")
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	if err := copyFile(executable, copied); err != nil {
		return err
	}
	command := exec.Command(copied, "uninstall")
	command.Stdout = out
	command.Stderr = os.Stderr
	err = command.Run()
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return fmt.Errorf("uninstall exited with %d", exit.ExitCode())
	}
	return err
}

func (s Session) Uninstall(out io.Writer) error {
	if err := requireElevated(); err != nil {
		return err
	}
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	if relative, err := filepath.Rel(s.Layout.ProgramDir, executable); err == nil && !strings.HasPrefix(relative, "..") {
		return s.uninstallFromCopy(out)
	}
	var problems []string
	note := func(err error) {
		if err != nil {
			problems = append(problems, err.Error())
		}
	}
	note(s.removeGuard())
	note(s.killHelpers())
	note(s.Agent.Restore())
	note(meshagent.RestoreIdentity(s.Layout.AgentIdentity))
	note(removeTree(s.Layout.ProgramDir))
	logs := filepath.Dir(s.Layout.LogPath)
	if entries, err := os.ReadDir(s.Layout.Dir); err == nil {
		for _, entry := range entries {
			path := filepath.Join(s.Layout.Dir, entry.Name())
			if !winproc.SamePath(path, logs) {
				note(os.RemoveAll(path))
			}
		}
	}
	if log, err := guardlog.Open(s.Layout.LogPath); err == nil {
		log.Write("uninstall", guardlog.Fields{"problems": problems})
		log.Close()
	}
	if len(problems) > 0 {
		return errors.New(strings.Join(problems, "; "))
	}
	return nil
}
