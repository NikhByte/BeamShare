# BeamShare

BeamShare (`beam` + Gaze) sends a file from your terminal to a browser on another device. The receiver opens a link or scans a QR code and needs nothing installed.

The sender runs a Go CLI (`beam`) that embeds a zero-install web receiver (`Gaze`). The receiver page tries a direct WebRTC data channel first, then plain HTTP over the same LAN, and falls back to an encrypted hosted relay when neither works. Whether a given network allows a direct path depends on its firewall and NAT; BeamShare cannot promise a transfer on every network.

![Gaze Web Receiver UI](docs/media/gaze_ui.png)

## Supported scope

The supported product is **`beam send <file>` (CLI) → browser receiver, one file at a time**. The following are **experimental**: they are labelled in the UI and CLI, may break, and are not hardened yet:

- Sending from a browser (the "Send File" tab)
- Sending a file back to the laptop from the receiver page
- Live stdin streaming (`cat app.log | beam`)

Current state, known problems and next steps: [`STATUS.md`](STATUS.md).

## Install and Run

### Install a release

```bash
curl -fsSL https://raw.githubusercontent.com/NikhByte/BeamShare/main/scripts/install.sh | sh
```

The script downloads the binary for your OS and CPU (Linux or macOS, amd64 or arm64) from the [latest release](https://github.com/NikhByte/BeamShare/releases/latest), checks it against the published SHA-256 checksums and installs it to `/usr/local/bin` or `~/.local/bin`. On Windows, download the `.zip` from the releases page. Then:

```bash
beam send path/to/file.zip
```

Open the printed link (or scan the QR code) on the receiving device. Use `beam version` to see which release you have.

### Build from source

#### Prerequisites
- Go 1.24+
- Node.js 20+ (only required for running the web unit tests or Playwright E2E suite)

```bash
git clone https://github.com/NikhByte/BeamShare.git
cd BeamShare
go build -o bin/beam ./cmd/beam
go build -o bin/relay ./cmd/relay
```

### Usage
```bash
# Send a file (starts local server, prints QR code and session URL)
beam send path/to/file.zip   # or ./bin/beam when built from source

# Stream stdin live to a browser (experimental)
cat app.log | ./bin/beam

# Run the standalone fallback relay server
PORT=8080 ./bin/relay

# On a laptop with multiple network adapters, advertise the receiver-facing IP
BEAM_HOST=192.168.1.25 ./bin/beam send path/to/file.zip
```

`BEAM_HOST` changes the IP printed in the link and QR code; Beam still listens
on all interfaces. Use the address on the same reachable LAN as the receiver.

### Troubleshooting: the phone cannot open the link

If the link opens on the laptop but not on another device on the same Wi-Fi, a firewall on the laptop is blocking the port. On Linux with `ufw`: `sudo ufw allow <port>/tcp` (the port is in the printed link, and it changes on every run). Also check that the Wi-Fi does not isolate clients (some guest and campus networks do), that the address starts with `http://` and not `https://`, and that both devices are on the same network.

### The relay

By default `beam` also registers with a hosted relay at
`https://beamshare.onrender.com` so a receiver on another network can reach
you. The relay is only a fallback: the receiver page tries the LAN link and
direct WebRTC first, and file bytes go through the relay only when both fail.

- File bytes sent through the relay are end-to-end encrypted with AES-256-GCM.
  The key is in the link's `#k=` fragment, which browsers do not send to servers.
- The relay sees the file name, its size, your LAN link (with its session token)
  and the WebRTC connection details.
- It runs on a free plan and sleeps when idle; `beam` waits up to a minute for it
  to wake and prints the LAN link in the meantime.
- Turn it off with `--no-relay` (or `--relay none`), or use your own relay with
  `--relay https://your-relay.example` (run one with `PORT=8080 ./bin/relay`).

### Options

| Flag | Meaning |
|---|---|
| `--no-relay` | Do not use the relay (same as `--relay none`) |
| `--fast` | Fast mode, **not private**: the relay carries the file unencrypted and WebRTC is skipped. Use it only for files you would be fine posting publicly |
| `--relay <url>` | Relay to use as a fallback (default `https://beamshare.onrender.com`) |
| `--receiver <url>`, `--receiver-url <url>` | Custom receiver page URL |
| `--key <key>`, `-k <key>` | Decryption key for `beam receive` |
| `--stun-server <url>` | Custom STUN server (repeatable) |
| `--turn-server <url>`, `--turn-username`, `--turn-credential` | Custom TURN server |
| `--discovery-timeout <s>` | ICE gathering timeout in seconds (default 10, max 60) |
| `--buffer-size <bytes>` | Live pipe backlog size (experimental) |

| Environment variable | Meaning |
|---|---|
| `BEAM_RELAY_URL` | Same as `--relay` |
| `BEAM_RECEIVER_URL` | Same as `--receiver` |
| `BEAM_HOST` | IP address to advertise in the LAN link |
| `BEAM_DISCOVERY_TIMEOUT` | Same as `--discovery-timeout` |
| `BEAM_EMBED_SDP_IN_QR=1` | Embed the WebRTC offer in the QR code |
| `BEAM_PRINT_QR_URL=1` | Also print the URL encoded in the QR code |
| `NO_COLOR=1` | Disable colored output |

## What is encrypted

| Path | Encrypted? |
|---|---|
| Direct WebRTC from the CLI | WebRTC's own DTLS transport encryption, but no extra BeamShare layer; the CLI data channel carries the file as plain frames inside it |
| LAN HTTP (`http://192.168.x.x:port`) | **No.** Plain HTTP; anyone on the same network who can see the traffic can read the file. The session token in the link limits who can request it. |
| Via the relay | Yes, AES-256-GCM end to end. The key is in the link's `#k=` fragment, so the relay never sees it. |
| Via the relay in Fast mode (`beam send --fast`, or the "Fast · not private" switch in the browser sender) | **No.** Only HTTPS to the relay. The relay service and its hosts can read the file, and anyone with the link can download it while the sender is running. Both ends show a red "Fast · not private" label. |

### Fast mode

Fast mode is for files you would be fine posting publicly. It skips WebRTC (no STUN, offer or answer), sends the file through the relay without end-to-end encryption, starts with 4 relay chunks in flight, and hands the download to the browser's own download manager, which keeps going when a phone screen locks. It keeps HTTPS, the session token and the SHA-256: because the page cannot read a file the browser saved, the done screen has a "Check the downloaded file" button that hashes the file you pick and compares it with the sender's. Encryption is not what limits speed (measured: AES-GCM runs far faster than the relay), so Fast mode is about starting sooner and surviving a locked phone, not about more MB/s. That gain has not been measured on real devices.

## Sending several photos

`beam send a.jpg b.heic c.png` or `beam send ~/Pictures/trip/` sends several photos in one go (jpg, jpeg, png, heic, heif, webp, gif; up to 200 photos, 50 MB each, 2 GB in total). Every file must be a photo, checked by its extension and its first bytes; a folder contributes the files directly inside it. The photos travel as one stream, so LAN, WebRTC, the relay, resume and the SHA-256 check work as for one file. The list of photo names is inside that stream, so over the relay it is end-to-end encrypted; the relay sees only "N photos" and the total size.

The receiver page shows the photos as a grid. Tap one to save it, or use "Save all to Photos" (the phone's share sheet, where the browser offers it), "Save all to a folder" (desktop Chromium) or "Download all". `beam receive` unpacks them into a folder. In the browser sender (experimental), pick several photos at once.

## Checking the received file

`beam send` hashes the file (SHA-256) while it sends and passes the digest to the receiver on every path:

- **Relay:** each encrypted frame is tied to its position in the file, and the stream ends with an encrypted frame holding the digest. A frame that is altered, moved, repeated or dropped, or a stream cut short, fails to decrypt.
- **LAN HTTP:** the digest is in `/api/meta` once hashing is done.
- **Direct WebRTC:** the digest is sent just before the end of the file.

The receiver page hashes what it saves and shows "SHA-256 matches the sender's file" when the two agree. A mismatch is reported as an error, and the file is not handed over. It shows "SHA-256 not checked" when it cannot compare: a file from the browser sender or from live stdin, a plain-HTTP page that hands the download to the browser, or a resumed download saved where the page cannot read it back. `beam receive` checks the same way.

## What has been tested

All automated tests (Go, jsdom and Playwright on Chromium, with Firefox and WebKit in CI) run on one machine over loopback. The two-device results on real networks are recorded in the table in [`STATUS.md`](STATUS.md). The performance figures below were measured on loopback and say nothing about real network speed.

## Security Layers

Only security controls verified in the codebase are listed below:

- **Ephemeral Session Token Authentication**: `beam` generates a 256-bit random session token (`crypto/rand`) at startup and requires it via `X-Beam-Token` header, `Authorization: Bearer <token>`, or `?token=` query parameter on `/api/*` endpoints. Unauthenticated requests return `401 Unauthorized`. (`internal/server/server.go`, `cmd/beam/main.go`)
- **Strict CORS & Private Network Access (PNA) Isolation**: `internal/server/server.go` restricts `Access-Control-Allow-Origin` to exact local/LAN origins and handles PNA preflight headers.
- **Transport-scoped AES-256-GCM Encryption**: Browser-sender WebRTC and relay HTTP payloads use 32-byte AES-GCM framing. CLI direct WebRTC and local HTTP fallback are currently plaintext; the share key is passed in the URL hash fragment (`#k=...`), which browsers do not send to servers. (`internal/relay/crypto.go`, `internal/assets/web/app.js`)
- **Position-bound frames and end-to-end SHA-256**: relay frames from `beam send` carry their plaintext offset as AES-GCM additional data, and a closing frame carries the file's SHA-256, so reordering, replay and truncation are detected. (`internal/relay/crypto.go`, `internal/assets/web/app.js`)
- **Bounded Frame Allocation**: `DecryptingReader` enforces a 128KB maximum frame size limit before allocating buffers to prevent OOM crashes from malformed frame headers. (`internal/relay/crypto.go`)
- **Filename & Path Sanitization**: Untrusted upload filenames are stripped using `filepath.Base` and cleaned before writing to disk. (`internal/server/sanitize.go`)
- **Offline Client-Side QR Generation**: QR codes are rendered locally in SVG/Canvas (`internal/assets/web/app.js`) with no third-party API calls.

### Known Gaps
- **Local HTTP Plaintext**: The local `beam` HTTP server uses plain `http://` on the LAN (standard for local ephemeral servers without a trusted TLS cert), so local network sniffing of unencrypted HTTP fallback downloads is possible if WebRTC is bypassed.
- **Playwright E2E Local Browsers**: Cross-browser E2E tests pass in GitHub Actions CI, but require `npx playwright install` to run locally.

## Edge Cases, Limits, and Stress Behaviour

All numbers below were measured on loopback against `bin/beam` (raw output saved in [`docs/media/benchmark_raw.txt`](docs/media/benchmark_raw.txt)).

### Measured Performance (Python `concurrent.futures` + `urllib.request`)
- **Static UI (`GET /`, 200 requests, 20 concurrent workers)**:
  - Throughput: **2,458.11 req/s**
  - Average latency: **7.02 ms**
  - Slowest (max) latency: **24.71 ms**
- **Authenticated 1MB File Download (`GET /api/download`, 50 requests, 10 concurrent workers)**:
  - Throughput: **2,518.81 req/s** (**2,518.81 MB/s**)
  - Average latency: **3.49 ms**
  - Slowest (max) latency: **5.76 ms**
- **Memory Usage (`ps -o rss= -p <pid>`)**:
  - Idle `bin/beam`: **20.93 MB** RSS
  - After 50 concurrent 1MB downloads: **20.64 MB** RSS

### Edge-Case Behaviour
- **Empty file (`0 bytes`)**: `GET /api/download` returns `200 OK` with `Content-Length: 0`.
- **Invalid or missing token**: `GET /api/download` returns `401 Unauthorized`.
- **Unknown `/api/*` route**: Auth middleware rejects unauthenticated requests with `401 Unauthorized` before routing.
- **Large files (multi-GB)**: On a plain-HTTP LAN link the browser downloads the file itself (`/api/download`), so it streams to disk and supports Range resume. On secure origins (localhost, the https relay page) the receiver uses the save picker, Origin Private File System (OPFS) or Service Worker streaming (`internal/assets/web/sw.js`). A multi-GB transfer to a real phone has not been verified yet.
- **Relay WebRTC/HTTP stress under external WAN**: *not tested* (local loopback only).

## Running Tests

```bash
# Go unit & race-detector suite
go test -race ./...

# Web UI & Service Worker unit tests (78 tests across 5 suites)
npm test
```
