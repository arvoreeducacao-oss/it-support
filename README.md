<p align="center"><img src="assets/it-support-icon.png" alt="it-support logo" width="96"></p>

<h1 align="center">it-support</h1>

<p align="center"><b>A self-hosted panel where IT looks after every company computer and phone, with an AI that investigates and fixes them.</b></p>

<p align="center">
  <a href="https://github.com/arvoreeducacao-oss/it-support/releases/download/demo/demo.mp4"><img src="assets/demo-cover.jpg" alt="it-support: every computer and phone, looked after. Watch the 52-second film" width="880"></a>
</p>

- **Ask the AI about a device.** It runs checks, writes a command when none fits, and waits for an operator to approve it.
- **The person says yes first.** With the access guard, remote access stays off until they approve on their own screen.
- **Screen and inventory.** Windows, macOS, Linux and Android, with the remote screen and who has what.
- **Everything on record.** An append-only log, and actions from the panel signed with the operator's passkey.

| | |
|---|---|
| ![The approval window with the command the AI wrote, over the page of the laptop](docs/media/approval.jpg) | ![The inventory with the value, the replacement priority and who has each item](docs/media/inventory.jpg) |
| **Nothing runs until you approve.** The AI only reads until an operator approves its command. | **Who has what.** Every laptop, phone and monitor, what it is worth and where the spare is. |

## Run it

With Node.js 22 or newer and pnpm 10:

```sh
git clone https://github.com/arvoreeducacao-oss/it-support
cd it-support/panel && pnpm install && pnpm build
cd ../agent && pnpm install && pnpm demo
```

Open http://localhost:8080. The demo is a fictional company and needs no MeshCentral
server, Slack or AI key.

In the demo, the AI runs its checks on made-up readings and gives a ready-made answer; the
person's yes, a command waiting for approval and the AI's own answers, as in the film, need
a real device and an AI key. To run it for real, follow [the deployment guide](docs/deployment.md).

More: [features and limits](docs/features.md), [configuration](docs/configuration.md),
[security](SECURITY.md), [contributing](CONTRIBUTING.md).

## License

[Apache License 2.0](LICENSE). MeshCentral and the MeshCentral Android Agent are
Apache 2.0 as well; see [`NOTICE`](NOTICE).
