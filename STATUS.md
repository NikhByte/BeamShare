# BeamShare status

Last updated: 2026-12-13. Only claims backed by a test or a recorded observation belong here; anything else is marked "not tested". Keep this file to one page. Open work lives in [GitHub issues](https://github.com/NikhByte/BeamShare/issues), not here.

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

- **Released:** v0.1.0 (2026-12-13). The tag workflow built the six archives, and `scripts/install.sh` installed it on one Linux machine (checksum verified, `beam version` printed 0.1.0). Other OS and CPU combinations were built but not run.
- **Automated tests, all on loopback on one machine:** CI on `main` passes `go vet`, `go test -race` (not on Windows), `npm test` (90 tests), `tsc` and the Playwright matrix. The run before tagging was green. Chromium locally: 13/13.
- **Relay:** `beamshare.onrender.com` answered 200 in 1.0-2.0 s on 2026-12-12 and in 0.5 s on 2026-12-13. The cold-start wait (up to 60 s) is covered by unit tests with a fake slow relay only; it has never been run against the real sleeping relay.

### Real-device test (#350), 2026-12-13

Sender: Linux laptop (10.52.210.230, Wi-Fi network "U", gateway 10.52.210.193; we believe this was the phone's hotspot, not confirmed), `beam` built from `main` at 9b41bc5. Test files are random data.

| Path | Receiver | File | Result | SHA-256 |
|---|---|---|---|---|
| LAN HTTP (sender log: three GETs, last one a range) | Nikhil's phone browser | 300 MB | Nikhil reported the download completed; Downloads shows "315 MB", consistent with 314,572,800 bytes (exact bytes not read). Time, status label and browser not recorded. | **Not checked** |
| Relay (label "Via relay", OPFS), different network | Headless Chromium in a cloud sandbox | 20 MB | Completed in 262-263 s (78 KB/s, sender and page agree) | **Matches** |
| Relay, different network | Headless Chromium in a cloud sandbox | 300 MB | **Did not complete.** After about 10-11 minutes the transfer was still running (sender log: "Bridge active", no error) and the sender was then stopped on purpose. The page logged "network error", most likely because the sender was stopped (order of events not confirmed). At 78 KB/s it would need about an hour. | n/a |
| Direct WebRTC between two real devices | | | **Not tested** | |
| Strict network (campus or corporate) | | | **Not tested** | |
| Second cellular device | | | **Not tested** | |

Observations that are not explained:
- The first relay link (sender started 12:23) returned 404 "not found" from the relay about 35 minutes later. The sender was still running; its log showed the phone's LAN download and no relay activity or error. The cause was not investigated (relay restart, session expiry or a bug).
- The relay speed of 78 KB/s was not isolated: the sender's uplink, the free-plan relay or the sandbox could each be the limit. Large files over the relay should be treated as impractical until measured on a fast uplink.

## Known problems on the supported path

- The relay runs on a free plan and sleeps when idle.
- Relay sessions can disappear while the sender runs (see above); `beam` does not re-register.
- No TURN server by default.
- The https relay page's probe of the LAN HTTP server may fail under Chrome's local network rules (#330); not tested on a real phone.
- A phone could not open the LAN link until `sudo ufw allow 34005/tcp` was run on the laptop, after which it worked. `ufw status` was never read, so the firewall is the likely cause but unconfirmed. The README has a note.
- A 2 GB transfer to a real phone, the original target of #338, was not tested.

## Next, in order

1. Find out why the relay session returned 404; retest the 300 MB relay transfer from a fast uplink and let it finish.
2. Test direct WebRTC and the relay on a strict network and on a second cellular device; hash the file received on a real phone.
3. Simplify before hardening more: `PROTOCOL.md` (#327), one encryption scheme for every transport, fewer browser storage targets, then split `app.js` and `runSend`.

Also open: #331 (bounded memory), #333 (Firefox/WebKit receiver tests).

## History

The earlier recovery plan, health checklist and handoff document were retired on 2026-12-12; they are in git history before this file was added.
