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

- **Tests (main at 763d4d6):** `go test -race ./...` all packages pass, `npm test` 86/86, Chromium Playwright 12/12. All of these run on loopback.
- **Not verified:** any transfer between two real devices on two real networks, and whether the public relay (`beamshare.onrender.com`, Render free plan) is awake when needed.
- **Nothing released:** no tags, binaries or install script yet.

## Known problems on the supported path

- Almost every real network is reported as "NAT", so the CLI forces the relay even when direct would work.
- The relay sleeps on the free plan; the first share of the day can time out.
- No TURN server by default.
- The https relay page's probe of the LAN HTTP server likely fails under Chrome's local network rules (#330).
- pion debug lines leak into CLI output.
- The `beam_temp_*` OPFS file stays behind after a successful download (#326).

## Next, in order

1. **Real-world default path:** relay health and wake-up (#329), relay-vs-direct decision, TURN story, silence debug logs, #326, then a real two-device smoke test (laptop on Wi-Fi, phone on cellular) recorded with path, time and SHA-256. That test is the release gate.
2. **Simplify before hardening more:** `PROTOCOL.md` (#327), one encryption scheme for every transport, fewer browser storage targets, then split `app.js` and `runSend`.
3. **Ship v0.1.0:** binaries and install script (#335), README matches verified behaviour (#334), CI on one Go version with `-race` (#328).

Also open: #331 (bounded memory), #332 (show which transport is in use), #333 (Firefox/WebKit receiver tests).

## History

The earlier recovery plan, health checklist and handoff document were retired on 2026-12-12; they are in git history before this file was added.
