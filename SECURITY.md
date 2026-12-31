# Security policy

it-support reaches into a company's computers and phones: it runs commands on
them, shows their screens and keeps the record of who did what. We take reports
about it seriously.

## Reporting a vulnerability

Please report privately through GitHub: open the repository's **Security** tab and
choose **Report a vulnerability**. This opens a private security advisory that
only the maintainers can see.

Do not open a public issue, pull request or discussion for a security problem.

Include what you can of:

- the component (`agent/`, `panel/`, `meshcentral-server/`, `android/`,
  `deploy/`) and the version or commit;
- what an attacker can do and what they need first (a Slack account in the
  workspace, an enrolled device, a panel login, network access to a container);
- steps or a proof of concept.

We will acknowledge the report within three working days, keep you updated while
we fix it, and credit you in the advisory unless you prefer otherwise.

## Scope

In scope, among others:

- acting on a device without being an operator, or from Slack on a device that is
  not the requester's own, including through content the AI reads (a message, a
  photo, a command's output, a request, an inventory note);
- getting a panel request, or a screen socket, accepted without a valid signature
  from the login proxy, or as an operator who is not on the list;
- reaching the MeshCentral console or its control channel through the devices
  host, or signing in to MeshCentral with a password through the paths that stay
  open for devices;
- running anything on a phone outside the fixed list of support commands, or with
  arguments that were not checked;
- changing or deleting the audit trail;
- reading another person's devices or inventory from Slack or through the MCP tools;
- injection through values that come from devices, spreadsheets or people
  (device names, serial numbers, names, notes).

Out of scope: problems that need a malicious operator or administrator of the
deployment, denial of service by volume, and missing hardening headers without a
concrete impact.

## How the design limits damage

- Operators sign in through your identity provider in front of the panel. The
  panel only accepts requests the login proxy signed, so reaching the
  container's port is not enough to claim an identity.
- From Slack, everyone (operators included) reaches only the devices the panel
  lists under their own name. Guests, Slack Connect accounts, bots and removed
  accounts are turned away.
- The bot's MeshCentral account has no file access and cannot create device
  groups. The screen account can only open the remote screen.
- Phones accept only a fixed list of commands, and their arguments are checked
  twice: in the agent and again on the phone.
- From Slack the AI acts on a computer only after the person approves on its
  screen through the access guard, and it changes nothing on a phone. From the
  panel every request carries the operator's passkey signature, which MeshCentral
  checks with `GATE_MODE=enforce` (the default). Every action on a device, by the
  AI or by an operator, is written to an append-only audit trail with who asked,
  why, and the command.
- The MeshCentral web console is closed at the edge. Devices reach only the paths
  they use, and a password sent on those paths is refused.
- Device groups ask the person at the machine before anyone sees the screen,
  except the *Test devices* group, which only notifies.

## Things to know before you deploy

- **Commands the AI writes run with the agent's rights** (SYSTEM on Windows,
  root on macOS), as with any remote management tool. By default each one also
  waits for an operator to approve it, in Slack or in the panel. That approval is
  a second look, not a cryptographic control: it rides on the operator's Slack
  account or panel session. What holds against a stolen account is the access
  guard on the computer and the passkey signature MeshCentral checks; keep
  `GATE_MODE=enforce` and install the guard. With `AI_RUNS_COMMANDS=true` the AI
  skips the operator's click on the devices of the person who asked; every command
  still lands in the audit trail with its reason.
- **Prompt injection.** The AI reads text it does not control: the person's
  message, photos, program names, Wi-Fi names and command output. The scope to the
  requester's own devices is enforced in code, not in the prompt, so manipulated
  text can at most act on the requester's own devices. Through the MCP server, each
  tool acts only for the person who opened the request it names.
- **Joining a device group needs only its id**, which travels in every invite and
  installer link. A device that joins is untouchable until an operator confirms
  whose it is, and an enrollment is held when more new devices arrive than were
  invited. Check the name, model and serial before you confirm.
- **Every operator can act on the whole fleet** from the panel. Keep the operators
  list short and the accounts behind it protected by a second factor.
- **The MeshCentral admin** is a break-glass account. Keep its console reachable
  only from the machine, set a second factor on first sign-in, and store its
  password with your other secrets.
- **Back up the MeshCentral data volume.** It holds the agent certificate; losing
  it means enrolling every device again.

## Supported versions

Only the latest commit on `main` receives fixes.
