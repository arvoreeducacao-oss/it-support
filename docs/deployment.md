# Deploying it-support

This guide runs it-support for real: your own MeshCentral server, the panel behind
your company login, the Slack app and the AI. `deploy/compose/` is a working
reference on one machine with Docker. A Kubernetes deployment follows the same
shape; the rules that matter are listed under [The edge](#the-edge).

If you only want to look around, `pnpm demo` in `agent/` runs the panel with a
fictional company and no server at all (see the README).

## The shape

```mermaid
flowchart LR
  subgraph Internet
    op([Operator's browser])
    dev([PCs, Macs, phones])
    slack([Slack])
  end
  subgraph Edge["TLS edge (Caddy)"]
    panelHost["panel host"]
    devicesHost["devices host"]
  end
  subgraph Private["private network"]
    proxy["oauth2-proxy<br/>company login + signature"]
    agent["agent<br/>panel API, Slack bot, AI"]
    mesh["MeshCentral<br/>4430 control · 4431 agents"]
  end
  op --> panelHost --> proxy --> agent
  dev --> devicesHost -->|"agent paths only"| mesh
  agent -->|"bot and screen accounts"| mesh
  agent <-->|"Socket Mode"| slack
```

Two host names, both on one TLS edge:

- **The panel host** (`PANEL_HOST`) goes only to oauth2-proxy. It signs operators
  in with your identity provider, lets through only the emails in the operators
  file, and signs every request it forwards (`GAP-Signature`). The panel refuses
  any request that was not signed with `PROXY_SIGNATURE_KEY`, so reaching the
  agent's port from inside the network does not let anyone name themselves an
  operator.
- **The devices host** (`DEVICES_HOST`) goes to MeshCentral, but only for the
  paths devices use. MeshCentral's own web console is closed: operators work in
  the panel, and the MeshCentral admin is a break-glass account reached from the
  machine itself.

The agent talks to MeshCentral on the private network with two accounts that
`meshcentral-server/` creates on first start: the **bot** (diagnostics, commands,
inventory, invites; no file access) and the **screen** account (remote screen
only). Their rights are set by `meshcentral-server/bootstrap.js` on every start.

Slack uses Socket Mode, so nothing in Slack needs to reach your network.

## Before you start

- A machine with Docker and ports 80 and 443 reachable from the internet, and
  two DNS names pointing at it.
- An OpenID Connect login for your company (Google Workspace, Microsoft Entra ID,
  Okta, Keycloak and so on) where you can register a web client.
- For the AI: a key for the [Vercel AI Gateway](https://vercel.com/ai-gateway)
  (`AI_GATEWAY_API_KEY`). `AGENT_MODEL` picks the model.
- For Slack: permission to install an app in your workspace.

## Run it with Docker Compose

```sh
cd deploy/compose
cp operators.example.txt operators.txt
touch .env && chmod 600 .env
```

Write the settings in `.env`, one `NAME=value` per line. The steps below cover the
ones you need to start, and [The variables in `.env`](#the-variables-in-env) lists
them all. Git ignores `.env` and `operators.txt`.

1. **Names.** Set `PANEL_HOST`, `DEVICES_HOST`, `COMPANY_NAME`, `LOCALE` (`en` or
   `pt-BR`), `TIMEZONE` (your office's IANA time zone, for IT hours and deadlines)
   and `ASSET_TAG_PREFIX` in `.env`. Leave `AI_RUNS_COMMANDS=false` to approve
   every command the AI writes; see `SECURITY.md` before you set it to `true`. Put the operators' emails in `operators.txt`, one
   per line, and the ones who may mark test devices in `PANEL_ADMINS`.
2. **Secrets.** Generate each one and paste it into `.env`:

   ```sh
   openssl rand -hex 16                    # COOKIE_SECRET
   echo "sha256:$(openssl rand -hex 32)"   # PROXY_SIGNATURE_KEY
   openssl rand -base64 30                 # MESH_ADMIN_PASSWORD, MESH_BOT_PASSWORD, MESH_SCREEN_PASSWORD
   ```

   MeshCentral requires passwords of 16 characters or more.
3. **Login.** Register a web client in your identity provider with the redirect
   URL `https://PANEL_HOST/oauth2/callback`. For Google, set `LOGIN_PROVIDER=google`;
   for anything else, `LOGIN_PROVIDER=oidc` and `LOGIN_OIDC_ISSUER_URL`. Fill
   `LOGIN_CLIENT_ID` and `LOGIN_CLIENT_SECRET`.
4. **Start.**

   ```sh
   docker compose up -d --build
   docker compose logs -f meshcentral agent
   ```

   The first start creates the three MeshCentral accounts, the device groups
   (*Windows PCs*, *Macs*, *Android phones*, *Test devices*) and the bot's rights,
   then the panel says `panel on 0.0.0.0:8080`. Caddy gets the certificates.
5. **Sign in** at `https://PANEL_HOST` and open **Enroll** to add the first device.

### The variables in `.env`

These are required. Docker Compose stops and names the one that is missing.

| Variable | What it is |
|---|---|
| `PANEL_HOST` | The panel's host name, such as `it.example.com` |
| `DEVICES_HOST` | The host name devices connect to, such as `devices.example.com` |
| `LOGIN_CLIENT_ID`, `LOGIN_CLIENT_SECRET` | The web client you registered in your identity provider |
| `COOKIE_SECRET` | Encrypts the login cookie |
| `PROXY_SIGNATURE_KEY` | Signs each request from the login proxy to the panel, as `sha256:<secret>` |
| `MESH_ADMIN_PASSWORD`, `MESH_BOT_PASSWORD`, `MESH_SCREEN_PASSWORD` | The passwords of the three MeshCentral accounts |

These are optional.

| Variable | Default | What it is |
|---|---|---|
| `LOGIN_PROVIDER` | `google` | `google` or `oidc` |
| `LOGIN_OIDC_ISSUER_URL` | empty | The issuer's address; needed with `oidc` |
| `OPERATORS_FILE` | `./operators.txt` | The file with the operators' emails |
| `PANEL_ADMINS` | empty | Emails of the operators who approve passkeys and mark test devices, comma-separated |
| `COMPANY_NAME` | empty | The company name in messages and screens |
| `COMPANY_LEGAL_NAME` | `COMPANY_NAME` | The legal name in the equipment term |
| `LOCALE` | `en` | `en` or `pt-BR` |
| `TIMEZONE` | `UTC` | The IANA time zone for IT hours, deadlines and dates |
| `CURRENCY` | `USD` (`BRL` in Portuguese) | The currency of inventory values |
| `ASSET_TAG_PREFIX` | `IT` | The prefix of asset tags, as in `IT-0108` |
| `AI_GATEWAY_API_KEY` | empty | The key for the AI |
| `AI_RUNS_COMMANDS` | `false` | `true` lets the AI run commands without an operator's approval |
| `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` | empty | The Slack app; without them the bot is off |
| `SUPPORT_OPERATORS`, `SUPPORT_REQUESTERS` | empty | Who may use the bot, by Slack member id |
| `ANDROID_APP_ID` | `org.example.itsupport` | The package name of your Android build |
| `ANDROID_SIGNING_CERT_SHA256` | empty | The SHA-256 of the certificate that signs the APK; without it there are no managed phones |
| `GUARD_NAME` | `IT Support Guard` | The name of the access guard on the computers |
| `GATE_MODE` | `enforce` | `log` records unsigned actions instead of refusing them |
| `GATE_ROOT_KEYS` | `[]` | The root public keys, copied from **Settings, Passkeys**, as JSON on one line |
| `MESH_ADMIN_USER`, `MESH_BOT_USER`, `MESH_SCREEN_USER` | `admin`, `support-bot`, `support-screen` | The names of the three MeshCentral accounts |

`compose.yml` passes only these to the services. To use another variable from
[configuration](configuration.md), such as `AGENT_MODEL`, add it to `environment` in
the `agent` service.

### The Slack app

Create the app from `deploy/slack-manifest.yml` (api.slack.com → Create an app →
From a manifest), install it, then:

- `SLACK_BOT_TOKEN`: the bot token (`xoxb-…`) from *OAuth & Permissions*.
- `SLACK_APP_TOKEN`: an app-level token (`xapp-…`) with `connections:write`, from
  *Basic Information*.
- `SUPPORT_OPERATORS`: the operators' Slack member ids, comma-separated.
- `SUPPORT_REQUESTERS`: who else may ask the bot for help; `*` for every full
  member of the workspace, empty for operators only. Guests and people from other
  companies through Slack Connect are always turned away.

Run `docker compose up -d` again. Everyone reaches only the devices the panel
lists under their name in **People**.

#### Handing a channel to another service

A Slack app in Socket Mode splits its events between its connections, so only
this bot connects to the app. When another service of yours should answer in one
channel through the same app, the bot relays that channel to it instead of
answering with the AI:

- `SLACK_RELAY_URL`: where the service receives the relayed payloads (`POST`).
- `SLACK_RELAY_CHANNELS`: the channel ids it owns, comma-separated. A mention of
  the bot there goes to the service as Slack sent it.
- `SLACK_RELAY_ACTIONS`: the action ids of the service's buttons. A click goes to
  the service only when the message is in one of its channels.
- `SLACK_RELAY_SECRET`: a shared secret. Each request carries
  `x-relay-timestamp` (Unix seconds) and `x-relay-signature`,
  `v1=` plus the hex HMAC-SHA256 of `v1:<timestamp>:<body>`. Without it nothing
  is sent. The service must check the signature and the time before acting.

The service posts back with the app's bot token. Keep the app-level token only
here, so no second connection can open.

### The Android app

Phones run the MeshCentral Android agent with the support commands in `android/`.
Build it with `android/build.sh` (see `android/README.md`); `APP_ID` and `APP_NAME`
give the app your own package name and name. Then put the APK where the panel
serves it to people without a login, `PANEL_ANDROID_APP` (default
`/data/downloads/it-support-test.apk` inside the agent's volume), at the path
`PANEL_APP_PATH` (default `/app/it-support.apk`).

Each phone pairs with a one-time code from the panel, which it trades at
`POST /android/v1/enroll` for MeshCentral's pairing link. A build with
`ALLOWED_SERVER_HOSTS` pairs only with those servers.

A factory-reset company phone can also be set up as device owner from a QR in
**Enroll**: the app can then lock, restart and clear apps, and the person cannot
uninstall it. Give the agent `ANDROID_APP_ID` (the `APP_ID` of your build) and
`ANDROID_SIGNING_CERT_SHA256` (the SHA-256 of the certificate that signs the APK);
without the fingerprint the panel offers no managed QR.

### Passkeys and signed actions

Operators sign in to the panel with a passkey after the company login, and every
action on a computer carries a grant signed by that passkey. Passkeys are bound to
the panel's address, `https://PANEL_HOST`. The first passkey of a `PANEL_ADMINS`
operator becomes the root key; every other passkey waits until a root key approves
it in **Settings, Passkeys**.

MeshCentral checks those signatures itself, and refuses what is not signed
(`GATE_MODE=enforce`, the default). Until it knows your root keys it refuses every
action on a device, so do this once, before enrolling devices: sign in, register
your passkey, copy the root keys from **Settings, Passkeys** into `GATE_ROOT_KEYS`
in `.env` (public keys only) and run `docker compose up -d` again. `GATE_MODE=log`
only records what it would refuse and lets it through; use it only by choice and
only for a short setup window. With the gate enforcing, a stolen panel session or
MeshCentral password cannot act on a device without a passkey. `meshcentral-server/SIGNED-GATE.md` is the contract.

### The access guard

With the guard installed, a computer's MeshCentral agent stays off until the
person approves each access on their own screen. The panel installs it when an
operator confirms a new computer. `guard/README.md` builds the packages and
`guard/GUARD.md` describes what runs on the computer. To install under your own
name, build the packages with the `GUARD_*` variables in `guard/README.md` and
give the panel the same `GUARD_NAME`.

## The edge

Whatever runs your TLS edge, keep these rules. `deploy/compose/Caddyfile`
implements all of them.

| Request | Goes to |
|---|---|
| Panel host, anything | oauth2-proxy |
| Devices host: `/agent.ashx`, `/meshrelay.ashx`, `/agenttransfer.ashx`, `/agentdownload.ashx`, `/meshagents` only with an `auth` query parameter (agent updates), and `/devicefile.ashx` as a WebSocket | MeshCentral's agent port (4431), which serves nothing else |
| Devices host: `GET /health.ashx` | MeshCentral (4430) |
| Panel host: `GET /install/<enrollment>/<target>` and the Android app path, each with a one-hour signed link | the panel, without a login; the panel checks the link |
| Panel host: `POST /android/v1/enroll`, and `GET`/`POST` under `/guard/v1/` | the panel, without a login; the panel checks the one-time code or the device key |
| `/meshrelay.ashx` with an `X-MeshAuth` header or a `user` query parameter | refused (403): MeshCentral accepts a password there, and devices never send one |
| Devices host, anything else | refused (403): the MeshCentral console stays closed |

Also:

- MeshCentral runs in TLS offload mode and trusts `X-Forwarded-*` only from the
  edge (`tlsOffload` in the compose `meshcentral` config). Make your edge replace
  `X-Forwarded-For` instead of appending to it; Caddy does by default.
- `certUrl` lets MeshCentral learn the edge's certificate, so agents can check it
  without turning the check off. When the certificate renews, agents reconnect.
- Connections stay open for a long time. Give the edge an idle timeout of an hour
  or more; MeshCentral pings every 60 seconds (`agentPing`, `browserPing`).
- One replica of each. The Slack app holds a single Socket Mode connection and
  each volume has one owner.

## Data and backups

- `agent-data` holds the panel's SQLite database (`panel.db`): people, device
  profiles, inventory, settings and the append-only audit trail.
- `meshcentral-data` holds MeshCentral's database and its **agent certificate**.
  Losing it means enrolling every device again, so back it up. To have MeshCentral
  write a daily encrypted backup, add `autoBackup` to its config and set
  `MESH_BACKUP_ZIP_PASSWORD` (see `meshcentral-server/render-config.js`).

## Break-glass admin

The MeshCentral admin account exists for emergencies only. Its console is bound
to the machine (`127.0.0.1:4430`): open an SSH tunnel and sign in with
`MESH_ADMIN_USER` and its password. Set up a second factor on first sign-in;
the config forces it.

## Updating

`git pull && docker compose up -d --build`. A new agent image restarts the panel
and ends any open remote screen session; a new MeshCentral image disconnects every
device for about a minute.
