# guard

The device guard (the "porteiro"): a program on each company computer that keeps the
MeshCentral agent off and turns it on for 30 minutes only after the person logged in on
that computer approves, on that computer, with the computer's own unlock. The contract
with the panel is [GUARD.md](GUARD.md).

This folder holds the macOS, Windows and Linux versions:

```
cmd/guard/            the daemon binary: guard run | install | uninstall | version | identity
cmd/fakepanel/        a local fake of the panel's /guard/v1 routes, to test the whole path
internal/signedgrant/ the grant, approval and revocation checks (a port of signed-gate.js)
internal/request/     the checks on a request before anything is shown
internal/daemon/      the loop: poll, prompt, window, enforcement, helper socket or pipe
internal/meshagent/   the launchctl, service and systemd switch for the MeshCentral agent
internal/pipe/        the overlapped named pipe the Windows daemon and helper talk over
internal/winproc/     process paths and account names on Windows
internal/install/     guard install and guard uninstall
internal/devicekey/   the device key and the signature on every call to the panel
internal/brand/       the names a build installs under
helper/               the Swift helper in the person's session: alert, unlock, approval key, menu bar
helper-windows/       the WPF helper in the person's session: dialog, Windows Hello key, tray
helper-linux/         the Go helper in the person's session: zenity, kdialog or a terminal, tray menu, a polkit agent for sessions with none; it decides nothing
internal/texts/       the Portuguese text of the Linux dialogs and of the system unlock dialog
internal/joint/       a test, behind the joint build tag, of the real daemon against a local panel
scripts/              build and install scripts for macOS, Windows and Linux, and their tests
```

## Names

Every name the guard installs under comes from the build. The build scripts read these
variables; without them the guard is built with the defaults.

| Variable | Default | What it names |
| --- | --- | --- |
| `GUARD_NAME` | `IT Support Guard` | the program and data folders, the Windows service and Windows Hello key, the Linux units, sockets and pipe |
| `GUARD_ID` | `org.example.itsupport.guard` | the launchd labels, the macOS bundle and code signing ids, the polkit action |
| `GUARD_PRODUCT` | `IT Support` | the title of the window the person sees |
| `GUARD_HELPER_NAME` | `IT Support` | the macOS helper executable, which Login Items shows |
| `GUARD_COMPANY` | `IT Support` | the publisher in the Windows file details and in polkit |
| `GUARD_AGENT_NAME` | empty | a renamed MeshCentral agent, so its Windows process is closed too |

`GUARD_NAME` and `GUARD_ID` decide where an installed guard lives. Do not change them after
the first install: the new build would not see the old one. Give the panel the same
`GUARD_NAME`, because the install script it sends writes the config into that folder.

`guard identity mac` (or `windows`, `linux`) prints what a build installs under.

## Build and test

Needs Go 1.25 or newer and the Xcode command line tools.

```
go test ./...
node internal/signedgrant/testdata/make-vectors.js   # after any change to signed-gate.js
./scripts/test-helper.sh                             # the helper's texts and its Secure Enclave key (no window)
./scripts/test-install-macos.sh                      # install-macos.sh installs only the package it checked
./scripts/build-macos.sh                             # dist/macos/guard-macos.tar.gz and its sha256
go test ./internal/daemon/                           # after the build: the socket accepts only the built helper
./scripts/test-brand.sh macos                        # builds with other names and reads them back from the guard (also linux and windows)
(cd ../agent && pnpm exec tsx ../guard/internal/joint/panel.ts)                   # the local panel: the real guard routes on a temporary database
GUARD_JOINT_PANEL=http://127.0.0.1:8097 go test -tags joint ./internal/joint/   # against that panel
```

## Try the whole path on a Mac

1. Start the fake panel. It creates test keys and writes a guard config pointing at itself:
   `go run ./cmd/fakepanel -state /tmp/fakepanel -node node//test-mac`
2. Install as root: `sudo ./scripts/install-macos.sh dist/macos/guard-macos.tar.gz /tmp/fakepanel/config.json`.
   It prints `GUARD-KEY {...}`.
3. Give the fake panel the device key: `curl -d 'GUARD-KEY {...}' http://127.0.0.1:8787/fake/device-key`.
4. Ask for access: `curl -d '{"kind":"screen"}' http://127.0.0.1:8787/fake/requests`.
   `signer` can be `operator`, `root`, `revoked` or `stranger`; `tamper` can be `signature`,
   `origin` or `node`; `{"asker":"self","kind":"ai","text":"..."}` sends a request from Slack.
5. Watch `http://127.0.0.1:8787/fake/events`, `sudo cat "/Library/Logs/IT Support Guard/guard.log"` and `sudo cat "/Library/Logs/IT Support Guard/security.log"`.
6. `sudo "/Library/Application Support/IT Support Guard/guard" uninstall` gives the agent back its automatic start.

## Windows

Build on any system with Go 1.25 or newer and the .NET 10 SDK:

```
./scripts/build-windows.sh                           # dist/windows/guard-windows.zip and its sha256
GOOS=windows GOARCH=amd64 go test -c ./internal/daemon/   # run the .exe on Windows: real pipes and the peer check
.\scripts\test-install-windows.ps1                    # on Windows, as SYSTEM: no sha256 or a package swapped after the check is not installed
```

The same path on a Windows test machine, in an elevated PowerShell:

1. `fakepanel.exe -state C:\fakepanel -node node//test-pc` (built with `GOOS=windows GOARCH=amd64 go build ./cmd/fakepanel`).
2. `.\scripts\install-windows.ps1 guard-windows.zip C:\fakepanel\config.json <sha256 of guard-windows.zip>`. It prints `GUARD-KEY {...}`.
3. Give the fake panel the device key and ask for access as above, with `Invoke-WebRequest -Method Post`.
4. Read `C:\ProgramData\IT Support Guard\logs\guard.log`.
5. `& "C:\Program Files\IT Support Guard\guard.exe" uninstall` gives the agent back its automatic start.

## Linux

Build on any system with Go 1.25 or newer:

```
./scripts/build-linux.sh                             # dist/linux/guard-linux.tar.gz (amd64 and arm64) and its sha256
./scripts/test-install-linux.sh                      # install-linux.sh installs only the package it checked
GOOS=linux GOARCH=amd64 go test -c ./internal/daemon/   # run it on Linux: the real socket and peer check
```

The same path on a test machine, as root, with the MeshCentral agent installed:

1. `fakepanel -state /root/fakepanel -node node//test-linux` (built with `GOOS=linux GOARCH=amd64 go build ./cmd/fakepanel`).
2. `./scripts/install-linux.sh guard-linux.tar.gz /root/fakepanel/config.json <sha256 of guard-linux.tar.gz>`. It prints `GUARD-KEY {...}`.
3. Give the fake panel the device key and ask for access as above.
4. Read `/var/log/it-support-guard/guard.log` and `/var/log/it-support-guard/security.log`.
5. `/opt/it-support-guard/guard uninstall` gives the agent back its automatic start and the identity file its old mode.
