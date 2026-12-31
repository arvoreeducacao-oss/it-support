# Configuration

The service reads these environment variables. `deploy/compose/compose.yml` sets the
ones the reference deployment needs.

| Variable | What it is |
|---|---|
| `MESH_URL`, `MESH_USER`, `MESH_PASS` | The MeshCentral server and the bot account |
| `MESH_PUBLIC_URL` | The address devices reach, used in enrollment links (default `MESH_URL`) |
| `MESH_SCREEN_USER`, `MESH_SCREEN_PASS` | The screen account; without it the remote screen is off |
| `MESH_PC_GROUP`, `MESH_MACS_GROUP`, `MESH_LINUX_GROUP`, `MESH_PHONE_GROUP`, `MESH_TEST_GROUP` | Device group names (defaults *Windows PCs*, *Macs*, *Linux*, *Android phones*, *Test devices*) |
| `MESH_GUARDED_PC_GROUP`, `MESH_GUARDED_MACS_GROUP`, `MESH_GUARDED_LINUX_GROUP` | The groups of computers with the access guard (defaults *Guarded Windows PCs*, *Guarded Macs*, *Guarded Linux*) |
| `PANEL_URL` | The panel's public address, for links the bot and the AI hand out; required in production |
| `PANEL_ORIGIN`, `PANEL_PASSKEY_RP_NAME` | The address passkeys are bound to (default `PANEL_URL`) and the name the browser shows |
| `PANEL_PASSKEY_REQUIRED` | `false` turns passkeys off for local runs; production requires them |
| `GUARD_ROOT_KEYS_FILE`, `GUARD_PACKAGES` | The root keys file the guard trusts and the folder with the guard packages |
| `SUPPORT_AGENT_NAME` | The MeshCentral agent's file name on Macs, as people see it in System Settings (default `meshagent`) |
| `PANEL_PROXY_SIGNATURE_KEY` | The login proxy's signature key; required in production |
| `PANEL_ADMINS` | Operators who may mark test devices |
| `AI_RUNS_COMMANDS` | `true` lets the AI run commands and phone actions on the requester's own devices by itself; otherwise every one waits for an operator's approval (the default) |
| `AI_GATEWAY_API_KEY`, `AGENT_MODEL` | The AI key and model |
| `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` | The Slack app; without them the bot is off |
| `SUPPORT_OPERATORS` | Operators' Slack member ids |
| `MCP_PORT`, `MCP_HOST` | A separate listener for the IT tools as an MCP server at `/mcp`, for an outside agent; off when `MCP_PORT` is unset |
| `POLEN_JWKS_URL`, `POLEN_ISSUER`, `POLEN_AUDIENCE`, `POLEN_AGENT_SUBJECTS` | Who may call the MCP server: an ES256 token from that issuer, for that audience, whose subject is in the list |
| `PROPOLIS_MCP_URL`, `PROPOLIS_TOKEN`, `PROPOLIS_BOARD` | The request board the MCP tools read: every tool takes a request id and acts only for the person who opened it in a direct message to the bot (board default `ti`) |
| `TICKETS_RELAY_URL`, `TICKETS_RELAY_SECRET` | The request board that receives every direct message to the bot, signed; without it the bot answers that it could not deliver the request |
| `SUPPORT_REQUESTERS` | Who else may ask the bot; `*` for everyone in the workspace |
| `SUPPORT_LOCALE`, `PANEL_LOCALE` | `en` (default) or `pt-BR`, for the bot and the panel; the panel follows the browser when unset |
| `SUPPORT_COMPANY_NAME`, `PANEL_COMPANY_NAME`, `SUPPORT_COMPANY_LEGAL_NAME` | The company name in messages and screens, and the legal name in the equipment term |
| `SUPPORT_TIMEZONE` | The IANA time zone for IT hours, deadlines and dates (default `UTC`) |
| `PANEL_CURRENCY` | Currency for inventory values (default `USD`, `BRL` in Portuguese) |
| `ASSET_TAG_PREFIX` | Prefix of asset tags, as in `IT-0108` (default `IT`) |
| `APPROVAL_FORBID_SELF` | `true` stops whoever asked for a command from approving it |
| `DATA_DIR`, `PANEL_DB`, `PANEL_ANDROID_APP` | Where the database, attachments and the Android app live |
| `PANEL_APP_PATH` | The public path the Android app downloads from (default `/app/it-support.apk`); the login proxy must let it through |
| `DOWNLOAD_FILE_NAME` | The name the app and the PC and Mac installers download as, as in `it-support.apk` and `it-support-<device>.pkg` (default `it-support`) |
| `ANDROID_APP_ID`, `ANDROID_SIGNING_CERT_SHA256` | The Android app's package name (default `org.example.itsupport`) and the SHA-256 of its signing certificate; without the fingerprint there are no managed phones |

## The demo

`pnpm demo` in `agent/` starts fresh every time. `DEMO_KEEP=1` keeps the data between
runs, `PORT` changes the port, and `SUPPORT_TIMEZONE` (America/New_York by default)
moves the company's IT hours. The remote screen is the one thing the demo cannot show.
