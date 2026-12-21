# BeamShare protocol: `beam send` to a browser

This describes the supported path: the `beam send` CLI sending one file (or one photo bundle) to the receiver web page, directly or through the relay. The browser sender, sending a file back to the laptop, and live stdin are experimental and not covered. Everything here is read from the code; file names are given so it can be checked.

## Roles

- **Sender**: `beam send`. Runs an HTTP server on the LAN (`internal/server`), a WebRTC peer (`internal/signaling`), and, unless `--no-relay`, a client of the relay (`internal/relay/client.go`).
- **Receiver**: the page in `internal/assets/web` (`app.js`), served by the sender's LAN server, by the relay, or by any static host (`--receiver <url>`). `beam receive <link>` is a second receiver for the HTTP paths.
- **Relay** (optional): `cmd/relay` (hosted at `https://beamshare.onrender.com`). It stores a small session record and pipes bytes between the two sides. It never has the encryption key.

## Session setup

1. The sender makes a 256-bit random LAN token and opens its LAN server on a free port (`/?token=<hex>`).
2. Unless `--fast`, it makes a 256-bit AES key. The key only ever travels in a link's `#` fragment, which browsers do not send to any server.
3. In the background: it creates a WebRTC offer (ICE gathering, up to `--discovery-timeout`, default 10 s) and registers with the relay (`POST /relay/register`, answer `{"session", "sender_token", "data_chunks", "data_pipeline"}`). The LAN link and a QR code are printed before either finishes.
4. It sends the relay the session state (`POST /relay/state`, header `X-Relay-Sender-Token`): file meta, and the offer, ICE candidates and public ICE servers once the offer exists (sent again then).

Relay session meta (`GET /api/meta?s=<session>` on the relay, readable by anyone with the session id):

| Field | Meaning |
|---|---|
| `name`, `size`, `mime` | File name, size in bytes (`-1` for live stdin), MIME |
| `kind`, `count` | `"photos"` and the photo count for a bundle |
| `relay_encrypted` | `true` when the relay stream is AES-GCM encrypted |
| `frames` | `2` when the relay stream uses position-bound frames (below); absent or `1` for the older format |
| `local_sealed` | The sender's LAN URL with its token, sealed with the key (below). Older senders put it in plain text as `local` |
| `ice_sealed` | The full ICE server list (with TURN credentials), sealed, only when a server has credentials |
| `sha256` | Only in Fast mode (no key): hex SHA-256 of the file |

A sealed value is `base64url(nonce[12] ‖ AES-256-GCM ciphertext)` with additional data `"beam-secret:" + label` (`local` or `ice`). (`internal/relay/secret.go`, `openSealedSecret` in `app.js`)

## Links

| Link | Form |
|---|---|
| LAN | `http://<lan-ip>:<port>/?token=<hex>[&mode=webrtc&timeout=<ms>]` |
| Relay | `https://<relay>/?s=<session>&enc=relay[&mode=webrtc&timeout=<ms>]#k=<base64url key>` |
| Relay, Fast mode | `https://<relay>/?s=<session>&fast=1#l=<url-encoded LAN URL>` |
| `--receiver` without relay | `https://<page>/[?mode=webrtc&timeout=<ms>]#backend=<url-encoded LAN URL>` |
| `--receiver` with relay | the relay form on the receiver host, plus `&backend=<relay URL>` |

Query values: `s` relay session id; `enc=relay` the relay stream is encrypted; `fast=1` Fast mode (plain relay stream, no WebRTC); `mode=webrtc` try WebRTC; `timeout` the sender's ICE timeout; `backend` the server the page should talk to. Fragment values: `k` key, `l` LAN URL (Fast mode), `backend` LAN URL (`--receiver`). Older links may still carry `token`, `local`, `turn_*` in the query; the page reads them but current senders don't write them. (`cmd/beam/main.go` `relayLinks`, `cmd/beam/linksecrets.go`)

## Order the receiver tries

1. **LAN probe.** If the page knows a LAN URL (from `local_sealed`, `#l=` or the link), it asks `GET <lan>/api/meta` with a 1.5 s limit (0.8 s in Fast mode). If that answers, the LAN server becomes the backend. From an https page this request is mixed content to a private address; Chromium allows it only with the Local Network Access permission (see `docs/CAPABILITY_MATRIX.md`).
2. **Direct WebRTC** when `mode=webrtc`, except on a plain-http LAN page (the native download is already direct there) and in Fast mode. The page gets the offer from `GET /api/signal/offer` on the backend (the LAN server waits for the offer if it isn't ready yet), answers with `POST /api/signal/answer`, and reads `GET /api/signal/candidates`. It gives WebRTC up to 10 s, or 3 s once the HTTP path has answered.
3. **HTTP download** from the backend: the LAN server, or the relay (`GET /api/download?s=<session>`).

If the WebRTC channel closes, errors or stalls for 8 s after data started, the page continues over HTTP from the bytes it has kept (OPFS) or from 0.

## Transfer on each path

**LAN HTTP** (`internal/server/server.go`): `GET /api/meta` (JSON `name`, `size`, `mime`, `sha256` once hashing has finished, `kind`, `count`) and `GET /api/download` (supports `Range`, `Content-Disposition` with RFC 5987 `filename*`). Auth: the LAN token in `X-Beam-Token`, `Authorization: Bearer`, or `?token=`; without it every `/api/*` answers 401. **Plain HTTP, not encrypted.**

**Direct WebRTC** (CLI side in `cmd/beam/main.go`): one data channel. The receiver sends `OFFSET:<n>` (plaintext byte offset to start from). The sender sends text `META:<name>:<size>`, then the file from that offset as binary messages of up to 32 KiB, then text `SHA256:<hex>` (when hashed) and `EOF`. The receiver may send `PAUSE` / `RESUME`. **DTLS only; no extra encryption from the CLI.**

**Relay HTTP**: the receiver's `GET /api/download?s=…` is queued; the sender's long poll (`GET /relay/poll`) gets `{"action":"download","offset":<n>}` and uploads with `POST /relay/data`. Newer senders split the upload into short requests (`more=1` on all but the last, `pipe=<id>` from the first answer's `X-Relay-Pipe`, `seq=<n>` so up to `data_pipeline` requests, default 4, are in flight; the relay writes them in order and answers a repeated `seq` with `X-Relay-Duplicate: 1`). Each answer means the relay has handed those bytes on. **Encrypted end to end unless Fast mode.**

## Relay stream encryption

AES-256-GCM, key from `#k=`. The stream is a sequence of frames (`internal/relay/crypto.go`):

```
uint32 big-endian length L  |  nonce (12 bytes)  |  ciphertext + 16-byte tag
```

`L` counts nonce and ciphertext. Readers reject `L` above 1 MiB (`MaxFrameSize`); the page also rejects `L < 28` (an empty frame), the Go reader `L < 12`. Senders seal 64 KiB of plaintext per frame. Nonces are random per frame.

- **Format 2** (`frames: 2`, current `beam send`): each data frame's additional data is `"beam-v2"` + the 8-byte big-endian plaintext offset of its first byte. After the last data frame comes a closing frame whose plaintext is the file's SHA-256 and whose additional data is `"beam-v2-end"` + the 8-byte total size. A stream without the closing frame, or with data after it, is an error.
- **Format 1** (older senders, browser sender over WebRTC or a single request): no additional data and no closing frame, so order and length aren't checked.

## Byte offsets and resume

All resume offsets are **plaintext** byte offsets. On the LAN, `Range` works as usual (`206`, `Content-Range`). On an encrypted relay session a `Range: bytes=<n>-` is passed to the sender as `offset`, and the relay answers `200` with `X-Beam-Range-Start: <n>` and a fresh run of frames that begins at plaintext offset `n` (a `206` would make browsers reject the longer, framed body). On a plain (Fast) relay session `Range` gets a normal `206`, and `dl=1` lets the browser's own download manager fetch it. Over WebRTC the receiver resumes by sending `OFFSET:<n>`.

## Integrity, end and errors

- The receiver compares the SHA-256 of what it saved with the sender's (relay closing frame, LAN `/api/meta`, WebRTC `SHA256:`) and shows "SHA-256 matches" or an error; it says "not checked" when it can't read the file back.
- The LAN server prints "Transfer complete" once it has sent every byte of the file, in one response or in ranges. The sender keeps running until Ctrl+C, so another receiver can download again.
- The relay forgets a session after 2 h (and on restart). A sender whose poll gets 404/410 registers again and prints a new link; the LAN link keeps working.
- A missing or wrong LAN token gets 401; an unknown relay session 404; an expired one 410; too many parallel data requests 429 with `Retry-After`.

## Photo bundles

Several photos travel as one stream: `"BEAMPHOTOS\0\1"`, a uint32 big-endian manifest length, a JSON manifest `{"version":1,"photos":[{"name","size","mime"}]}`, then the photos back to back (`internal/bundle/bundle.go`). Meta has `kind: "photos"` and `count`. Over the relay the manifest is inside the encrypted stream.
