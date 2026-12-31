# Contributing

Thanks for helping. This guide covers how the code is laid out, how to run it on
your machine, and what a pull request needs.

## Layout

| Folder | What it is |
|---|---|
| `agent/` | The service: the panel API, the Slack bot, the AI agent and its tools, and the MeshCentral client (TypeScript on Node 22, SQLite through `node:sqlite`) |
| `panel/` | The panel (Vite, React, TypeScript), built into static files the agent serves |
| `meshcentral-server/` | The MeshCentral server image: a pinned release, the accounts it needs, and `bootstrap.js`, which creates the device groups and gives each account only the rights it uses |
| `android/` | The phone app: the upstream MeshCentral Android agent plus our support commands, applied as an overlay and patches |
| `deploy/` | A reference deployment with Docker Compose, and the Slack app manifest |
| `docs/` | Deployment guide and media for the README |

The parts that touch a device are worth reading before you change anything:
`agent/src/mesh.ts` (the control channel and per-device command queue),
`agent/src/tools.ts` and `agent/src/phone-tools.ts` (what the AI may do),
`agent/src/phones.ts` (the fixed list of phone commands and their argument
checks) and `agent/src/api/http.ts` (who is signed in, and the login proxy's
signature).

## Requirements

- Node.js 22 or newer and pnpm 10 (`corepack enable`)
- Docker, for the images and the reference deployment
- For the Android app: JDK 17 and the Android SDK

## Run the panel with the demo

```sh
cd panel && pnpm install && pnpm build
cd ../agent && pnpm install && pnpm demo
```

Open http://localhost:8080. The demo serves a fictional company with devices,
inventory and history, and needs no MeshCentral server, no Slack and no
AI key. `pnpm dev` in `panel/` gives hot reload on http://localhost:5173 against
it.

## Run it against a MeshCentral server

`deploy/compose` starts MeshCentral, the agent, the login proxy and the TLS edge
together; `docs/deployment.md` walks through it. To run only the agent on your
machine against a server you already have:

```sh
cd agent
MESH_URL=https://devices.example.com MESH_USER=support-bot MESH_PASS=... \
PANEL_DEV_OPERATOR=you@example.com PANEL_DB=.scratch/panel.db pnpm start
```

`PANEL_DEV_OPERATOR` names the signed-in operator when there is no login proxy in
front. The agent refuses to start with it when `NODE_ENV=production`.

`pnpm cli "the test PC can't open slack"` drives the AI from the terminal. To test
against a real machine, enroll a spare PC or a virtual machine from the panel into
the *Test devices* group.

## Tests

```sh
cd agent && pnpm typecheck && pnpm test
cd panel && pnpm typecheck && pnpm test && pnpm build
```

CI runs these and builds both images.

## Pull requests

- One change per pull request, with a description of what changes for the person
  asking for help, for an operator or for someone deploying it, and how you
  checked it.
- Add or update tests for behavior you change. Anything that acts on a device
  keeps the audit trail and the rule that someone reaches only their own devices
  from Slack.
- No comments in code, configuration or scripts: names carry the meaning. Tool
  directives such as `eslint-disable` are the only exception.
- Code, tests, commit messages and documentation are in English. User-facing text
  goes through the dictionaries (`panel/src/locales/` and `agent/src/i18n/`); add
  the English string and its Portuguese in the same change.
- Nothing specific to one deployment (domains, email domains, account ids,
  workspace ids) goes into code: make it configuration.
- Never commit secrets, real people's data, real serial numbers or screenshots
  that show them. Tests and examples use fictional people and `example.com`.
- By contributing you agree that your contribution is licensed under the Apache
  License 2.0.

Security problems go through `SECURITY.md`, not issues.
