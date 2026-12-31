# Features and limits

it-support is built on [MeshCentral](https://github.com/Ylianst/MeshCentral), the
open-source remote management server, for the agents on the devices, the command
channel and the remote screen. This repository adds the AI, the panel, the inventory
and the guard rails.

## What it does

- **An AI that investigates.** From the panel, an operator asks it about a device.
  On Windows, macOS and Linux it runs ready-made checks (internet and work sites,
  disk, memory, installed programs, network, updates) and, when none fits, writes a
  PowerShell, zsh or bash command that an operator approves with one click, in Slack
  or in the panel. Or let it run them by itself. On Android it uses a fixed list of
  support commands.
- **Your own request board.** A direct message to the Slack bot is handed to your
  board through a signed webhook. An agent of yours can then work on it through the
  MCP server, where each tool acts only for the person who opened the request. Without
  a board, the bot answers that it could not deliver the message.
- **Windows, Macs, Linux and Android phones.** Enroll a PC or a Mac with an installer
  link, a Linux computer with one Terminal command, a phone with a QR code. A new
  device waits for an operator to confirm whose it is before anyone can act on it.
- **The person at the computer says yes.** The access guard (`guard/`) keeps the
  MeshCentral agent off until the person approves on their own screen, with Windows
  Hello, Touch ID or their password, for 30 minutes. The person sees who asks and
  why, and can end the access at any time.
- **Every action signed.** Operators sign in with a passkey, and each action on a
  computer carries a short grant signed by that passkey. MeshCentral itself checks
  the signature, so a stolen panel session cannot act on a device.
- **The remote screen in the panel.** Operators see and control a PC or a Mac, and
  watch a phone, without ever holding a MeshCentral password. The device group
  decides whether the person must accept first.
- **Inventory.** Everything the company bought, with holdings and loans, parts,
  depreciation, a replacement score for notebooks, an equipment term people accept
  in Slack, spreadsheet import with a line-by-line review and undo, and Excel export.
- **A log you can trust.** The audit trail is append-only in the database itself.

| | |
|---|---|
| ![A device: health, readings, the person, actions with their gate, and its history](media/device.jpg) | ![The inventory with value, replacement priority and who has each item](media/inventory.jpg) |
| **Each device and its person.** Read-only checks, a notice on the screen, the AI on request, the remote screen, and its history. | **The inventory.** Laptops, phones, monitors, peripherals and SIM cards, who has them, what they are worth and which laptops to replace first. |

![The log of everything the AI and the operators did](media/log.jpg)

**Everything on record.** Every check, command, screen session and hand-over, by the
AI or an operator, in a log that cannot be edited.

## How it works

```mermaid
sequenceDiagram
  actor O as Operator
  participant A as it-support
  participant M as MeshCentral
  participant D as A laptop
  actor P as Its person
  O->>A: "Slack won't load on this laptop" (Ask the AI)
  A->>P: approval window on their screen (access guard)
  P-->>A: allow
  A->>M: run the internet check
  M->>D: PowerShell, read only
  D-->>A: slack.com resolves to 0.0.0.0 (hosts file)
  A-->>O: a command to remove the entry waits for approval
  O->>A: approve
  A->>M: remove the entry and flush DNS
  A-->>O: the result, in the panel and the log
```

- `agent/` is one Node.js service: the panel API, the Slack bot (Socket Mode, so
  nothing in Slack needs to reach you), the AI agent (the `ai` SDK through the
  Vercel AI Gateway), the MCP server and the MeshCentral client.
- `panel/` is a React app the service serves, behind your company login
  (oauth2-proxy with Google or any OpenID Connect provider). The panel accepts only
  requests the proxy signed.
- `meshcentral-server/` is MeshCentral with the accounts and device groups the
  service needs, and nothing more: the bot has no file access, and the web console
  is closed at the edge.
- `android/` is the MeshCentral Android agent with a few support commands added.
- `guard/` is the access guard for macOS, Windows and Linux, in Go, with native
  approval dialogs; [`guard/GUARD.md`](../guard/GUARD.md) is its contract.

## Known limits

- On Android, lock, restart and clearing an app's data need the app to be the
  device owner, which needs a factory reset and the managed QR from the panel.
  Reading that QR on the welcome screen is tested only on an emulator so far. Lost
  mode and app allow-lists are out of scope.
- The Mac installer is not notarized yet, so the person opens it once through
  System Settings, Open Anyway.
- On Linux the remote screen works only in an X11 session, not in Wayland.
- The guard's dialogs and the Android app follow the language of the device only in
  part: the app has English and Brazilian Portuguese, the guard only Brazilian
  Portuguese for now.
- One instance per company: one Slack workspace, one MeshCentral server.
