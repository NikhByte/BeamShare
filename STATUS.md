# BeamShare status

Last updated: 2026-12-12. Keep this file to one page. Open work lives in [GitHub issues](https://github.com/NikhByte/BeamShare/issues), not here.

## Supported product

**`beam send <file>` (CLI) → browser receiver, one file at a time.** Transports: direct WebRTC, LAN HTTP, and the encrypted relay as a fallback.

Everything else is **experimental**. It stays in the code and is labelled in the UI and CLI, but it is not hardened, not a release gate, and bug reports against it are low priority:

| Experimental | Where it shows |
|---|---|
| Browser sender (Send File tab, browser → browser) | Receiver page, "Send File" tab |
| Reverse upload (receiver sends a file back to the laptop) | "Send File back to Laptop" button |
| Live stdin streaming (`cat log \| beam`) | Live Terminal view, CLI help and summary |

Details per transport: [`docs/CAPABILITY_MATRIX.md`](docs/CAPABILITY_MATRIX.md).

## Where things stand

- **Automated tests:** `go vet`, `go test -race`, `npm test` (90), `tsc` and Chromium Playwright (13) pass in CI. Firefox and WebKit run in CI. All of them run on loopback.
- **Relay:** `beamshare.onrender.com` answered 200 in 1-2 s on 2026-12-12 and 2026-12-13 (no cold start seen).
- **Release:** binaries and the install script are built by the tag workflow; nothing is tagged until the smoke test below is accepted.

### Two-device smoke test (#350), 2026-12-13

Sender: Linux laptop on the phone's Wi-Fi hotspot, built from `main` at 9b41bc5. Receivers: a phone and a cloud sandbox with headless Chromium.

| Path | Receiver | File | Time | SHA-256 |
|---|---|---|---|---|
| LAN HTTP, same hotspot | Phone browser | 300 MB random | completed; saved size shown as 315 MB (matches 314572800 bytes) | not checked on the phone (random data, no app opens it) |
| Relay (`Via relay`, OPFS), different network | Cloud sandbox | 20 MB random | 263 s (78 KB/s) | matches |
| Relay, different network | Cloud sandbox | 300 MB random | not finished in 10 min (the page reported a network error) | n/a |
| Strict network (campus or corporate) | | | not tested | |

The slow relay speed is the laptop uploading over a phone hotspot to a free-plan relay, so it is not a measure of the relay alone. Large files over the relay are impractical at that speed: use the LAN link, or send a smaller file.

## Known problems on the supported path

- The relay runs on a free plan and sleeps when idle; `beam` waits up to a minute for it to wake.
- Relay throughput on a slow uplink is very low (see the table). Large files should use the LAN link.
- A Linux firewall (`ufw`) blocks the sender's random port, so a phone on the same Wi-Fi cannot open the LAN link until it is allowed (see the README).
- No TURN server by default.
- The https relay page's probe of the LAN HTTP server likely fails under Chrome's local network rules (#330).

## Next, in order

1. Tag v0.1.0 once the smoke-test table is accepted, then close #334, #335 and #350.
2. Test on a strict network and with a second cellular device; retest the 300 MB relay case from a fast uplink.
3. Simplify before hardening more: `PROTOCOL.md` (#327), one encryption scheme for every transport, fewer browser storage targets, then split `app.js` and `runSend`.

Also open: #331 (bounded memory), #333 (Firefox/WebKit receiver tests).

## History

The earlier recovery plan, health checklist and handoff document were retired on 2026-12-12; they are in git history before this file was added.
