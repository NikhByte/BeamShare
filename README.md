# BeamShare

BeamShare (`beam` + Gaze) is a peer-to-peer file transfer and live stdin piping tool. It is built for developers and students who need to move files or stream terminal output between machines on restrictive networks (such as campus or corporate Wi-Fi) without installing a client on the receiving device.

The sender runs a Go CLI (`beam`) that embeds a zero-install web receiver (`Gaze`). It establishes a direct WebRTC `RTCDataChannel` when possible, falls back to local HTTP streaming on the same LAN, or tunnels encrypted chunks through a standalone Go relay server (`relay`) when NAT traversal fails.

![Gaze Web Receiver UI](docs/media/gaze_ui.png)

## Supported scope

The supported product is **`beam send <file>` (CLI) → browser receiver, one file at a time**. The following are **experimental**: they are labelled in the UI and CLI, may break, and are not hardened yet:

- Sending from a browser (the "Send File" tab)
- Sending a file back to the laptop from the receiver page
- Live stdin streaming (`cat app.log | beam`)

Current state, known problems and next steps: [`STATUS.md`](STATUS.md).

## Install and Run

### Prerequisites
- Go 1.21+
- Node.js 20+ (only required for running the web unit tests or Playwright E2E suite)

### Build
```bash
git clone https://github.com/NikhByte/BeamShare.git
cd BeamShare
go build -o bin/beam ./cmd/beam
go build -o bin/relay ./cmd/relay
```

### Usage
```bash
# Send a file (starts local server, prints QR code and session URL)
./bin/beam send path/to/file.zip

# Stream stdin live to a browser (experimental)
cat app.log | ./bin/beam

# Run the standalone fallback relay server
PORT=8080 ./bin/relay

# On a laptop with multiple network adapters, advertise the receiver-facing IP
BEAM_HOST=192.168.1.25 ./bin/beam send path/to/file.zip
```

`BEAM_HOST` changes the IP printed in the link and QR code; Beam still listens
on all interfaces. Use the address on the same reachable LAN as the receiver.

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

## Security Layers

Only security controls verified in the codebase are listed below:

- **Ephemeral Session Token Authentication**: `beam` generates a 256-bit random session token (`crypto/rand`) at startup and requires it via `X-Beam-Token` header, `Authorization: Bearer <token>`, or `?token=` query parameter on `/api/*` endpoints. Unauthenticated requests return `401 Unauthorized`. (`internal/server/server.go`, `cmd/beam/main.go`)
- **Strict CORS & Private Network Access (PNA) Isolation**: `internal/server/server.go` restricts `Access-Control-Allow-Origin` to exact local/LAN origins and handles PNA preflight headers.
- **Transport-scoped AES-256-GCM Encryption**: Browser-sender WebRTC and relay HTTP payloads use 32-byte AES-GCM framing. CLI direct WebRTC and local HTTP fallback are currently plaintext; the share key is passed in the URL hash fragment (`#k=...`), which browsers do not send to servers. (`internal/relay/crypto.go`, `internal/assets/web/app.js`)
- **Bounded Frame Allocation**: `DecryptingReader` enforces a 128KB maximum frame size limit before allocating buffers to prevent OOM crashes from malformed frame headers. (`internal/relay/crypto.go`)
- **Filename & Path Sanitization**: Untrusted upload filenames are stripped using `filepath.Base` and cleaned before writing to disk. (`internal/server/sanitize.go`, `internal/fileutil/fileutil.go`)
- **Offline Client-Side QR Generation**: QR codes are rendered locally in SVG/Canvas (`internal/assets/web/qrcode.min.js`, `internal/assets/web/app.js`) with no third-party API calls.

### Known Gaps
- **Local HTTP Plaintext**: The local `beam` HTTP server uses plain `http://` on the LAN (standard for local ephemeral servers without a trusted TLS cert), so local network sniffing of unencrypted HTTP fallback downloads is possible if WebRTC is bypassed.
- **Playwright E2E Local Browsers**: Cross-browser E2E tests pass in GitHub Actions CI, but require `npx playwright install` to run locally.

## Edge Cases, Limits, and Stress Behaviour

All numbers below were measured locally against `bin/beam` (raw output saved in [`docs/media/benchmark_raw.txt`](docs/media/benchmark_raw.txt)).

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
- **Large files (multi-GB)**: Browser receiver uses Origin Private File System (OPFS) or Service Worker streaming (`internal/assets/web/sw.js`) instead of buffering the entire file in RAM.
- **Relay WebRTC/HTTP stress under external WAN**: *not tested* (local loopback only).

## Running Tests

```bash
# Go unit & race-detector suite
go test -race ./...

# Web UI & Service Worker unit tests (78 tests across 5 suites)
npm test
```
