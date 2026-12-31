# Device guard v1 (the "porteiro")

Contract between the panel (`agent/`, `panel/`) and the guard that runs on each company computer (`guard/`).

## Goal

Remote access to a company computer exists only while the person logged in on that computer approved it, on that computer, with the computer's own unlock (Touch ID or the account password on macOS, Windows Hello on Windows, the password or fingerprint through polkit on Linux). The panel, MeshCentral and the cluster are not trusted to decide: whoever controls them still cannot open a guarded computer without that approval.

The guard does not replace MeshCentral. It decides when the MeshCentral agent may run.

## Pieces

- **guard daemon**: one Go binary per OS, running as root (macOS LaunchDaemon, Linux systemd service) or SYSTEM (Windows service). It owns the MeshCentral agent's on/off switch, talks to the panel, verifies signatures and keeps a local log.
- **prompt helper**: a small native program in the logged-in user's session (macOS: Swift with LocalAuthentication, launched as a LaunchAgent; Windows: C# (WPF) signing with a Windows Hello key, with no password path; Linux: Go with `zenity` or `kdialog`, a systemd user unit that decides nothing). The daemon talks to it over a local socket (macOS: Unix socket in a root-owned folder, with the peer checked by its audit token; Windows: named pipe with an ACL for SYSTEM and the session user; Linux: Unix socket in a root-owned folder, with the peer checked by `SO_PEERCRED`).
- **panel**: a request queue, device keys, and four routes under `/guard/v1/`.

Order: macOS first (the owner's Mac mini is enrolled), then Windows, then Linux and the Android app.

## What is pinned on the computer

Written at install, owned by root/SYSTEM, not writable by the user:

- `config.json`: `{ "panel": "https://it.example.com", "node": "node//<id>", "origin": "https://it.example.com", "rpId": "it.example.com", "rootKeys": [ ...the same JSON as the gate's GATE_ROOT_KEYS ], "windowSeconds": 1800 }`
- `device-key.pem`: a P-256 private key the daemon generates at install. It never leaves the computer.
- Paths: macOS `/Library/Application Support/IT Support Guard/`, Windows `C:\ProgramData\IT Support Guard\`, Linux `/var/lib/it-support-guard/`.

## Install

The panel installs the guard through the existing agent, as a signed device action (operator passkey, detail `guard install`):

1. The script downloads the package from `GET /guard/v1/download/<os>/<token>` (no login; the token is a link the panel signs for that system, valid for 1 hour), checks its sha256 against the value embedded in the script, installs it to the fixed path and writes `config.json`.
2. `guard install` generates the device key, registers the daemon and the helper, turns off the MeshCentral agent's automatic start, and prints one line `GUARD-KEY <public JWK as JSON>`.
3. The panel reads that line from the command output and stores the public key for that node. Trust comes from the signed install command: whoever installs is an operator with an approved passkey.
4. The daemon stops the MeshCentral agent two minutes after install, so the install command's reply reaches the panel first.

`guard uninstall` gives the agent back its automatic start and removes the guard. It runs only locally, as root/SYSTEM.

## Device requests to the panel

Every guard call carries:

- `x-guard-node`: the node id
- `x-guard-time`: unix seconds
- `x-guard-signature`: base64url DER ECDSA P-256 SHA-256 over `<METHOD>\n<path>\n<node>\n<time>\n<base64url sha256 of the body>` with the device key

The panel accepts the call only if the node has a stored device key, the signature verifies and `|now - time| <= 60`. These routes skip the Google login at the proxy (exact path regex `^/guard/v1/`), so the panel must never read `x-forwarded-email` on them.

Routes:

- `GET /guard/v1/requests`: pending requests for this node, plus `keys` (every approved operator key with its root-signed approval envelope), `revoked` (every root-signed revocation envelope) and `ended` (the approved requests whose operator ended the session in the panel).
- `POST /guard/v1/requests/<id>/decision`: `{ "decision": "approved" | "refused" | "expired", "until": <unix seconds or null>, "user": "<local account name>" }`
- `POST /guard/v1/state`: `{ "open": true | false, "until": <unix seconds or null>, "version": "<guard version>" }`
- `GET /guard/v1/download/<os>/<token>`: the package (no device signature, no login). The token is `<expiry>.<HMAC>` signed by the panel for `guard:<os>` and lasts at most 1 hour; without a valid one the answer is 404.

The daemon polls `requests` every 10 seconds.

## A request

```
{ "id": "<uuid>", "node": "node//...", "kind": "screen" | "device" | "ai",
  "asker": { "type": "operator", "name": "<display name, unverified>", "grant": <SignedGrant> }
         | { "type": "self", "channel": "slack", "email": "<who asked>", "text": "<what they asked, max 300 chars>" },
  "reason": "<max 200 chars>", "createdAt": <unix s>, "expiresAt": <createdAt + 300> }
```

## What the guard checks before showing anything

For an operator request, the same checks as the signed gate (see `meshcentral-server/SIGNED-GATE.md`):

1. The grant parses, `v === 1`, `node === config.node`, the scope matches the kind (`screen` for screen, `device` for device and ai), `exp > now`.
2. The WebAuthn assertion: `clientData.type === 'webauthn.get'`, challenge = b64url(sha256(grant)), origin = `config.origin`, rpIdHash = sha256(`config.rpId`), flags UP and UV, signature valid for the key (ES256 DER, RS256, EdDSA).
3. The key is trusted: it is one of `config.rootKeys`, or the panel sent an approval for it that is a `key` grant signed by one of `config.rootKeys` with detail `approve:<credentialId>:<jwkHash>:<owner>` and a valid signature. The approval's `exp` is not checked here (it only limits replay of the gate command). A key with a valid root-signed revocation is not trusted.
4. The name shown is the key owner's email from the signed grant. The display name from the panel is shown next to it, marked as given by the panel.

A request that fails any check is refused without a window and logged locally with the reason.

For a `self` request there is nothing to verify: the window says plainly that the request came from the person's own message.

## The window

Shown in the active console session only. If nobody is logged in, or the screen is locked, the request is refused with `expired` after its `expiresAt`.

Text (pt-BR, final copy comes from the Screenbook proposal):

- operator: `<Nome> (<email>) do suporte de TI quer <ver sua tela | acessar este computador | deixar a IA do suporte ajudar>. Motivo: <reason>.` The window always says that the support has full access for that time (screen, terminal and files): an approval opens the whole agent, whatever the kind of request.
- self: `Você pediu ajuda ao suporte de TI no Slack. Pedido pela conta de Slack <email>: "<text>". A IA do suporte vai usar este computador para resolver.` The email is in bold and has no `✓ conferido`, because it is the panel's word, not a signature. With no email, the line says `Conta de Slack não informada`. The same line goes in the unlock message on macOS and Linux. Windows Hello takes no custom text, so on Windows only the window shows it.
- An email with anything other than lowercase ASCII letters, digits and `._%+-` is refused at verification, by the guard and by the gate, for the operator and for the Slack account.

Buttons: `Permitir por 30 minutos` and `Recusar`. Permitir asks the computer's own unlock (macOS `LAPolicy.deviceOwnerAuthentication`, Windows Hello on Windows, polkit on Linux). No answer in 4 minutes counts as refused.

## The access window

- Approved: the daemon turns the agent's automatic start on, starts it, and keeps it on until `now + windowSeconds`. A new approval while open extends the end to `now + windowSeconds`.
- While open, the menu bar (macOS) or tray (Windows, Linux) shows `Suporte de TI com acesso até HH:MM` and `Encerrar agora`.
- At the end, on `Encerrar agora`, when the poll lists the window's request in `ended`, or when the daemon starts with no open window: stop the agent and turn its automatic start off.
- `Encerrar` on the panel's screen page ends the operator's own approved requests on that computer. The panel lists them in `ended` at every poll until they would have run out, and stops counting them for that operator at once, so asking again needs a new approval. It needs no operator signature, because closing only tightens access, and it comes only through the device's signed poll.
- The guard closes the window only when the request that holds it is in `ended`. A later approval takes the window over, so ending an older request closes nothing.
- When the guard reports the window closed, for any reason, the panel stops counting every approved request of that computer, so a later approval for someone else never brings an older one back. Only the requests an operator ended go in `ended`: a window the guard closed by itself is not sent back to it.
- A session that drops without `Encerrar` (network, closed tab, leaving the page) ends nothing: the window stays until its end or until the person closes it.
- A window saved in `window.json` resumes only after the daemon alone restarted: the computer must be in the same boot (`boot_id` on Linux, `kern.bootsessionuuid` on macOS, the `BootId` registry value on Windows). A boot that cannot be read counts as a new one. The clock must also not be behind `seenAt`, the last moment the daemon saw the window open (saved every 30 seconds, so it is never before the window opened), and the window must end within `windowSeconds` from now. Otherwise the daemon logs `window-not-resumed`, deletes the file and closes the agent. A clock that goes more than 10 seconds behind `seenAt` while the daemon runs closes the window at once. An `installed.json` time in the future gives no grace, so the two minutes after install never stretch.
- Every 30 seconds the daemon enforces the closed state when no window is open, so a change made during a window does not outlive it.
- Closing never stops at the first failure: the guard still tries every other way to stop the agent and retries at the next check. A failed `launchctl disable` or a failed service change no longer leaves the agent running.
- macOS: the agent is the LaunchDaemon `meshagent` (`launchctl disable system/meshagent`, `bootout`; to open: `enable`, `bootstrap`, `kickstart`). Windows: the service `Mesh Agent` (`start= disabled` and stop; to open: `start= demand` and start).

## Local log

Append-only JSON lines, root/SYSTEM only: each request received, the checks and their result, the decision, the local user, window open and close.

## Panel side

- Tables: `device_guards (node, public_jwk, version, installed_at, installed_by, last_seen_at)`, `guard_requests (id, node, kind, asker, reason, status, created_at, expires_at, decided_at, decided_user, until)`.
- An operator action on a guarded computer creates a request and shows "esperando a pessoa aprovar no computador". When the guard reports approval and the agent comes online, the action runs. A screen grant lives 2 minutes, so if it expired the panel asks the operator's passkey again.
- The Slack bot, for a guarded computer, creates a `self` request and tells the person to approve the window on the computer.
- The Registro records each request, each decision with the local user, and each window.

## Later (before the signed gate goes to enforce)

The guard signs each approval with the device key. The gate learns the device key from the signed install command and accepts commands to that node that carry a valid approval, so the Slack AI works on guarded computers under enforce.

## Residual risks

- While a window is open, whoever controls the server can act on that computer. The person approved, is present and sees the window and the indicator.
- During a window, a SYSTEM-level command could tamper with the guard itself. The enforcement loop and the local log reduce this; a signed guard binary checked at start reduces it further once signing exists.
- The person can be talked into approving. The window shows the verified email of the operator and, for self requests, the text the person wrote.

## Agreed details (30/out)

- `GET /guard/v1/requests` answers `{ "requests": [...], "keys": [{ "credentialId", "owner", "jwk", "approval": <SignedGrant> }], "revoked": [<SignedGrant with detail revoke:...>], "ended": [{ "id": "<request id>", "by": "<operator email>" }] }`. Each `keys` item has the same shape as an entry of the signed gate's keys file, plus `approval`. The panel keeps the signed revocation envelope when a key is revoked.
- `by` in `ended` is the panel's word; the verified email is in the `window-open` event of the same `id`.
- A revocation counts forever: its `exp` is not checked.
- Device signature: base64url without padding; the path without the query string; an empty body is the sha256 of zero bytes.
- No answer in 4 minutes reports `refused`; nobody logged in or a locked screen until `expiresAt` reports `expired`.
- One grant nonce opens at most one window.
- The helper socket on macOS is 0666 inside a root-only folder; the daemon checks the console user's uid and the helper's executable path through the connection's audit token.

## How the macOS guard holds this contract (v1)

Details the contract leaves open, as `guard/` implements them.

### Files and names

- Program files: `/Library/Application Support/IT Support Guard/` holds `guard`, `Helper.app`, `config.json`, `device-key.pem`, `installed.json` (install time), `window.json` (the open window, so it survives a daemon restart), `revoked.json` (every valid revocation seen, kept for good) and `approval-keys.json` (each person's approval key, below) and `agent-identity.json` (the agent identity's mode before the guard closed it). All root-owned, 0600 except `config.json` (0644).
- Logs: `/Library/Logs/IT Support Guard/`, folder mode 0700, files 0600. `guard.log` has every event; `security.log` has the security events (below). Each moves to `.1` at 5 MiB (replacing the previous one), so each takes at most 10 MiB. Every field is cut to 256 bytes. `guard uninstall` keeps both.
- launchd: the daemon is `org.example.itsupport.guard` (`/Library/LaunchDaemons`), the helper is `org.example.itsupport.guard.helper` (`/Library/LaunchAgents`, Aqua sessions only).
- Helper socket: `/var/run/it-support-guard/helper.sock`.
- Package: `guard-macos.tar.gz` with `guard` and `Helper.app` at its root, both universal (arm64 and x86_64), every entry owned by root:wheel. Until there is an Apple Developer ID, both are signed ad hoc with the hardened runtime. The build writes the helper's code requirement (`identifier "org.example.itsupport.guard.helper" and (cdhash H"<arm64>" or cdhash H"<x86_64>")`) into the `guard` binary; `guard version` prints it, and `guard run` and `guard install` refuse to work without it.
- Install, as root: copy the package into a new temporary folder only root can write, check its sha256 there, extract that copy with `tar --no-same-owner` into a folder only root can write, create the program folder (root:wheel 0755), write `config.json` there (root:wheel 0644), run `<tmp>/package/guard install`. `guard install` refuses to go on unless the extracted `guard`, `Helper.app` and their folder belong to root and nobody else can write them; then it copies both into the program folder (root-owned, no quarantine flag) and checks the installed `Helper.app` against the code requirement before anything else. `scripts/install-macos.sh <package> <config.json> [sha256]` does exactly this.

### Signature checks

- `internal/signedgrant` is a port of `meshcentral-server/signed-gate.js`: same canonical grant, same JWK canonical form, same WebAuthn checks, same refusal texts.
- `internal/signedgrant/testdata/vectors.json` is written by `make-vectors.js`, which runs every case through the server gate itself. The Go test asserts the same verdict and the same reason for each case. Regenerate it with `node internal/signedgrant/testdata/make-vectors.js` whenever the gate changes.
- Approvals come with every poll and replace the previous list, so a key the panel stops sending is no longer trusted. Revocations only add up: each valid revocation is written to `revoked.json` and loaded at start, so a panel that later leaves it out cannot bring the key back. Neither the approval's nor the revocation's `exp` is checked. Each poll reads at most 200 approvals and 200 revocations.
- A grant whose JSON escapes a lone UTF-16 surrogate (such as `\ud800`) is refused as not canonical, as the gate refuses it.
- A revocation must be a `key` grant with detail `revoke:<credentialId>` signed by a root key. A revocation of a root key is ignored: root keys change only in `config.json`.
- Check order follows the gate: grant shape, lifetime, signer, assertion, then scope against the kind, then node.

### Requests

- Each poll reads at most 20 requests (`requests-truncated` is logged once per new count), at most 50 wait for the person at a time, and at most 2000 ids and 2000 nonces are remembered.
- `id` must match `^[A-Za-z0-9-]{1,64}$`. Each id is judged once; a grant nonce opens at most one window, so a replayed grant under a new id is refused. Ids and nonces are kept in memory: after a daemon restart a replay is bounded only by the grant's own lifetime (15 minutes at most) and still needs the person's approval.
- `expiresAt - createdAt <= 300` and `expiresAt - now <= 360` (one minute of clock drift).
- `reason` is at most 200 characters and `text` at most 300. Control and formatting characters (including bidi overrides) become spaces before anything is shown. The panel's display name is cut at 80 characters.
- `self` requests need `channel: "slack"`; `email`, when present, must be a plain lowercase email.

### Decisions sent to the panel

| What happened | `decision` | `user` |
| --- | --- | --- |
| A check failed | `refused` | `null` |
| The person clicked Recusar, or did not answer in 4 minutes | `refused` | local account |
| The person approved with the computer's unlock (valid Secure Enclave signature) | `approved` | local account |
| An approval came without a valid signature from that person's approval key | `refused` | local account |
| The person has no approval key (no Secure Enclave, or creating it failed in the last 10 minutes) | `refused` | `null` |
| The person unlocked, but the approval key could not sign | `expired` | `null` |
| Nobody logged in, or the screen stayed locked, until `expiresAt` | `expired` | `null` |
| The approval arrived after `expiresAt` | `expired` | `null` |

A request that disappears from `requests` before an answer is withdrawn: its window closes and nothing is sent.

### The helper and its socket

- A socket owned by root with mode 0600 would refuse the person's own helper, so the socket is 0666 inside a root-owned 0755 folder. The daemon accepts a connection only when the peer's audit token resolves to code that satisfies the built-in code requirement (identifier and cdhash) and whose path is the installed `Helper.app`. The uid from the same token names the local user.
- The socket check is a filter, not the proof: a process can connect and then become the helper (fork and exec), so the daemon never takes the helper's word for an approval.

### The approval key

- Each person who logs in gets an approval key: a P-256 key inside the Secure Enclave, with the access control `privateKeyUsage` + `userPresence`, so every signature needs Touch ID or the account password in the system's own panel.
- The daemon creates it, not the socket: when a helper of a new uid connects, the daemon runs the installed helper as that user (`launchctl asuser <uid> sudo -n -u #<uid> "Helper.app/Contents/MacOS/IT Support" --enroll`) and reads the public key and the Secure Enclave blob from that process's output. It stores both in `approval-keys.json`. A process that is already running as the person cannot plant its own key this way.
- Every prompt carries a challenge and the blob. The challenge is one line each: `it-support-guard-approval-v2`, request id, request kind, grant nonce, the SHA-256 of the grant as the panel sent it (base64url, empty for a `self` request), the person's account (the uid on macOS, the account SID on Windows), issue time, deadline (issue time + 270 s, never past `expiresAt`) and 16 random bytes. Permitir runs the system unlock and signs the challenge with the key; the answer carries the DER signature. The daemon opens the agent only if the signature verifies with that uid's public key over that exact challenge, before its deadline. A challenge serves one answer: after it the daemon forgets it. A missing, foreign or replayed signature is refused and logged as `approval-signature-invalid`; a late one is `expired`.
- If the person unlocks but the key cannot sign (its blob is not a key of this Secure Enclave, for example after a migration to another Mac), the helper answers `key-unusable` with the system's error. The daemon logs `approval-key-unusable` with that error, sends `expired`, forgets the key and creates a new one for that uid; the next request uses it. A cancelled or failed unlock keeps the alert open, as before.
- A Mac without a Secure Enclave cannot approve. The helper's `--enroll` exits with code 4, the log says `this Mac has no Secure Enclave, so nobody can approve access on it`, and each request is refused with that reason. Other enrollment failures are retried after 10 minutes.
- Prompts go only to the helper of the console user (the owner of `/dev/console`). If nobody is logged in, the request waits and expires.
- `guard install` and `guard uninstall` load or unload the helper in every graphical session: the console user plus each `console` login in utmpx, so people behind fast user switching get the new helper too.
- The helper's executable is named after `GUARD_HELPER_NAME` (default `IT Support`), because that name is what macOS shows in "O app ... pode ser executado em segundo plano" and in Login Items. The code requirement does not depend on it.
- The helper is AppKit only, following Apple's guidelines: no web view and nothing drawn by hand. It waits for the screen to unlock before asking.
- The request is an `NSAlert` with an accessory view: app icon, bold title, `Ninguém entra neste Mac sem o seu ok.`, a box with the email from the grant in bold with `✓ conferido` (the identity), the panel's display name smaller as `<name> · nome informado pelo painel`, and the reason, then the 30 minute note. `Permitir` is the default button on the right, `Recusar` on the left (Escape). Light and dark follow the system.
- Permitir runs `LAContext.evaluatePolicy(.deviceOwnerAuthentication)` with the reason `permitir o acesso do suporte por 30 minutos`, then signs the challenge with the approval key through the same context; macOS draws the Touch ID or password panel. Cancelling it keeps the alert open.
- During a window, an `NSStatusItem` shows the SF Symbol `lock.open.display` and the end time; its menu holds `Suporte de TI com acesso`, `<verified email> · <action> · até HH:MM` and `Encerrar agora`.
- The text follows the Screenbook proposal `passkey-no-painel`, screen `computador-porteiro`, version 2. The app icon is `assets/it-support-icon.png`.
- The helper accepts `--socket <path>` so its window can be previewed against a local test socket.

### The agent switch

- Open: `launchctl enable system/meshagent`, `bootstrap` when not loaded, `kickstart`. When the agent was stopped, the guard also runs `launchctl kickstart -k gui/<uid>/meshagent-launchagent` in every graphical session: the screen helper stays tied to the agent process it first met, and a session opened after the agent restarts connects with no picture. A running agent keeps its helpers, so a daemon restart or a second approval during a window does not cut a session.
- Close: `launchctl disable system/meshagent` and `bootout`, then the same restart of the screen helpers, so nothing keeps a tie to the stopped agent. Outside a window, at every 30 second check, every other process that runs the agent is killed, whoever owns it: the agent's executable, any file with its name in another folder, and any file with the same size and SHA-256 under another name. The only exception is the screen helper: not root, the agent's own executable, and the single argument `-kvmagent`.
- At each start the root agent tests Full Disk Access by opening `$HOME/Library/Safari/CloudTabs.db`, and opens System Settings when it cannot, which would happen at every approved window. `guard install` gives it a home of its own, with no new permission: an empty `agent-home/Library/Safari/CloudTabs.db` (root:wheel) next to the executable and `EnvironmentVariables.HOME` in `/Library/LaunchDaemons/meshagent.plist`. A plist that already has it stays as it is; a running agent is reloaded with `bootout` and `bootstrap`, because `kickstart` does not read the plist; a stopped agent takes it at its next start. The rest of the plist and the per-user helper's plist do not change, and `guard uninstall` leaves this in place. `install` logs `agentHomeChanged` and `agentHomeError`.
- The agent's identity (`<executable>.db` next to the executable from the plist: `meshagent.db` or `HelpAgent.db`, with the device certificate and key) is readable by every local user in a default agent install, so a program of the person could start a copy of the agent as this device. `guard install` and then the daemon at every 30 second check, window or not, set that file to 0600, so a file the agent rewrites is closed again. The first time, its mode goes to `agent-identity.json` in the program folder; `guard uninstall` puts it back. The agent and the screen helper keep working at 0600. Logged as `agent-identity-private` and `agent-identity-failed`; `install` logs `agentIdentityLocked`.
- The agent's executable is the first item of `ProgramArguments` in `/Library/LaunchDaemons/meshagent.plist`, read at every check, so a customized agent (`/usr/local/mesh_services/Example/meshagent/HelpAgent`) and an old one (`/usr/local/mesh_services/meshagent/meshagent/meshagent`) both work; the launchd label stays `meshagent`. If the plist is missing or does not give an absolute path, the guard uses the old path and logs `agent-executable-fallback` with the reason; the log says `agent-executable` with the path whenever it changes.
- Outside a window the per-user `meshagent-launchagent` (`-kvmagent`) stays up: it only talks to the root agent, runs as the person, and `pgrep -U 0` does not match it.
- The daemon leaves the agent on until `installed.json` + 2 minutes. When it cannot start (bad config, missing key, a log it cannot open), it closes the agent, logs the reason (to standard error when the log is what failed) and waits a minute before launchd starts it again.

### Talking to the panel

- `https` only, except `http` to a loopback address for the fake panel. Redirects are not followed. Answers are read up to 4 MiB.
- Decisions are retried for 10 minutes and state reports for 2 minutes while the panel is unreachable. A 404 or 409 on a decision is final and is not retried. The agent stays closed while the panel is down.

### Log events

`security.log` holds the request, the decision, the window and the approval key, so junk from the panel cannot rotate them out:

- Always kept: `window-open`, `window-resumed`, `window-close`, `approval-key-created`, `approval-key-failed` (when the reason changes), `approval-setup-needed`, `approval-key-unusable`, `approval-signature-invalid`, `install`, `uninstall`, and every request event (`request-accepted`, `request-withdrawn`, `request-expired`, `request-refused-by-person`, `decision`) of a request whose operator grant verified.
- Under a budget: request events the panel can make without a signature (every `request-refused` from a poll, and the events of `self` requests). The first 20 of each UTC day are kept in full; the rest are counted, and once an hour `unsigned-events-held` gives the count by event and reason.
- A panel that sends the worst junk it can adds at most about 44 KB a day to `security.log`, so an event stays there for at least four months under attack. The test with three days of junk grows it by about 9 KB a day.

`guard.log` has every event: `install`, `uninstall`, `start`, `start-failed`, `stop`, `panel-unreachable`, `panel-reachable`, `request-accepted`, `request-refused`, `request-withdrawn`, `request-expired`, `request-refused-by-person`, `window-shown`, `window-open`, `window-resumed`, `window-close`, `decision`, `agent-stopped`, `agent-executable`, `agent-executable-fallback`, `agent-identity-private`, `agent-identity-failed`, `agent-left-on-after-install`, `agent-open-failed`, `agent-close-failed`, `helper-connected`, `helper-rejected`, `answer-ignored`, `approval-key-created`, `approval-key-failed`, `approval-setup-needed`, `approval-key-unusable`, `approval-signature-invalid`, `revocations-kept` (count and the newly added ids), `keys-ignored` (count by reason, no ids), `requests-truncated`, `panel-send-failed`, `panel-send-refused`, `panel-send-dropped`. Grants, signatures and device keys are never logged; an operator appears by email and credential id.

`window-close` says who closed the window: `reason` is `time is up`, `ended by the person` with the local account in `user`, or `ended by the operator` with the panel's `by` in `user`.

## How the Windows guard holds this contract (v1)

Details the contract leaves open, as `guard/` implements them on Windows. Requests, signature checks, the approval challenge, decisions, panel calls, revocations, limits and both logs are the same code as on macOS; only what follows differs.

### Files and names

- Program files: `C:\Program Files\IT Support Guard\` holds `guard.exe` and `helper\` (`guard-helper.exe`, the WPF native libraries and `app.ico`). The folder has its own protected permissions: SYSTEM and Administrators full, Users read and run.
- Data: `C:\ProgramData\IT Support Guard\` holds `config.json`, `device-key.pem`, `installed.json`, `window.json`, `revoked.json`, `approval-keys.json`, `agent-identity.json`, `logs\guard.log` and `logs\security.log`. `guard install` sets its permissions to SYSTEM and Administrators only, with no inheritance. `guard uninstall` keeps `logs\`.
- Service: `ITSupportGuard` ("IT Support Guard"), `guard.exe run` as LocalSystem, automatic start, restarted 5 seconds after any failure, including a start that fails on purpose.
- Helper pipe: `\\.\pipe\it-support-guard-helper`.
- Package: `guard-windows.zip` with `guard.exe` and `helper\` at its root, x64, not signed (no certificate). `scripts/install-windows.ps1 <package> <config.json> <sha256>`, as SYSTEM or an elevated administrator, refuses to run without the sha256, copies the package into a new folder only SYSTEM and Administrators can write, checks the copy's sha256, extracts the copy there, protects the data folder, writes `config.json` (UTF-8 without BOM) and runs `guard.exe install`.
- `guard install` ends the running helpers before replacing the program folder, and waits up to 15 seconds for Windows to let go of it, so a reinstall over a running guard works.
- `guard install` refuses extracted files or folders that anyone but SYSTEM, Administrators or TrustedInstaller can change, stops a running guard, copies itself and `helper\` into a new folder created with SYSTEM and Administrators only, checks the copies, gives Users read and run, and only then moves it into place. It keeps an existing device key, turns off the agent's automatic start, registers and starts the service, and prints `GUARD-KEY`. Before placing anything, it removes from the data folder every file, folder or link that is not SYSTEM's, Administrators' or TrustedInstaller's or that anyone else can change (a `window.json`, `installed.json` or `approval-keys.json` planted before the folder was locked), and logs their names on `install` as `removed`. Run from the program folder, `guard uninstall` copies itself into a new folder only SYSTEM and Administrators can open, never over an existing file, and runs from there; a file still in use is moved out of the folder and deleted at the next restart.

### The helper and its pipe

- The daemon starts the helper itself in the session of the person at the screen with that session's user token (`WTSQueryUserToken`, `CreateProcessAsUser`, desktop `winsta0\default`), starts it again if it exits (at most every 10 seconds), and ends it when that session or its user changes and when the service stops. The session is the console's when someone is signed in there; otherwise the one active Remote Desktop session, so a person connected from afar still sees the access icon and `Encerrar agora`. Requests are shown only at the console: from a remote session they expire as `nobody logged in could see the window`.
- Both helpers (`--pipe` and `--enroll`) start with a process and thread security descriptor for SYSTEM only (`D:P(A;;GA;;;SY)(A;;;;;OW)`: the OWNER RIGHTS entry with no rights takes away what the person would get as owner) and at an integrity level just above Medium (`S-1-16-8196`, 0x2004). The descriptor covers only the first thread; the integrity level covers the threads the runtime creates later, and it stops window messages and global hooks from Medium programs. A default DACL closed to the person is not an option: OLE then fails with access denied and WPF cannot open a window. A program of the person cannot open the process or its threads to write memory, copy handles or end it. The tray window lets in only its callback message and `TaskbarCreated` from Explorer.
- The helpers' environment is an allow list: machine variables (`SystemRoot`, `windir`, `CommonProgramFiles`, `Path` and the like) with the service's own values, the person's folders worked out from the token's profile, and `DOTNET_EnableDiagnostics=0`. Nothing comes from `HKCU\Environment`, and the helper is built with `StartupHookSupport=false`, so the person's variables cannot load code into it.
- Only the process the daemon started is accepted on the pipe: a second copy of `guard-helper.exe`, even the installed one run by the person, is turned away as `not the helper the guard started` and gets no request.
- The pipe is created for the console user only: a protected DACL with SYSTEM full and the user read and write without the right to create pipe instances (`0x12019b`), the first-instance flag (another program holding the name makes the guard fail closed: the helper cannot connect and requests expire), and remote clients rejected.
- On connecting, the helper writes one line, `{"type":"hello"}`; Windows lets the server read the client's account only after reading from the pipe. The daemon waits at most 5 seconds for that line, then reads the account the pipe recorded at connection (`ImpersonateNamedPipeClient`), and accepts the client only when the process that connected (`GetNamedPipeClientProcessId`) started before the connection, runs the installed `guard-helper.exe`, lives in the person's session, runs as that same account and is the process the daemon started (its PID, held open by the daemon so it cannot be reused). The account SID names the person; the account name (`user`, or `DOMAIN\user`) is the local user sent to the panel.
- The helper only talks to a pipe served from session 0, where only services run, and connects with identification level only.

### The approval key

- The approval key is a Windows Hello key (`KeyCredentialManager`, name `ITSupportGuardApproval`): RSA 2048 kept by Windows Hello, and every signature asks the person for Windows Hello in the system's own panel.
- Creating it already asks for Windows Hello, so the daemon creates it when the first request for that account arrives, not when the helper connects: it runs the installed helper as the console account (`CreateProcessAsUser` with that session's token, after checking the token's SID is the account) with `--enroll`, and reads the public key (`{"algorithm":"RS256","publicKey":<base64url SubjectPublicKeyInfo>}`) from that process's output pipe. Nothing is registered through the helper pipe. The helper shows a short note (`Primeiro, a sua chave de aprovação`) while Windows asks for Hello. Keys are kept per account SID in `approval-keys.json`.
- Permitir signs the daemon's challenge with `KeyCredential.RequestSignAsync` (RSASSA-PKCS1-v1_5, SHA-256); the daemon checks it as on macOS. A cancelled Hello, a locked Hello or the choice of another sign-in method keep the dialog open; any other failure answers `key-unusable` with the system's status, and the next request creates a new key. When the request ends (time out, withdrawn, expired), the helper cancels the Hello panel.
- Windows Hello is required; there is no password path. When the person has no Windows Hello, `--enroll` exits with code 4 and the log says `this computer has no Windows Hello, so nobody can approve access on it` once. The request still reaches the person: the dialog shows the request with `Para aprovar, crie antes um PIN do Windows em Configurações > Contas > Opções de entrada > PIN.` and only `Fechar`, without a challenge, and the log gets `approval-setup-needed`. Fechar answers refused, no answer ends as usual, and the daemon refuses an `approved` answer to it. The next request tries to create the key again, so a person who created the PIN can approve it. Other failures (the person cancelled creating the key) are retried after 10 minutes.
- Remaining risk: the daemon does not check Windows Hello attestation (`GetAttestationAsync`), so it accepts any RSA key of at least 2048 bits that comes from the helper it started, without proof that Windows Hello holds it.
- Remaining risk: the helpers still read COM registrations from the person's own `HKCU\Software\Classes` (on Windows 11, OLE's drag and drop extension `{9FC8E510-A27C-4B3B-B9A3-BF65F00256A8}`), at High integrity as much as just above Medium. The Microsoft-signed-only load policy stops any other DLL planted there (Code Integrity event 3033, nothing runs); what is left is a program of the person pointing that entry at a DLL Microsoft signed.
- Remaining risk: the agent's `.msh` (server address and group) stays readable by the person, so a copy of the agent could enrol as a new device of the group; it cannot act as this device, and the 30 second check ends the copies it recognizes.
- The note `Primeiro, a sua chave de aprovação` sits at the top of the screen and the request dialog moves there and stops staying on top while Windows asks for Hello, so the system's PIN panel is never hidden behind them. Creating the key waits up to 3 minutes for the person.

### The window

- The request is a Windows 11 dialog (WPF on .NET 10 with the system's Fluent theme, `ThemeMode="System"`, published self-contained because the Fluent theme does not exist in the .NET Framework that ships with Windows): the app icon and `IT Support` in the title bar, the title, `Ninguém entra neste computador sem o seu ok.`, a card with the email from the grant in bold with `✓ conferido`, the panel's display name smaller as `<name> · nome informado pelo painel` and the reason, the 30 minute note, and a command area with `Permitir` (accent, default, on the left) and `Recusar` (Escape and the close button). Light and dark follow Windows.
- The helper waits for the screen to unlock before showing anything (`WTSSessionInfoEx` and the session switch events).
- During a window, a notification area icon shows `Suporte de TI com acesso até HH:MM`. Clicking it opens a small panel near the clock with `Suporte de TI com acesso`, `<verified email> · <action> · até HH:MM` and `Encerrar agora`. Windows 11 hides new icons; the helper marks its own icon as shown in the taskbar settings only when the person never chose. On a fresh Windows 11 26H2 the icon still showed under the hidden icons arrow the first time.
- The text follows the Screenbook proposal `passkey-no-painel`, screen `computador-porteiro-windows`.

### The agent switch

- The agent is the service `Mesh Agent` (checked on a Windows Server 2025 test machine with the agent from MeshCentral 1.3.1: LocalSystem, automatic start, `C:\Program Files\Mesh Agent\MeshAgent.exe`). Installers with our name keep the service name and put the agent in `C:\Program Files\<company>\Mesh Agent\`; the guard reads the executable from the service, so both work.
- Open: start type demand, then start. Close: start type disabled, stop (after 20 seconds the service process is ended), and end every process that runs the agent outside the service: the service's executable, any `MeshAgent.exe` or `<GUARD_AGENT_NAME>.exe` in another folder, and any file with the same size and SHA-256 under another name. When the service is missing or cannot be read, Close still ends those processes, using `C:\Program Files\Mesh Agent\MeshAgent.exe` as the agent, and logs `agent-executable-fallback` and `agent-close-failed` with the service error. `guard uninstall` sets the start type back to automatic and starts it.
- The agent's identity (the `.db` file named after its executable, such as `MeshAgent.db`: the device certificate and key) is readable by every local user in a default agent install, so a user program could start a copy of the agent as this device. `guard install` and then the daemon at every 30 second check, open window or not, set that file to SYSTEM and Administrators only (`D:P(A;;FA;;;SY)(A;;FA;;;BA)`), so a file the agent rewrites gets locked again; the agent program and its folder keep their permissions. The first time, the file's permissions before the change go to `agent-identity.json` in the data folder; `guard uninstall` puts them back (inherited entries come back from the folder). Logged as `agent-identity-private` and `agent-identity-failed`; `install` logs `agentIdentityLocked`. macOS closes the same file its own way (see the macOS agent switch above).

### Log events

The macOS events (with `account` in place of `uid`), plus `helper-started` (session, user, pid), `helper-start-failed` and `helper-pipe-failed`.

## How the Linux guard holds this contract (v1)

Details the contract leaves open, as `guard/` implements them on Linux. The request checks, the decisions sent to the panel, the panel calls and the logs are the macOS ones unless this section says otherwise.

Tested on Ubuntu 24.04 LTS with GNOME, Kubuntu 24.04 with KDE Plasma, Ubuntu 26.04 LTS with GNOME, Fedora 44 with GNOME on Wayland and SELinux enforcing, and i3 on Ubuntu 24.04 and 26.04. Ubuntu 26.04 and Fedora 44 with GNOME have no X11 session, so MeshCentral cannot show the screen: the agent answers `This platform is configured to use Xwayland`. Any other distribution with systemd, logind and polkit should work, and nobody has tested it. sway and Hyprland take the same path as i3, and nobody has tested them.

### Why polkit, and what it leaves open

The approval has to come from something a program of the person cannot reach. Two ways were weighed.

**polkit (chosen).** The root daemon calls `CheckAuthorization` on the system bus for its own action, `org.example.itsupport.guard.approve`, with `auth_self` for the active local session and `no` for every other session. polkitd runs the desktop's own authentication dialog, which goes through PAM (`/etc/pam.d/polkit-1`, so password or fingerprint when `pam_fprintd` is in the stack). polkitd answers the daemon directly. The system bus only lets root own `org.freedesktop.PolicyKit1`, and the daemon connects to the fixed socket path, not to an address from the environment.

**A key in the TPM (not chosen).** It would need a new secret (a PIN) that nobody has today, no fingerprint, a dialog of our own to type that PIN, a helper with access to the TPM, and an extra path for computers whose TPM is off or missing. The PIN would be typed in the same session as the password, with the same exposure. Its signature would be checked by the same root process, on the same computer, that already trusts polkitd, so it adds no real boundary.

What the approval is tied to:

- **The request.** Each approval is one `CheckAuthorization` call made by the daemon for one request, and its reply comes back on that call. The daemon keeps the request's challenge (id, kind, grant nonce, grant hash, person, issue time, deadline, 16 random bytes) with the running call, and a reply counts only while that challenge is the active one, before its deadline.
- **One use.** The action is `auth_self`, never `auth_self_keep`, so polkit logs `ONE-SHOT` and keeps nothing. The next check needs a new unlock.
- **What the person reads.** The dialog's text comes from the daemon through polkitd (`$(guard.summary)` in the action's message), not from the helper. It holds fixed words and the verified email, reduced to plain email characters, so nothing from the panel can add markup or variables to it.

Before asking, the daemon makes the same call without interaction. If polkit answers `authorized` (a local rule says yes without asking) or offers no challenge, the request is refused and logged as `approval-denied`. The account's line in `/etc/shadow` is checked too: an empty password is refused, because the unlock would prove nothing.

The subject of the call is a process of the person inside the logind session's scope, chosen by the daemon from the session's cgroup. It is never the helper. The subject `unix-session` cannot be used: on polkit 124 (Ubuntu 24.04) it aborts polkitd.

A session with no polkit agent (i3, sway, Hyprland) gets one from the helper, for this one call:

- polkit answers the interactive call at once with `authorized: false, challenge: true`. Only then does the daemon send `agent` to the helper, with the subject process.
- The helper registers an agent for that process, not for the session, and answers `agent-ready`. The daemon repeats the call, and polkitd calls `BeginAuthentication` on the helper.
- The helper answers only `org.example.itsupport.guard.approve`, and only when the identities polkit offers include the person's own uid.
- polkit gives an agent none of the caller's details, only `polkit.caller-pid` and `polkit.subject-pid`, so `guard.id` and `guard.nonce` never reach it. The daemon's second call therefore ends `guard.summary` with `it-support-guard:<id>:<nonce>`, the same id and nonce as its `agent` message. The helper refuses any call that does not end in that mark, and removes the mark before showing the text. polkit takes details only from root, so a program of the person cannot write the mark. The desktop's own dialog never gets the mark, because the first call goes without it.
- The password goes to polkit's own program: `/run/polkit/agent-helper.socket` where polkit 127 has it, otherwise the setuid `polkit-agent-helper-1`. That program runs PAM and talks to polkitd. The agent never judges the password and tells polkitd nothing, because `AuthenticationAgentResponse2` is root only.
- Three tries. Cancelling answers `Error.Cancelled`. The daemon sends `agent-stop` when the call ends.
- The trust stays in polkitd. A false `agent-ready` only leads to a second call, and the answer to that call also comes from polkitd.
- If neither polkit program is usable, or nothing can ask for the password, the helper answers `agent-failed`. The daemon logs `approval-unavailable`, the request expires, and the person reads `Este computador não conseguiu pedir a sua confirmação, então o acesso não foi aprovado.` Nothing is approved.

What stays open:

- **Anyone who has the password can approve.** Under X11 any program of the person can read the keyboard, including what is typed in the dialog or in `sudo`. Such a program can then run `polkit-agent-helper-1` with that password. A person in `sudo` who has typed the password has already given that program root, so this adds nothing to what the password gives. Wayland closes the keyboard path; a fingerprint means no password is typed for the approval.
- **`sudo` without a password makes every program of the person root**, and root can remove the guard. The guard cannot defend against that, and it does not try.
- **A fake dialog.** A program of the person can register its own polkit agent for the subject process (or, on KDE, kill the agent and replace it). On a session with no polkit agent it does not need to replace anything, and the guard's own window is a plain terminal or dialog that any program can imitate. It sees the request and can draw a dialog of its own to steal the password. It cannot answer polkit: `AuthenticationAgentResponse2` is root only, and `polkit-agent-helper-1` needs the real password or a real touch on the reader, so a false text can still ask for that touch.
- **A copy of the identity file made before the guard was installed.** The file was readable by everyone until then. The guard closes it from install on and cannot reach copies.
- **A rewritten copy of the agent.** The loop finds copies by hash and by strings of the agent's own code. A program that changes those strings and has its own node identity is not found; it never had this computer's identity either.

### Files and names

- Program: `/opt/it-support-guard/guard` and `guard-helper`, root-owned, 0755.
- Data: `/var/lib/it-support-guard/` (0700) holds `config.json`, `device-key.pem`, `installed.json`, `window.json`, `revoked.json`, `agent-identity.json` (the identity file's path and original mode) and `agent-binary.json` (the agent's path, size and sha256). All root-owned, 0600.
- Logs: `/var/log/it-support-guard/`, folder 0700, files 0600, same rules as macOS.
- Socket: `/run/it-support-guard/helper.sock`.
- Units: `it-support-guard.service` in `/etc/systemd/system`, and the user unit `it-support-guard-helper.service` in `/usr/lib/systemd/user`, enabled globally under `default.target`, so the user manager starts it at login with or without a desktop. i3 and sway never start `graphical-session.target`. The helper finds the session when a request arrives, in the environment of a process of the person (`DISPLAY`, `WAYLAND_DISPLAY`, `XAUTHORITY`, `XDG_CURRENT_DESKTOP`, `PATH`, `TERMINAL`). It is outside the trust boundary, so a false value only breaks its own window.
- polkit action: `/usr/share/polkit-1/actions/org.example.itsupport.guard.policy`.
- Package: `guard-linux.tar.gz` with `amd64/` and `arm64/` at its root, each with `guard` and `guard-helper`, static, every entry owned by root.
- Install, as root: `scripts/install-linux.sh <package> <config.json> <sha256>`. The sha256 is required. The script copies the package into a new folder under `/opt` only root can use (not `/run` or `/tmp`: Ubuntu mounts `/run` `noexec` once the computer boots through an initramfs), checks the sha256 on that copy, extracts that copy with `tar --no-same-owner` and writes `config.json`. `guard install` then checks that its own files belong to root, removes from the data folder everything that does not belong to root (reported as `removed` in the log), copies the two programs into place, and registers the units and the polkit action. Running sessions get the helper through their user manager, reached with `runuser`, because `systemctl --user --machine` fails on Fedora 44. Each call goes with an empty environment, `--no-block` and a limit of 10 seconds, so a frozen user manager cannot hold install or uninstall, and root's environment never reaches the person. A call that fails is logged under `helperProblems`.

### The helper and its socket

- The helper is outside the trust boundary. It shows the request and passes clicks on. On `approved` it asks the daemon to start the unlock, nothing more. The worst a program of the person can do with a connection of its own is refuse, end a window, or start the system dialog, whose text it does not control.
- The socket is 0666 inside a root-owned 0755 folder. The daemon reads `SO_PEERCRED`, refuses root, and requires `/proc/<pid>/exe` to be the installed helper. That is a filter: a program of the person can run the real helper as its child and take its socket with `pidfd_getfd`.
- The daemon decides who is at the computer from logind, not from the helper: the active session of `seat0`, of class `user`, local, not root, not locked (`LockedHint`). Requests wait while the screen is locked.
- No variable from the person's environment is read by the daemon. It runs from systemd with `NoNewPrivileges`, `PrivateTmp` and `UMask=0077`, and runs nothing in the person's session.

### The window

- `zenity` on GNOME and other GTK desktops (libadwaita alert), `kdialog` on KDE, chosen by `XDG_CURRENT_DESKTOP` when the request arrives. With neither, the helper opens a terminal of the machine and asks there, which is what a bare window manager gets. There is no web view. If nothing can be shown, or the dialog dies in an unexpected way, the helper answers `unavailable`: the request expires, the person is told when that is possible, and no code path treats a failure as an approval.
- Order: title, `Ninguém entra neste computador sem o seu ok.`, the email from the grant in bold with `✓ conferido`, the panel's display name smaller as `<name> · nome informado pelo painel`, the reason, then the 30 minute note. Text from the panel is escaped for each dialog's markup.
- `Permitir` starts the system dialog. Cancelling it brings the request back.
- A `screen` request in a Wayland session says so in bold, `A tela não vai aparecer para o suporte`, and tells the person to choose the Xorg or X11 session at the login screen, or, when the computer has no such session (Ubuntu 26.04 with GNOME), that the screen cannot be shown. The other kinds do not need X11 and say nothing. The session type comes from logind.
- During a window, a StatusNotifierItem shows `changes-allow-symbolic`; its menu holds `Suporte de TI com acesso`, `<verified email> · <action> · até HH:MM` and `Encerrar agora`. KDE shows it in the tray and Ubuntu's GNOME shows it through its AppIndicator extension. On a GNOME without that extension, or on a bare window manager, whose bar does not show the item, a window with the same text and an `Encerrar agora` button stays open until the end, and comes back if closed. In a terminal, Enter is that button.

### The agent switch

- The agent is the system unit `meshagent.service`, whatever the file is called. Its executable is read from the unit's `ExecStart` at every check, so `/usr/local/mesh_services/Example/meshagent/HelpAgent` and the default `/usr/local/mesh_services/meshagent/meshagent` both work. If the unit is gone the guard uses the path saved in `agent-binary.json`, then the default path, and logs `agent-executable-fallback` with the reason.
- Open: `systemctl enable` and `start`. When the agent was stopped, every leftover copy is killed first, so the new agent starts its screen process clean. A running agent is left alone, so a second approval or a daemon restart does not cut a session.
- Close: `systemctl disable`, `stop --no-block`, then `kill --kill-who=all --signal=SIGKILL`, so a slow agent cannot hold the daemon's loop.
- The 30 second loop looks at every process, whoever runs it, and kills what is the agent: the same file, the same name, the same sha256 even after the file is deleted (it reads `/proc/<pid>/exe`), or an executable up to 64 MiB holding the agent's own code strings. The guard's binary does not hold those strings as a whole. If such a process is the main process of another system unit, that unit is disabled and stopped too. A copy started inside some other service (a cron job, for example) is killed alone, so a program of the person cannot use the guard to stop a service. The hash and the path survive the unit's removal in `agent-binary.json`. Each kill is logged as `agent-stray-killed`; in `security.log` it counts under the same budget as unsigned request events, because a program of the person can cause it.
- The screen process runs as the person, under the agent's unit, started by the agent for each session and gone when the session ends. There is no per-user helper to keep, unlike macOS.
- The identity file `<executable>.db` is set to 0600 at install, again by the loop if it changes (`agent-identity-private`), and gets its original mode back at uninstall. A symbolic link in its place is refused.

### Log events

The macOS list, plus: `approval-asked`, `approval-denied`, `approval-dismissed`, `approval-unavailable`, `approval-result-ignored`, `agent-stray-killed`, `agent-identity-private`, `agent-identity-failed`. `approval-denied`, `approval-dismissed` and `approval-unavailable` follow the request: always kept for a verified grant, under the budget for a `self` request. Approval keys do not exist on Linux, so their events never appear. polkit writes its own line for each success to the system journal (`gain ONE-SHOT authorization for action org.example.itsupport.guard.approve`).
