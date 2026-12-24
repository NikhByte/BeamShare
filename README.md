# BeamShare

BeamShare (`beam` + Gaze) sends a file from your terminal to a browser on another device. The receiver opens a link or scans a QR code and needs nothing installed.

[![Animated tour of BeamShare: sending a file from the terminal, scanning the QR code, the three routes, the SHA-256 check, photos and Fast mode](docs/media/showcase.gif)](docs/media/showcase.mp4)

*A 70-second animated tour, not a screen recording. Click it for the [full-quality video](docs/media/showcase.mp4). The source is in [`video/`](video).*

Here is a real transfer:

![beam send on the left, the receiver page on the right, ending on "SHA-256 matches the sender's file"](docs/media/demo.gif)

*Recorded on one machine with the receiver page open in a browser, so the transfer ran over the LAN path, not a phone and not the relay.*

## How it works

`beam send` serves the file from your laptop and prints a link and a QR code. The page that opens tries a direct WebRTC connection first, then plain HTTP over the same Wi-Fi, and uses a hosted relay only if neither works. At the end the page hashes what it saved and checks it against the sender's SHA-256.

```mermaid
flowchart LR
    A["Receiver opens the link"] --> B{"Direct WebRTC works?"}
    B -- yes --> C["Direct WebRTC<br/>encrypted by DTLS, nothing extra"]
    B -- no --> D{"Laptop reachable<br/>on the same network?"}
    D -- yes --> E["LAN HTTP<br/>not encrypted"]
    D -- no --> F["Relay<br/>AES-256-GCM, end to end"]
    classDef ok fill:#e6f4ea,stroke:#1e8e3e,color:#111
    classDef plain fill:#fce8e6,stroke:#d93025,color:#111
    class C,F ok
    class E plain
```

Green paths are encrypted, red is not. Whether a direct path works depends on the network's firewall and NAT. BeamShare can't promise a transfer on every network.

## What is supported

The supported use is `beam send <file>` to a browser, one file at a time (or a few photos, see [usage](docs/usage.md#sending-several-photos)). These are experimental, labelled as such in the UI and CLI, and may break:

- sending from a browser (the "Send File" tab)
- sending a file back to the laptop from the receiver page
- live stdin streaming (`cat app.log | beam`)

What has been tested, what hasn't and what's broken right now is in [STATUS.md](STATUS.md).

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/NikhByte/BeamShare/main/scripts/install.sh | sh
```

The script downloads the binary for your OS and CPU (Linux or macOS, amd64 or arm64) from the [latest release](https://github.com/NikhByte/BeamShare/releases/latest), checks it against the published SHA-256 checksums and puts it in `/usr/local/bin` or `~/.local/bin`. On Windows, download the `.zip` from the releases page.

To build from source you need Go 1.24 or newer:

```bash
git clone https://github.com/NikhByte/BeamShare.git
cd BeamShare
go build -o bin/beam ./cmd/beam
go build -o bin/relay ./cmd/relay
```

## Use

```bash
beam send path/to/file.zip
```

Open the printed link, or scan the QR code, on the other device. `beam version` shows which release you have. Flags, environment variables, photos and Fast mode are in [docs/usage.md](docs/usage.md).

If the link opens on the laptop but not on your phone, a firewall on the laptop is probably blocking the port. On Linux with `ufw`, run `sudo ufw allow <port>/tcp`; the port is in the link and changes on every run. Also check that the Wi-Fi doesn't isolate clients (some guest and campus networks do), that the link starts with `http://` and not `https://`, and that both devices are on the same network.

## The relay

By default `beam` also registers with a hosted relay at `https://beamshare.onrender.com`, so a receiver on another network can reach you. It's a fallback. The page tries the LAN link and direct WebRTC first, and file bytes go through the relay only when both fail.

- Files sent through the relay are end-to-end encrypted with AES-256-GCM. The key is in the `#k=` part of the link, and browsers don't send that part to servers.
- The relay can see the file name, its size, your LAN link (with its session token) and the WebRTC connection details.
- It runs on a free plan and sleeps when idle. `beam` waits up to a minute for it to wake up and prints the LAN link in the meantime.
- `--no-relay` turns it off. `--relay https://your-relay.example` uses your own; run one with `PORT=8080 ./bin/relay`.

```mermaid
sequenceDiagram
    participant L as Laptop (beam)
    participant R as Relay
    participant P as Receiver page
    L->>L: make a random key
    L->>R: register the session (file name, size, LAN link)
    L-->>P: link or QR code with the key after #k=
    P->>R: open the session (the #k= part is not sent)
    L->>R: encrypted frames
    R->>P: the same encrypted frames
    P->>P: decrypt, check the SHA-256
```

The key only ever lives on the two devices. The relay passes along bytes it can't read.

## What is encrypted

| Path | Encrypted? |
|---|---|
| Direct WebRTC from the CLI | WebRTC's own DTLS encryption, but no extra BeamShare layer. The file goes as plain frames inside it. |
| LAN HTTP (`http://192.168.x.x:port`) | No. It's plain HTTP, so anyone on the same network who can see the traffic can read the file. The session token in the link only limits who can request it. |
| Via the relay | Yes, AES-256-GCM end to end. The key is in the link's `#k=` part, so the relay never sees it. |
| Via the relay in Fast mode (`beam send --fast`, or the "Fast · not private" switch in the browser sender) | No. Only HTTPS to the relay. The relay and its hosts can read the file, and anyone with the link can download it while the sender is running. Both ends show a red "Fast · not private" label. |

## Checking the received file

`beam send` hashes the file with SHA-256 while it sends and passes the digest to the receiver on every path:

- Relay: each encrypted frame is tied to its position in the file, and the stream ends with an encrypted frame holding the digest. A frame that is altered, moved, repeated or dropped, or a stream cut short, fails to decrypt.
- LAN HTTP: the digest is in `/api/meta` once hashing is done.
- Direct WebRTC: the digest is sent just before the end of the file.

The receiver page hashes what it saves and shows "SHA-256 matches the sender's file" when the two agree. A mismatch is shown as an error and the file is not handed over. The page shows "SHA-256 not checked" when it can't compare: files from the browser sender or live stdin, a plain-HTTP page that hands the download to the browser, and resumed downloads saved somewhere the page can't read back. `beam receive` checks the same way.

## Security

- Every link carries a random 256-bit token, made with `crypto/rand` when `beam` starts. Requests to `/api/*` without it get a 401. It goes in the `X-Beam-Token` header, an `Authorization: Bearer` header or a `?token=` parameter. (`internal/server/server.go`, `cmd/beam/main.go`)
- Links keep secrets out of what the page host and the relay can read. A relay link has only the session id and options in its query; the key is in the `#` fragment, which browsers never send. The sender's LAN address and token, and TURN credentials, are stored with the relay session sealed with that key (AES-256-GCM), and the page opens them in memory. A Fast mode link has no key, so its LAN address rides in the fragment (`#l=`); a `--receiver` link carries the sender address in the fragment (`#backend=`). TURN credentials are never put in a link or QR code. The WebRTC offer that the relay stores still contains the sender's network addresses as ICE candidates. (`cmd/beam/linksecrets.go`, `internal/relay/secret.go`)
- The server only accepts cross-origin requests from local and LAN addresses, and it answers the private-network preflight that Chrome sends. (`internal/server/server.go`)
- Relay transfers and browser-sender WebRTC use AES-256-GCM. CLI direct WebRTC and the LAN HTTP fallback get no extra encryption, as the table above says. (`internal/relay/crypto.go`, `internal/assets/web/app.js`)
- Relay frames carry their offset as AES-GCM additional data, and the last frame carries the file's SHA-256, so reordering, replays and truncation are caught. (`internal/relay/crypto.go`, `internal/assets/web/app.js`)
- A frame header can't claim more than 128 KB, so a malformed one can't make the reader allocate huge buffers. (`internal/relay/crypto.go`)
- Uploaded file names are cut down to their base name before anything is written to disk. (`internal/server/sanitize.go`)
- QR codes are drawn in the browser. No third-party API is called. (`internal/assets/web/app.js`)

The LAN fallback is plain HTTP, because a local server has no certificate a browser would trust. If WebRTC is skipped, someone sniffing the same network can read that download.

## Edge cases

- An empty file downloads with `200 OK` and `Content-Length: 0`.
- A missing or wrong token gets a 401, including on `/api/*` routes that don't exist.
- Large files: over plain-HTTP LAN the browser downloads the file itself, so it streams to disk and can resume. On secure origins (localhost, the https relay page) the receiver uses the save picker, the Origin Private File System or Service Worker streaming (`internal/assets/web/sw.js`). A multi-GB transfer to a real phone hasn't been tested.
- The relay under real WAN stress hasn't been tested either, only over loopback.

## Tests

Everything automated (Go, jsdom, and Playwright on Chromium, with Firefox and WebKit in CI) runs on one machine over loopback. Results from real devices on real networks are in [STATUS.md](STATUS.md). Loopback numbers, which say nothing about Wi-Fi speed, are in [docs/benchmarks.md](docs/benchmarks.md).

```bash
go test -race ./...    # Go tests
npm test               # web UI and service worker unit tests
```

The Playwright suite needs `npx playwright install` first when you run it locally (CI does this itself).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).
