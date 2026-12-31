# Signed grants for it-support (v1)

Shared contract between the panel (agent/ + panel/) and the MeshCentral gate (meshcentral-server/).
Goal: nothing reaches a company computer unless a present person signed it with a passkey
(operator, in the panel) or the device's owner accepted it on the device screen (Slack path, later stage).
A stolen Google account, Slack account or the MeshCentral passwords in the vault must not be enough.

## Keys

- Operators register WebAuthn passkeys in the panel. The panel stores the credential and its public key as a JWK.
- A key is trusted by the gate only if it is a root key or carries an approval signed by a root key.
- Root keys: env `GATE_ROOT_KEYS` on the MeshCentral container, JSON array of
  `{ "credentialId": "<b64url>", "owner": "<email lowercase>", "jwk": { ...public JWK... } }`.
  Only the panel owner's keys go there (by PR, public keys only).
- An owner and a grant's `op` hold only lowercase ASCII letters, digits and `._%+-` around one `@`. The gate and the guard use the same rule, so no invisible or right-to-left character reaches a window.
- Supported algorithms: ES256 (P-256, `kty: EC`), RS256 (`kty: RSA`), EdDSA Ed25519 (`kty: OKP`).
- Canonical JWK = `JSON.stringify` of the JWK with only the public members, keys sorted alphabetically
  (EC: crv,kty,x,y · RSA: e,kty,n · OKP: crv,kty,x). `jwkHash` = b64url(sha256(canonical JWK)).

## Grant

Canonical JSON, exactly these keys in this order, no whitespace (`JSON.stringify` of an object built in this order):

```
{"v":1,"op":"<operator email lowercase>","cred":"<credentialId b64url>","node":"<full MeshCentral node id 'node//...'> or null","scope":"device"|"screen"|"key","detail":"<string, max 300 chars>","exp":<unix seconds>,"nonce":"<b64url of 16 random bytes>"}
```

- WebAuthn challenge bytes = sha256(UTF-8 bytes of the canonical grant string). The browser signs with
  `navigator.credentials.get({ publicKey: { challenge, rpId, allowCredentials: [cred], userVerification: 'required' } })`.
- `scope`:
  - `device`: commands on that node (runcommands, msg console for phones, toast/notify). Max lifetime 15 min.
    `detail` = what the operator approved, human readable (e.g. `diagnose`, `ask: <problem>`, `phone: lock`, `notice: <title>`).
  - `screen`: opening one remote screen tunnel (msg type tunnel) to that node. Max lifetime 2 min.
  - `enroll`: panel only, never sent to the gate. `node` is null, `detail` = `android managed: phone` or
    `android managed: test`. It lets one operator make one managed phone QR. Single use, max lifetime 5 min.
  - `key`: `node` is null. `detail` = `approve:<credentialId>:<jwkHash>:<owner email>` or `revoke:<credentialId>`.
    Must be signed by a root key. Max lifetime 5 min.
- A grant is valid until `exp` for its node and scope (a `device` grant covers the several commands of one
  diagnosis or one AI session). A `key` grant is single use (nonce remembered until exp).

## What travels to MeshCentral

Any command sent on control.ashx that the gate checks may carry an extra property:

```
"grant": {
  "grant": "<the canonical grant string>",
  "credentialId": "<b64url>",
  "authenticatorData": "<b64url>",
  "clientDataJSON": "<b64url>",
  "signature": "<b64url>"
}
```

## Verification (panel and gate do the same, independently)

1. Parse `grant.grant`; check `v === 1`, shape, `exp > now`, `exp - now <= max(scope)`.
2. `credentialId === grant.cred`; the key exists, is trusted, its owner === `grant.op`.
3. clientData = JSON of b64url-decoded clientDataJSON: `type === 'webauthn.get'`,
   `challenge === b64url(sha256(grant string))`, `origin === GATE_ORIGIN` (e.g. `https://it.example.com`).
4. authenticatorData: first 32 bytes === sha256(GATE_RP_ID) (e.g. `it.example.com`); flags byte (index 32) has UP (0x01) and UV (0x04).
5. Signature over `authenticatorData || sha256(clientDataJSON bytes)` with the JWK
   (ES256 signature is DER encoded; RS256 PKCS#1 v1.5 SHA-256; EdDSA raw).
6. For the command: `grant.node` must equal the command's target node (every node in `nodeids` for runcommands/toast),
   and the scope must match the action.

## Key management command (gate)

New control.ashx action `signedgate`:
- `{ action: 'signedgate', op: 'keys' }` → returns trusted keys (credentialId, owner, approvedAt, approvedBy), no auth beyond login.
- `{ action: 'signedgate', op: 'addkey', key: { credentialId, owner, jwk }, grant: <key grant approve:...> }` → stores the key if the grant is valid and signed by a root key.
- `{ action: 'signedgate', op: 'revoke', credentialId, grant: <key grant revoke:...> }`.
Store: JSON file on the MeshCentral data volume (path from env `GATE_KEYS_FILE`, default under meshcentral-data).

## Guard group move (gate)

A computer with the access guard sits in its own device group, whose consent only notifies
(`Guarded Macs`, `Guarded Windows PCs`, `Guarded Linux`). The guard already asked the person and opened the window on
the computer, so MeshCentral does not ask a second time. The bot has no right to move devices between groups;
the gate moves them itself, and only with an operator's signature for that device.

New `signedgate` op:

```
{ action: 'signedgate', op: 'guard', nodeid: '<node//...>', system: 'mac' | 'windows', grant?: <device grant> }
```

Tightening needs no signature, loosening does:

- Without `grant`, the request may only move the device from the guarded group back to its open group. That
  only gives the person's consent prompt back, so any logged-in user may ask for it (the panel does it when a
  guard goes silent). It goes through the same pair check as a signed move.
- A request that carries a `grant` is always checked as below; a wrong grant is refused, never treated as a
  request without one.
- With a grant: it is a `device` grant for exactly `nodeid`, signed by a trusted key (root or approved), with detail
  `guard install` (to enter the guarded group) or `guard forget` (to leave it).
- The grant moves once: its nonce is stored with the key-grant nonces in the keys file, so a restart does not
  reopen it. The same `guard install` grant still covers the install commands on that device until it expires.
- The move only goes between fixed pairs, and the gate knows them by group id, never by name:

  | `system` | Open group | Guarded group |
  | --- | --- | --- |
  | `mac` | `MESH_MACS_GROUP` (`Macs`) | `MESH_GUARDED_MACS_GROUP` (`Guarded Macs`) |
  | `windows` | `MESH_PC_GROUP` (`Windows PCs`) | `MESH_GUARDED_PC_GROUP` (`Guarded Windows PCs`) |
  | `linux` | `MESH_LINUX_GROUP` (`Linux`) | `MESH_GUARDED_LINUX_GROUP` (`Guarded Linux`) |

  Bootstrap pins the ids in `guard-groups.json`, next to the keys file (`GATE_GUARD_GROUPS_FILE` overrides it):
  `{ "v": 1, "pairs": { "mac": { "open": "mesh//…", "guarded": "mesh//…" } } }`. On every start it keeps a pinned
  id while that group exists; otherwise it pins the one group with that name, and when no group or more than one
  has the name, that pair stays unpinned and bootstrap logs why. A group that an admin creates later with the same
  name is never part of the pair. The gate reads the file at each move and refuses the move when the file is
  missing or not valid or the system is not pinned, before it spends the grant. A pair is pinned only when both of
  its groups exist.
  `guard install` moves from the open group to the guarded one, `guard forget` the other way. A device in any
  other group (`Test devices`, a second `Guarded Macs`) is not moved.
- Checked in every mode, `off` and `log` included, like key management.
- A valid request becomes a MeshCentral `changeDeviceMesh` for that one node and the pinned target group id, so
  MeshCentral's own move code runs (database, connected agent, events). The gate removes every other field of
  the command. Inside `changeDeviceMesh` two rights checks also accept a move the gate authorized for that
  same command object: the target must be the authorized group, the device's current group must be the other
  half of the pair, both compared by id. A `changeDeviceMesh` sent by a user without a grant gets no help from the gate.
- Replies: a refused request gets `{ action: 'signedgate', op: 'guard', result: 'Refused by the signed gate: <reason>' }`;
  an allowed one gets MeshCentral's `changeDeviceMesh` reply (`ok`, `Device already in correct group`,
  `Permission denied` when the device is not in the starting group, `Unknown device group` when the pinned group
  no longer exists).
- Log: one line for the request (`op: guard`, `signed`, `from`, `to`, `operator`, `credential`, `detail`) and one for the
  move inside MeshCentral (`action: changeDeviceMesh`, `from`, `fromName`, `to`, `verdict`). `from` and `to` are group ids.

Bootstrap creates `Guarded Macs`, `Guarded Windows PCs` and `Guarded Linux` with consent 7: they notify, never ask and have no privacy bar. The person just
approved the window, the guard shows it in the menu bar (macOS), near the clock (Windows) or on the screen (Linux) with its own way to end it, and macOS shows its capture
indicator, so a dialog in the middle of the screen adds nothing. No computer group has the bar; the open groups still ask
before a session (consent 63), which is what a device falls back to when its guard is lost. The pins file is
not signed: it lives with the keys file on the data volume, which only the MeshCentral container writes.

The panel asks for the move right after it stores the key printed by `guard install` (a second step of the install
job, with the same grant) and right after an operator forgets a guard (with the `guard forget` grant). A failed
move leaves the guard as it is, marks that job step as failed and is written to the Registro.

The panel also watches the guarded groups every 30 seconds. A device there whose agent is online while its guard
has been silent for more than 5 minutes, or whose agent stays online for more than 90 seconds outside an open
window (not counting the first 3 minutes after the install, when the guard keeps the agent on so the install
can answer), goes back to its open group at once, without a signature. The panel marks the guard as gone on the
device page, writes it to the Registro and tells the operators in Slack. This covers a person who uninstalls the
guard and a guard that stopped: while the gate only logs, a device without its guard in the group that only
notifies would have no consent at all. Reinstalling the guard clears the mark and moves the device back with
the new `guard install` grant.

## Commands without a grant to a guarded device

On a guarded computer the guard keeps the agent off until the person approves on the computer, so the guard
is the gate there. A device command (scope `device`, never `screen`) that carries no `grant` passes in every
mode when every target node is on the gate's guarded list, and is logged with verdict `allowed-guarded`.

- A node enters the list only through a `signedgate` `guard` move with a valid `guard install` grant for that
  node. The entry keeps that grant envelope.
- It leaves the list on a `guard forget` move, on a move without a grant back to the open group, on any
  `changeDeviceMesh` or `removedevices` a user sends for it, when MeshCentral does not carry out the install
  move (the device was not in the open group, or the target was not the guarded group), and when the key that
  signed its `guard install` is revoked. Each removal is logged as `guarded device forgotten` with the reason.
- The list is `guardedNodes` in the keys file. At start each entry is checked again: the grant must be a
  `device` grant for that node with detail `guard install`, signed by a key trusted now. Its `exp` is not
  checked. An entry that fails is dropped and logged as `stored guarded device dropped`, so editing the file
  cannot add a device.
- A grant that is present but wrong is judged as before: it is never treated as no grant.
- The `ready` line counts the list as `guardedDevices`.

A device that was already in a guarded group before this list existed is not on it. A new `guard install`
from the panel puts it there, because the panel asks for the move again and MeshCentral answers
`Device already in correct group`.
Until then, in `enforce`, the Slack AI cannot act on it without an operator's passkey.

## Modes

env `GATE_MODE`: `off` | `log` | `enforce` (default `enforce`; `log` only by explicit choice, for example while the root keys are being set up).
- `log`: verify everything, never block, write one JSON line per decision to stdout prefixed `[signed-gate]`
  (action, user, node, verdict, reason). No secrets, no full scripts (a sha256 of the script is fine).
- `enforce`: refuse what fails, reply to the caller with the same shape MeshCentral uses for errors on that action
  plus a clear `result`/`error` text, and log. Tunnels opened through `msg` carry only the remote desktop protocol.

## Addition: free phone reads (decided by the owner)

Android phones get read-only commands through `msg` type `console`. These pass WITHOUT a grant, in every mode,
because the panel reads them when a phone enrolls and reading battery, storage and network stays free.

- Unsigned `msg` `console` passes only when `value` is exactly one of `support-device`, `support-battery`,
  `support-storage`, `support-memory`, `support-network`, `support-apps`, or `support-apps <filter>` with
  `<filter>` matching `/^[A-Za-z0-9._-]{1,80}$/`.
- Everything else on `msg console` (`support-lock`, `support-reboot`, `support-clear-app-data ...`,
  `support-open-app-settings ...`, `alert "..." "..."`) still needs a `device` grant for that node.
- These reads are logged with verdict `allowed-read`. Computer agents have no `support-*` console command, so
  the same strings do nothing there.

## How the gate holds this contract

The gate is `signed-gate.js`. `patch-meshcentral.js` runs at image build time, adds one call into the gate at
each entry point below and copies the gate next to MeshCentral. The build fails when:

- the MeshCentral version is not the one the gate was reviewed against (1.3.1),
- an anchor line is missing or appears more than once,
- `meshuser.js` has a user action that the gate never classified,
- the files were already patched.

The same step replaces the welcome text of the Mac installer (`macosinstaller.js`), which MeshCentral hardcodes in English, with Portuguese. That line is not part of the gate, but the build fails the same way if it changes.

It also gives the root agent its own `HOME`, `agent-home` in the agent's folder, with an empty
`Library/Safari/CloudTabs.db`. At every start the agent tests Full Disk Access by opening that file under `HOME`,
and opens System Settings on that list if it cannot. With the guard the agent starts on each approval, so the
window opened each time. Opening our own empty file passes the test and grants no permission. Only the root agent
runs the test, so the screen helper's LaunchAgent stays as it was.

The Mac package carries the Apple and the Intel agents (ids 29 and 16) and its postinstall keeps the one for the
Mac. The universal agent is never installed: Screen Recording granted to it does not match the running process,
and the viewer sees only the desktop background.

With `lockAgentDownload`, MeshCentral hands a configured installer only to a web session whose account has
the "edit group" right on that group. No account the panel holds has it, and giving it would let the panel
change the consent of the groups. The build changes those three checks (Windows installer, Mac package, Linux
`.msh`) to the "remote control" right, which the panel account already has. Agents ask for their own update on the
agent-only port, which has no web session at all; stock MeshCentral reads `req.session.userid` there and throws,
so the build makes the two locked-download checks treat a missing session like a session without a user, and
the update is then judged by its `aupd` cookie.

MeshCentral checks a list of modules with exact versions at every start and runs `npm install` when one
differs. The build rewrites that list to the versions the image installed, so a security override such as
node-forge 1.4.1 does not make the server try npm, fail without network and exit.

`start.sh` runs `node node_modules/meshcentral/signed-gate.js check` before MeshCentral starts, so a bad
`GATE_MODE`, `GATE_ORIGIN`, `GATE_RP_ID`, `GATE_ROOT_KEYS` or keys file stops the pod instead of starting an
unchecked server.

Details the contract leaves open, as the gate implements them:

- Log lines are `[signed-gate] {json}` with `action`, `user`, `node`, `scope`, `verdict`
  (`allowed`, `allowed-read`, `would-refuse`, `refused`), `reason`, and, when a grant was read, `operator`,
  `credential` and `detail`. Scripts and console values appear only as `payloadSha256`. Tunnel addresses
  (which hold the relay cookie) and signatures are never logged.
- A refused command gets `{ action, responseid?, tag?, result: "Refused by the signed gate: <reason>" }`.
- The gate removes `grant` from every command it checked, so the grant never travels to the agent.
- A `screen` grant opens only the desktop: the tunnel address must carry `p=2`, it may not carry
  `tcpport`/`udpport`, and in `enforce` the tunnel tells the agent to accept only protocol 2
  (`soptions.usages = [2]`), so the same grant cannot become a terminal or a file session.
- Actions that the gate does not know are refused in `enforce` (default deny).
- RSA keys need at least 2048 bits.
- `signedgate` `keys` also returns `root` per key and the gate `mode`. Key management checks signatures in
  every mode, `off` and `log` included.
- The keys file keeps, for each approved key, the root-signed approval it was added with. At start the gate
  checks every approval again against the current `GATE_ROOT_KEYS` and drops keys whose approval does not
  verify, so editing the file cannot add a key, and removing a root key also removes the keys it approved.
  Used key-grant nonces are kept in the same file until they expire, so a restart does not reopen a replay.
- In the deployment the keys file is `/data/signed-gate/keys.json`: on the data volume, outside
  `meshcentral-data`, so a MeshCentral backup restore cannot replace it.

## Entry points in MeshCentral 1.3.1

### Gated control.ashx actions (`meshuser.js` `processWebSocketData`)

| Action | Scope | Target node |
| --- | --- | --- |
| `runcommands`, `toast`, `poweraction`, `wakedevices`, `uninstallagent`, `updateAgents`, `uploadagentcore`, `sendmqttmsg`, `oneclickrecovery` | device | every entry of `nodeids` |
| `getClip`, `setClip`, `software`, `amt`, `pushmessage`, `pushconsole`, `plugin` | device | `nodeid` |
| `distributeCore` | device | every `nodes[]._id` |
| `meshmessenger` to a device (no `userid`) | device | `nodeid` |
| `msg` type `tunnel` | screen | `nodeid` |
| `msg` any other type (`console`, `ps`, `services`, `openUrl`, ...) | device | `nodeid`, except the free phone reads above |
| `meshamtpolicy`, `serverupdate`, `addplugin`, `installplugin`, `reloadplugin` | none | always refused in `enforce`: group-wide or server-code actions cannot carry a node grant |

### Patched inside `changeDeviceMesh`

The `MESHRIGHT_MANAGECOMPUTERS` check on the target group and the `MESHRIGHT_EDITMESH` check on both groups
also accept a guard group move the gate authorized (see "Guard group move"). The build finds these two lines
only between `case 'changeDeviceMesh':` and `case 'removedevices':`, because the same rights line appears in
other actions.

The remaining 1.3.1 actions (listing, users, groups, rights, invite links, 2FA, notes, shares, server status)
pass untouched. Bootstrap uses `meshes`, `createmesh`, `editmesh`, `addmeshuser`, `users` and `edituser` and
keeps working in `enforce`.

### Gated entry points opened by URL

These cannot carry a grant. In `enforce` they are refused; in `log` they are logged as `would-refuse`.

| File and function | Entry point |
| --- | --- |
| `meshrelay.js` `obj.sendAgentMessage` | `meshrelay.ashx` with routing in the cookie (`nodeid` + `tcpport`, used by web RDP, web SSH and the web relay through `apprelays.js`), with `nodeid` + `tcpport`/`udpport` in the URL, and guest device sharing links |
| `meshdesktopmultiplex.js` `obj.sendAgentMessage` | the same routing cases when the desktop multiplexer is on |
| `meshdevicefile.js` `obj.sendAgentMessage` | `devicefile.ashx` file download from a device |
| `webserver.js` route middleware | `uploadfilebatch.ashx` (push files to devices), `uploadmeshcorefile.ashx` (custom agent code), `oneclickrecovery.ashx`, `webrelay.ashx` and `webider.ashx` (Intel AMT) |

The browser half of a relay (`meshrelay.ashx` with `nodeid` and `id`, without a port) is not refused: it only
joins the tunnel that a gated `msg` `tunnel` asked the agent to open. The agent half of every relay
(`rauth`) is untouched.

### Not gated, and why

- `agentdisconnect`, `removedevices`, `removeDeviceShare`: they drop a connection or a record, they do not
  make the agent act on the device.
- `getcookie`, `webrelay`, `createDeviceShareLink`: they only create a cookie or link; the tunnel that uses
  it is refused by URL.
- `changeDeviceMesh`, `editmesh` consent: admin configuration, kept open as decided. Someone with the admin
  password can still move a device into the group that does not ask the owner, but still needs a grant to
  act on it. The bot can move a device only through the guard group move above.
- `localrelay.ashx` (off in WAN-only mode), `mstscrelay.ashx`, `sshrelay.ashx` and the web relay server
  reach a device only through `meshrelay.ashx`, which is gated.
- Peer servers (`multiserver.js`) and MeshCentral's own agent maintenance are server to server, not user
  paths.
