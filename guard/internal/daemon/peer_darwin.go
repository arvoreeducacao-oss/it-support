//go:build darwin

package daemon

/*
#cgo LDFLAGS: -framework Security -framework CoreFoundation -lbsm
#include <sys/socket.h>
#include <sys/un.h>
#include <bsm/libbsm.h>
#include <Security/Security.h>
#include <stdlib.h>
#include <string.h>

static int guard_peer_token(int fd, audit_token_t *token) {
	socklen_t size = sizeof(*token);
	return getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, token, &size);
}

static uid_t guard_token_euid(audit_token_t *token) {
	return audit_token_to_euid(*token);
}

static pid_t guard_token_pid(audit_token_t *token) {
	return audit_token_to_pid(*token);
}

static int guard_requirement(const char *text, SecRequirementRef *requirement) {
	*requirement = NULL;
	if (text == NULL || text[0] == 0) return 0;
	CFStringRef string = CFStringCreateWithCString(NULL, text, kCFStringEncodingUTF8);
	if (string == NULL) return -1;
	OSStatus status = SecRequirementCreateWithString(string, kSecCSDefaultFlags, requirement);
	CFRelease(string);
	return status == errSecSuccess ? 0 : -1;
}

static int guard_static_check(const char *path, const char *requirementText) {
	SecRequirementRef requirement = NULL;
	if (guard_requirement(requirementText, &requirement) != 0) return -7;
	CFURLRef url = CFURLCreateFromFileSystemRepresentation(NULL, (const UInt8 *)path, strlen(path), true);
	if (url == NULL) {
		if (requirement) CFRelease(requirement);
		return -1;
	}
	SecStaticCodeRef code = NULL;
	OSStatus status = SecStaticCodeCreateWithPath(url, kSecCSDefaultFlags, &code);
	CFRelease(url);
	if (status != errSecSuccess) {
		if (requirement) CFRelease(requirement);
		return -2;
	}
	status = SecStaticCodeCheckValidity(code, kSecCSCheckAllArchitectures | kSecCSStrictValidate, requirement);
	CFRelease(code);
	if (requirement) CFRelease(requirement);
	return status == errSecSuccess ? 0 : -3;
}

static int guard_peer_code_path(audit_token_t *token, const char *requirementText, char *path, int size) {
	SecRequirementRef requirement = NULL;
	if (guard_requirement(requirementText, &requirement) != 0) return -7;
	CFDataRef data = CFDataCreate(NULL, (const UInt8 *)token, sizeof(*token));
	if (data == NULL) {
		if (requirement) CFRelease(requirement);
		return -1;
	}
	const void *keys[] = { kSecGuestAttributeAudit };
	const void *values[] = { data };
	CFDictionaryRef attributes = CFDictionaryCreate(NULL, keys, values, 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
	CFRelease(data);
	if (attributes == NULL) {
		if (requirement) CFRelease(requirement);
		return -1;
	}
	SecCodeRef code = NULL;
	OSStatus status = SecCodeCopyGuestWithAttributes(NULL, attributes, kSecCSDefaultFlags, &code);
	CFRelease(attributes);
	if (status != errSecSuccess) {
		if (requirement) CFRelease(requirement);
		return -2;
	}
	status = SecCodeCheckValidity(code, kSecCSDefaultFlags, requirement);
	if (requirement) CFRelease(requirement);
	if (status != errSecSuccess) {
		CFRelease(code);
		return -3;
	}
	SecStaticCodeRef staticCode = NULL;
	status = SecCodeCopyStaticCode(code, kSecCSDefaultFlags, &staticCode);
	CFRelease(code);
	if (status != errSecSuccess) return -4;
	CFURLRef url = NULL;
	status = SecCodeCopyPath(staticCode, kSecCSDefaultFlags, &url);
	CFRelease(staticCode);
	if (status != errSecSuccess) return -5;
	Boolean converted = CFURLGetFileSystemRepresentation(url, true, (UInt8 *)path, size);
	CFRelease(url);
	return converted ? 0 : -6;
}
*/
import "C"

import (
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

func CheckCodeRequirement(path, requirement string) error {
	cPath, cRequirement := C.CString(path), C.CString(requirement)
	defer C.free(unsafe.Pointer(cPath))
	defer C.free(unsafe.Pointer(cRequirement))
	if result := C.guard_static_check(cPath, cRequirement); result != 0 {
		return fmt.Errorf("%s does not satisfy the guard's code requirement (%d)", path, int(result))
	}
	return nil
}

func MacPeerVerifier(bundle, requirement string) PeerVerifier {
	return func(conn net.Conn) (Peer, error) {
		unix, ok := conn.(*net.UnixConn)
		if !ok {
			return Peer{}, fmt.Errorf("not a local socket")
		}
		raw, err := unix.SyscallConn()
		if err != nil {
			return Peer{}, err
		}
		var token C.audit_token_t
		var status C.int
		if err := raw.Control(func(fd uintptr) { status = C.guard_peer_token(C.int(fd), &token) }); err != nil || status != 0 {
			return Peer{}, fmt.Errorf("could not read who connected")
		}
		uid := uint32(C.guard_token_euid(&token))
		peer := Peer{Session: uid, Account: strconv.FormatUint(uint64(uid), 10), PID: int(C.guard_token_pid(&token)), User: usernameOf(uid)}
		path := make([]byte, 4096)
		cRequirement := C.CString(requirement)
		defer C.free(unsafe.Pointer(cRequirement))
		if result := C.guard_peer_code_path(&token, cRequirement, (*C.char)(unsafe.Pointer(&path[0])), C.int(len(path))); result != 0 {
			return peer, fmt.Errorf("process %d is not validly signed as the guard helper (%d)", peer.PID, int(result))
		}
		got := C.GoString((*C.char)(unsafe.Pointer(&path[0])))
		if strings.TrimSuffix(got, "/") != bundle {
			return peer, fmt.Errorf("process %d runs %s, not the guard helper", peer.PID, got)
		}
		return peer, nil
	}
}

func MacConsoleUID() (uint32, bool) {
	info, err := os.Stat("/dev/console")
	if err != nil {
		return 0, false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid == 0 {
		return 0, false
	}
	return stat.Uid, true
}
