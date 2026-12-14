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

Browser sender over the relay, 2026-12-13: it now sends the file in short requests (the relay must be redeployed for this; older relays get the old single request). Each request is answered only after the relay has passed its bytes into the receiver's download, and the sender's percentage counts only answered requests. The receiver waits at most 10 s for direct WebRTC before using the relay (was 30 s). Tested only in headless Chromium on one machine against a local relay: 114 MB with UDP blocked on the receiver, relay fallback after 10.5 s (30.6 s before), SHA-256 matches; direct WebRTC opened in 0.2 s, SHA-256 matches. Not tested against the deployed relay or on a real phone, including whether the larger QR code scans.

End-to-end SHA-256 check (v0.2 branch, not released): `beam send` hashes the file and the receiver page compares it with what it saved (relay: an encrypted closing frame, with every frame tied to its position; LAN: `/api/meta`; WebRTC: a message before the end). Tested only in headless Chromium on one machine (local relay and LAN): the done screen showed "SHA-256 matches" on WebRTC, LAN, relay, a relay download resumed mid-file, and an OPFS resume; a flipped bit, a missing closing frame and a wrong LAN digest were all reported as errors. Not tested on a real phone. Hashing in the page ran at about 110 MB/s on a server CPU; phone speed not measured. The deployed web page must be updated before a CLI with this change is released, because an older page cannot open the new frames (the relay itself needs no change for this).

Fast (not private) mode (v0.2 branch, not released): `beam send --fast` and a switch in the browser sender. No WebRTC, no relay encryption, the receiver gets the file through the browser's own download (`dl=1`), the relay window starts at 4, and the page can hash a picked file against the sender's SHA-256. Tested only in headless Chromium on one machine against a local relay: CLI → browser (900 KB) and browser → browser, SHA-256 matches in both, no WebRTC offer requested. Not tested on a real phone, so whether the download survives a locked screen is not verified. The time saved when connecting was not measured.

Several photos at once (v0.2 branch, not released): `beam send` takes several photos or a folder of photos and the browser sender takes several picked photos; they travel as one stream and the receiver page splits them into a grid. Tested only in headless Chromium on one machine: CLI → browser over LAN, direct WebRTC and a local relay, and browser → browser over WebRTC and the relay, 3 photos each, every photo's SHA-256 matches; `beam receive` unpacks them into a folder (Go test). "Save all to Photos" through the share sheet and "Save all to a folder" were not tested in a real browser; the share sheet's limits on real phones are unknown.

Shorter relay link (v0.2 branch, not released): the relay link is now the session, `enc=relay` and the key (about 125 characters with the default relay, about 150 in the QR code with the WebRTC settings; was about 330); the sender's LAN address and token are kept with the relay session and the page reads them from there. The status line says what protects each path: "Direct · encrypted", "Same Wi-Fi · not encrypted", "Via relay · end-to-end encrypted". Tested in headless Chromium on one machine (the LAN-first relay link test passes with the short link). Whether the smaller QR scans faster on a real phone was not tested. Trying LAN, WebRTC and the relay at the same time (plan item 7.1) was not done.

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

- **The relay's host holds a whole upload request before the relay sees it.** Measured on 2026-12-13 against `beamshare.onrender.com` (Render behind Cloudflare) with a test client: a sender streamed 31.5 MB over 17 s while the receiver was connected and reading; the receiver got 0 bytes until the upload ended, then all 31.5 MB in about 2 s. With the receiver not reading, the host accepted a 200 MB upload in full. `beam send` over the relay sends the file as one request, so the receiver sees no progress until the whole file has been uploaded. Not fixed for the CLI yet. This probably explains the 300 MB relay run above that did not complete (not confirmed).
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
