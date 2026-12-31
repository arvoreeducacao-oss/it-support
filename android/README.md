# Android phones

The phone side of the remote IT support. It is the open-source
[MeshCentral Android agent](https://github.com/Ylianst/MeshCentralAndroidAgent)
(Apache-2.0) with a small set of support commands added on top. The phone pairs
with the **same MeshCentral server** the Windows PCs use, and the **same AI
agent** in Slack drives it, with the same guard rails.

## Why this agent

| | This agent | Google Android Management API | Headwind MDM |
|---|---|---|---|
| See the screen, with the person's consent | yes | no | paid editions |
| Battery, network, storage, apps, on demand | yes | periodic reports | partial |
| Lock, restart, clear an app's data | yes, device owner only | yes | yes |
| Lost mode, app allow-list | no | yes | yes |
| Needs a factory reset | no (yes for device owner) | yes | yes |
| New thing to run | one app | a Google enterprise account | a Java server and database |

It is the only option that shows the screen and answers diagnostics on demand,
and it reuses the server, the approval gate and the audit trail we already have.
What it does not do (lost mode, allow-listing apps across a fleet) is what the
Google Android Management API does; that is the next step if the company wants
fleet policies.

## What we change in the upstream agent

We do not vendor the upstream code. `build.sh` clones it at a pinned commit,
copies our files over it, deletes the two upstream Firebase files and applies
small patches in order, so our own code stays easy to review and to rebase. Each
patch is made against the tree the previous ones leave behind.

```
android/
  build.sh                     clone upstream at UPSTREAM_COMMIT, overlay, delete, patch,
                               set APP_ID and APP_NAME, build
  overlay/.../SupportCommands.kt     the support commands (below)
  overlay/.../SupportAdminReceiver.kt  device admin receiver, for device owner mode
  overlay/.../support_device_admin.xml the one admin policy we use (force-lock)
  overlay/.../support_icon*, mipmap-anydpi/  the panel's icon, for the app
  overlay/.../values-pt-rBR/strings.xml  every text the person sees, in
                                     Brazilian Portuguese
  patches/support-commands.patch     routes unknown console commands to
                                     SupportCommands, adds the receiver and
                                     QUERY_ALL_PACKAGES, removes the photo,
                                     audio and storage permissions, turns
                                     automatic connection on by default, and
                                     names the app "IT Support" (`APP_NAME`
                                     at build time changes it)
  patches/close-capture-request.patch  closes Android's "start recording or
                                     casting" request when the operator's
                                     screen session ends before the person
                                     answers, and never starts sharing
                                     without a screen session waiting
  patches/string-resources.patch     moves the texts the upstream code writes
                                     inline (dialog titles, the alert title,
                                     the notification channel names) into
                                     string resources, so they follow the
                                     phone's language
  patches/system-bars.patch          keeps the app clear of the status and
                                     navigation bars (Android 15 draws apps
                                     edge to edge)
  patches/stop-sharing-button.patch  a Stop button on the sharing notice
  patches/remove-firebase.patch      removes the upstream Firebase project,
                                     which belongs to the upstream package
  patches/managed-device.patch       QR provisioning as device owner, the app's
                                     own screen prompt when Android would not
                                     ask, no automatic consent, one viewer at a
                                     time, pairing locked once a managed phone
                                     is paired
  patches/server-pin.patch           refuses pairing links to servers outside
                                     ALLOWED_SERVER_HOSTS
  overlay/.../ManagedDevice.kt       device owner policies and the enrollment
                                     code exchange
  overlay/.../ManagedSetupActivity.kt  the provisioning screens Android 10+ asks
                                     a device owner app for
  overlay/.../ScreenConsent.kt       the app's own screen prompt
```

The app follows the phone's language. It is in English by default and in
Brazilian Portuguese on a phone set to Portuguese (Brazil): the main screen
(*Não cadastrado*, *Conectado*, *Desconectado*, *Conectar*), the QR reader
(*Voltar*), the menu, the settings, the pairing dialogs and the names of the
app's notification channels. Upstream's German translation stays for the texts
it already covers. To add a language, add a `values-<language>/strings.xml` to
the overlay with the same names. The bot's phone notice falls back to the
deployment's language (`SUPPORT_LOCALE`) when the model sends it empty.

While the screen is shared, the notice sits at the top of the notification
shade, open, with a *Stop* button (*Parar* in Portuguese). Tapping it stops
sharing and closes the operator's screen session, so the operator never watches
a frozen picture; the phone stays connected, and the next request asks the
person again. Before, the only way out was the system's list of active apps,
which stops the whole app.

The upstream agent asks for photos, audio and storage so an operator can browse
files. Support never needs that, so the patch removes those permissions: the
person is not asked, and nobody can read their files through the agent.

The upstream agent also ships with automatic connection off, so after any
restart of the MeshCentral server a phone stays disconnected until the person
opens the app and taps Connect. The patch turns it on by default; the person can
still turn it off in the app's settings.

The person reads the app's name when the operator asks to see the screen
("Start recording or casting with …?"), on the home screen, in the permission
screens and in the list of apps. Upstream calls it "MeshCentral Agent", which
says nothing to them, so the app is named "IT Support" and uses the panel's
icon. Set `APP_NAME` when you build to use your own name, for example
`APP_NAME="Northwind IT" ./build.sh release`. The notice shown while the screen
is shared carries the same name and the panel's icon, in English or in
Portuguese following the phone's language.

### Support commands

They run as MeshCentral console commands. The AI never sends free text to the
phone: it picks from a fixed list in `agent/src/phones.ts`, and every argument is
checked twice (in the agent and on the phone).

| Command | Kind | What it does |
|---|---|---|
| `support-device` | read | model, Android version, security patch, uptime, support mode |
| `support-battery` | read | charge, charging state, health, temperature, battery saver |
| `support-storage` | read | free and total internal storage |
| `support-memory` | read | available and total memory |
| `support-network` | read | active network, internet validated, metered, and whether work sites resolve and answer (Google, Slack, WhatsApp, Meet) |
| `support-apps [filter]` | read | installed apps with version and last update; with a filter, system apps too |
| `support-open-app-settings <package>` | change | opens that app's settings page on the screen, so the person can force-stop it or clear its cache |
| `support-lock` | change, device owner | locks the screen now |
| `support-reboot` | change, device owner | answers, then restarts the phone 3 seconds later |
| `support-clear-app-data <package>` | change, device owner | clears an app's data; the person signs in again |

Every "change" command goes through `phone_action` in the AI agent, which waits
for an operator's approval in Slack or in the panel before it runs, unless the
deployment sets `AI_RUNS_COMMANDS=true`. Either way it lands in the audit trail.

## Two levels of support

**Regular app (no reset).** Install the APK, scan the pairing QR code, tap
Connect. The phone gets the read-only diagnostics, the screen view and on-screen
messages. Changes are limited to opening an app's settings page.

**Device owner (company phones, set up once from a factory reset).** The same
app becomes the phone's device owner, which unlocks lock, restart and clear app
data. On a phone with no accounts (a test phone or emulator) this is one command:

```bash
adb shell dpm set-device-owner org.example.itsupport/com.meshcentral.agent.SupportAdminReceiver
```

Use your own `APP_ID` in place of `org.example.itsupport`.

On a real phone the path is QR provisioning on the first setup screen, described
in the next section.

## Managed phones (device owner by QR)

A company phone is reset, someone taps six times on the welcome screen, and the
phone reads a QR code from the panel (**Enroll**, *Factory-reset company phone*).
Android downloads the app from the panel's APK address (`PANEL_APP_PATH`, by
default `/app/it-support.apk`, behind a one-hour link), checks that it is signed
by your key, and makes it the device owner. The app then trades the one-time code
from the QR for the pairing link and connects by itself.

The panel offers the managed QR only when it knows two things about your build:

| Panel setting | Value |
|---|---|
| `ANDROID_APP_ID` | the same `APP_ID` the APK was built with (default `org.example.itsupport`) |
| `ANDROID_SIGNING_CERT_SHA256` | the SHA-256 of the certificate that signs the APK. Unset, managed phones are off |

### What the QR carries

| Extra | Value |
|---|---|
| `PROVISIONING_DEVICE_ADMIN_COMPONENT_NAME` | `<APP_ID>/com.meshcentral.agent.SupportAdminReceiver` |
| `PROVISIONING_DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION` | the panel's APK, behind a one-hour link |
| `PROVISIONING_DEVICE_ADMIN_SIGNATURE_CHECKSUM` | SHA-256 of the signing certificate (`ANDROID_SIGNING_CERT_SHA256` on the panel), so the QR keeps working across app versions |
| `PROVISIONING_LEAVE_ALL_SYSTEM_APPS_ENABLED` | `true`: camera, gallery and the other system apps stay |
| `PROVISIONING_ADMIN_EXTRAS_BUNDLE` | `<APP_ID>.ENROLL_URL`, the panel's enrollment address, and `<APP_ID>.ENROLL_CODE`, a one-time code |

The QR never carries the group id or the server hash, which together are a
lasting credential to join the group. The regular pairing link uses the same
one-time code. The code is 32 random bytes, stored only
as a hash, valid for one phone within the enrollment's hour, and dead once used,
once the operator generates another QR or once the enrollment takes a device.
Making a QR needs an operator signed in to the panel and, with passkeys
required, a passkey signature (`enroll` scope, single use). The phone redeems
the code at `POST /android/v1/enroll`, the one public route it adds; wrong codes
answer 404. There is no attempt limit: the code is 256 random bits, so guessing
is out of reach, and a shared limit would let anyone block every enrollment.

`ORGANIZATION_NAME` at build time is the name Settings shows as the phone's
manager (default *Your organization*).

### What device owner gives support on Android 9

Measured on an Android 9 emulator, the oldest Android the app is tested on,
unless noted.

| | Android 9 as device owner |
|---|---|
| Uninstall the app | blocked: *Uninstall* is grey and `adb uninstall` fails |
| Force stop or clear the app's data in Settings | blocked: both buttons are grey for the device owner |
| Remove the app as administrator | not offered in Settings; only a factory reset removes it |
| Lock, restart, clear another app's data | yes (already in the app) |
| Permissions without a tap | yes, for its own runtime permissions. On Android 9 the app has none to grant; it grants notifications on 13+ and local network on 17+ |
| Pair without the person | yes, through the code in the QR. After that, the app's menu hides *Setup Server* and *Clear Server*, so nobody with the phone in hand can point it to another server. A managed phone that never paired (an expired code) can still pair with the regular QR |
| Organization name and support messages | yes: Settings shows the phone as managed by `ORGANIZATION_NAME` |

### What stays impossible

- **Watching the screen without the person.** No device owner policy approves
  screen capture. Android asks every time, with one hole on Android 9: its prompt
  has a *Don't show again* box, and once ticked Android stops asking. The
  app closes that hole: when Android would not ask, the app shows its own
  *Share your screen?* with *Allow* and *Refuse*, every session. The
  automatic consent setting is gone from the app, and a second viewer while the
  screen is shared is refused instead of joining without a prompt.
- **Turning Accessibility on.** A device owner cannot enable an accessibility
  service on Android 9; it can only limit which ones may be enabled. Remote
  control (tapping on the phone) would need one, turned on once by the person.
  The app stays view-only. Android 9 has no "restricted settings" for apps from
  outside the store (that arrived in 13).
- **Staying connected.** The connection still lives in the app's screen, as
  below. Device owner does not change that; a foreground service is the next
  step.
- **Stopping a factory reset.** Possible with a policy, deliberately not set:
  phones are reset to hand them over, and a reset only removes support.

### Tested

On an Android 9 Google Play emulator against a local MeshCentral 1.3.1 and the
local panel: the panel made the QR; the app as device owner redeemed the code
through a public https tunnel, paired, connected and arrived in the panel, which
showed it as managed by the company; uninstall, force stop and clear data were
blocked; the first screen request showed Android's prompt with *Don't show
again*, ticked and accepted; the next request showed the app's own prompt,
*Refuse* ended it with no picture, *Allow* showed the screen, and the
operator cancelling closed the prompt; a second viewer was refused while the
first watched. The regular pairing link paired a phone from a tap and from
*Manual Server Setup*, and the same link a second time answered that the
enrollment expired or was already used. Reading it with the camera was not run:
the emulator's camera scene keeps the poster out of view.

The emulator image forces its setup wizard off, so the six taps and the QR
scan did not run there: the app became device owner with `dpm set-device-owner`
and the code was placed where provisioning leaves it. Reading the QR on the
welcome screen is still to be proven on a real phone.

## Build and pair

```bash
export ANDROID_HOME=~/Library/Android/sdk JAVA_HOME=<a JDK 17>
./android/build.sh debug   # prints the path of android/build/it-support-debug.apk
adb install android/build/it-support-debug.apk
```

Three settings, read from the environment, make the app yours:

| Setting | Default | What it sets |
|---|---|---|
| `APP_ID` | `org.example.itsupport` | the package name (Android's `applicationId`) |
| `APP_NAME` | `IT Support` | the name on the home screen, in the screen-sharing prompt and on the sharing notice |
| `ORGANIZATION_NAME` | `Your organization` | the name Settings shows as the manager of a managed phone |

```bash
APP_ID=com.northwind.itsupport APP_NAME="Northwind IT" ORGANIZATION_NAME=Northwind ./android/build.sh release
```

The default `APP_ID` is a placeholder. Pick a name under a domain you own and
keep it: see [Package name](#package-name). Give the panel the same value as
`ANDROID_APP_ID`.

Pairing uses a link the panel makes for each enrollment, in the QR *Enroll*
and in the bot's message: `mc://<panel host>/pair/<code>`. The code is the same
one-time code as the managed QR (see above): it lasts the enrollment's hour, works
for one phone and is spent the first time. The app asks to set up the phone on
`<panel host>` before it spends the code, then trades it at
`https://<panel host>/android/v1/enroll` for MeshCentral's own link
(`mc://<host>:<port>,<server hash>,<group id>`), which never leaves the panel
otherwise. The app reads the link from its QR reader, from a tap on the link
(the `mc` scheme opens the app) or typed in *Manual Server Setup*. It still
accepts MeshCentral's own link, for a server without the panel. To pair an
emulator without a camera, send the link as an intent:

```bash
adb shell "am start -a android.intent.action.VIEW -d 'mc://<panel host>/pair/<code>' org.example.itsupport"
```

An app older than version 31 does not understand the new link: update it first.

`ALLOWED_SERVER_HOSTS` (lowercase hosts, separated by commas) pins a build to
those servers. The pairing link, the link the panel answers with and
MeshCentral's own link must all point to one of them; any other is refused as an
invalid link, and the app stays unpaired. Unset or empty, the build accepts any
server.

```bash
ALLOWED_SERVER_HOSTS=it.example.com,mesh.example.com ./android/build.sh release
```

## Release and signing

A release build needs a signing key, given through `ANDROID_KEYSTORE_PATH`,
`ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`:

```bash
ANDROID_KEYSTORE_PATH=/path/to/release.p12 ANDROID_KEYSTORE_PASSWORD=... \
ANDROID_KEY_ALIAS=... ANDROID_KEY_PASSWORD=... \
APP_ID=com.northwind.itsupport APP_NAME="Northwind IT" \
  ./android/build.sh release   # prints the path of android/build/it-support-release.apk
```

Without those four variables the release build is signed with the debug key,
which is only good for a test.

- Create the key once (for example RSA 4096 in a PKCS12 keystore with `keytool`)
  and keep it in a secret store. It never goes in git or in a lasting file on a
  build machine.
- Never replace the key. A phone only updates an app signed with the key it was
  installed with; losing or replacing the key means everyone uninstalls and
  pairs again.
- Before you publish, check the package name and the signer:
  `aapt2 dump badging <apk>` and `apksigner verify --print-certs <apk>`, both in
  the SDK's `build-tools`.
- Publish the APK where the panel serves it to people without a login
  (`PANEL_ANDROID_APP`, see `docs/deployment.md`). Keep the APK it replaces, so
  you can put it back.

Two builds of the same code are not byte-identical, so publish a new APK only
for a new version.

A release build replaces a debug build of the same package only after the debug
one is uninstalled, because their keys differ.

## Package name

`APP_ID` is the package name. Use a name under a domain you own, so it can be
registered with Google's developer verification. Where Google enforces that
verification on certified Android phones, an app from an unregistered developer
installs only through Android's advanced flow (developer mode, a restart and a
one-day wait); ADB installs, such as emulator tests, are not affected.

Changing `APP_ID` makes a different app. A phone that has the app under another
package name, such as the upstream `com.meshcentral.agent2`, keeps it as a
separate app: uninstall it and pair the new one, and MeshCentral lists it as a
new device.

## What the person on the phone sees

- An app that says *Connected* or *Disconnected* (*Conectado* or *Desconectado*
  in Portuguese). Support only reaches the phone while it is connected; the
  person opens the app and taps *Connect* when they ask for help.
- A message box when support is about to look (`notify_phone`).
- Android's own prompt every time someone wants to watch the screen. The person
  can share the whole screen or a single app, or refuse. The view is watch-only:
  the operator cannot tap on the phone.

## Proven on an emulator (Android 15)

Against a separate test MeshCentral server, with the AI agent's tools:

- pairing, and the phone listed as connected;
- every read diagnostic above;
- a message on the phone screen;
- a rejected `clear_app_data` that never reached the phone, then an approved one
  that cleared the app, both in the audit trail;
- an approved `open_app_settings` that put the app's settings page on the screen;
- lock and restart as device owner (the phone answers first, then restarts
  after 3 seconds), and refusals on a regular app and for a malformed package
  name;
- the screen shown in MeshCentral after accepting Android's prompt;
- with the phone in Portuguese: every screen of the pairing flow in Portuguese,
  the title below the status bar, and the Stop button (*Parar*) on the sharing
  notice ending the sharing and the operator's session while the phone stays
  connected;
- the real model with the bot's own prompt and tools, asked in Portuguese to fix
  a stuck app: it read storage, memory and apps, warned the phone, and asked to
  clear the app's data. Rejected, it ran nothing and offered other paths, each
  needing approval. Approved, it ran once and the phone confirmed it.

## Known limits

- The connection lives in the app's screen. When the phone locks or the app is
  closed, it drops, and the person must reopen the app. Locking and restarting
  therefore end the support session.
- There is no push wake-up. The upstream push setup belongs to its own Firebase
  project and package, so the build removes it. Push wake-up and an always-on
  connection are the next steps before a real fleet, and push needs a Firebase
  project for your own package name.
- QR provisioning as device owner on a real phone is not tested.
- The screen prompt shown by the panel describes the Android 14 dialog; on
  Android 9 the person sees *Start now* or the app's own *Allow*.
- A console reply carries no request id. Commands are serialized per phone, but
  if a command times out and its reply arrives late, the next command on that
  phone can read it. This can only mislabel output; it cannot run anything that
  was not approved.
