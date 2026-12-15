# BeamShare Capability Matrix

Last reconciled: 2026-12-11 against `main` at `d8df182` and the active recovery branch.

**Scope (2026-12-12):** only CLI `beam send` → browser receiver is supported. Browser sender, reverse upload and live stream rows below are experimental and are not being hardened; see `STATUS.md`.

The wire protocol for the supported path is in [`PROTOCOL.md`](PROTOCOL.md).

This document is intentionally conservative. A capability is not “verified” merely because its unit tests pass or code exists.

## Status Definitions

- **Verified:** Exact file hash or required behavior was exercised through the production path in an automated integration/E2E test.
- **Untested:** Implemented, but the complete production path lacks sufficient automated evidence.
- **Broken:** A known correctness, security, lifecycle, or interoperability defect remains.
- **Unsupported:** Deliberately unavailable or disabled; UI and documentation must not promise it.

## Forward File Transfer Matrix

| Sender | Receiver | Transport | Wire encryption | Fallback/resume | Browser evidence | Status | Main limitation |
|---|---|---|---|---|---|---|---|
| CLI `beam send` | Browser | Direct WebRTC | Plaintext CLI data channel | Offset resume requested by browser | Chromium and Firefox local-loopback exact-hash E2E | **Verified** | External WAN/TURN behavior is not independently isolated in current evidence. |
| CLI with relay enabled | Browser | Direct WebRTC from relay QR | Plaintext CLI data channel; `enc=relay` prevents incorrect decrypt | Can fall back to LAN or relay | Chromium and Firefox local-loopback exact-hash E2E | **Verified** | README still overstates WebRTC encryption. |
| CLI | Browser | Direct LAN HTTP | Plain HTTP | HTTP Range resume | Chromium local-loopback exact-hash E2E | **Verified** | LAN traffic is observable; PNA/custom-receiver behavior remains under audit. |
| CLI with relay enabled | Browser | Preferred LAN HTTP from relay link | Plain HTTP | Falls back to encrypted relay | Chromium exact-hash E2E with an **http** relay on loopback only | **Untested** from the real https relay | From an https page the LAN request is mixed content to a private address. Headless desktop browsers, 2026-12-15 (page on a public-overridden https origin, LAN server on a 192.168 address): Chromium 158 allows it only with the Local Network Access permission (denied without it); Firefox 155 and WebKit 26.6 block it. So on a real phone the relay link probably goes LAN only in Chrome after the user allows local network access, and never in Safari or Firefox. Real phones not tested (#330). |
| CLI | Browser | Relay HTTP | AES-256-GCM framed payload | Plaintext offset control; encrypted resume regression covered | Chromium local relay exact-hash E2E plus Go encrypted-resume test | **Verified** | Public WAN stress and per-session resource quotas remain open; sender control is token-authenticated. |
| CLI | Browser | Automatic WebRTC → LAN fallback | Depends on selected transport | Signaling failure fallback | Chromium exact-hash E2E | **Verified** | Relay fallback after combined WebRTC and LAN failure is not isolated in one automatic-fallback E2E. |
| Browser sender | Browser receiver | Direct WebRTC | AES-256-GCM frames (`enc=all`) | Offset support implemented | Component/jsdom tests only | **Untested** | No real two-browser exact-hash Playwright path. |
| Browser sender | Browser receiver | Relay HTTP fallback | AES-256-GCM frames (`enc=all`) | Poll-driven fallback | No complete E2E | **Untested** | Cross-browser request streaming and retry behavior remain high risk. |
| `beam receive` | CLI | Direct HTTP URL/code | Depends on source | Output file download | Unit coverage only | **Untested** | No binary-level integration test. |
| `beam receive` | CLI | Encrypted relay session | AES-256-GCM frames | Relay offset/download flow | Component coverage only | **Untested** | No standalone relay + CLI exact-hash integration test. |

## Reverse Upload Matrix

| Sender | Receiver | Transport | Encryption | Evidence | Status | Main limitation |
|---|---|---|---|---|---|---|
| Browser receiver | CLI sender | Direct LAN HTTP multipart | Plain HTTP | Go integration test verifies upload then download hash | **Verified** | Browser-driven E2E and public-origin PNA behavior are not verified. |
| Browser receiver | CLI sender | Direct WebRTC | Plain data channel | Component tests only | **Broken** | Async writes can race EOF/close; chunks arriving during the save picker can be stranded. |
| Browser receiver | CLI sender | Relay upload/pull | **Unsupported; disabled** | Explicit jsdom disabled-path regression; relay component path remains available for forward transfers | **Unsupported** | No encrypted browser-to-CLI relay protocol exists yet. Use direct WebRTC or direct LAN HTTP. Concurrent upload identity pairing remains under audit. |
| Browser sender | Browser receiver | Reverse WebRTC upload | Plain/implementation-dependent control path | Component tests only | **Broken** | Unbounded buffering and write/EOF sequencing risks remain. |

## Live Stream Matrix

| Source | Receiver | Transport | Evidence | Status | Main limitation |
|---|---|---|---|---|---|
| CLI stdin | Browser | WebRTC text/data channel | Component tests | **Broken** | Slow clients can lose chunks silently; lifecycle cleanup needs stress coverage. |
| CLI stdin | Browser | LAN SSE | Server/unit coverage | **Broken** | Bounded client channels silently drop when full. |
| CLI stdin | Browser | Relay | Partial component coverage | **Broken** | Resume offsets are incorrect after ring-buffer wrap; long transfers can be expired. |

## Browser Storage and Resume Matrix

| Storage target | Normal completion | Resume | Cancellation cleanup | Evidence | Status |
|---|---|---|---|---|---|
| File System Access picker | Implemented | Seeks into selected file | Not comprehensively defined | Component behavior only | **Untested** |
| OPFS | Streams without full-file RAM copy | Persists and validates temp identity | Partial cleanup logic | Unit/component coverage; transfer E2E does not assert backend | **Untested** |
| Service Worker pipe | Implemented | Not fully specified | Unit cleanup tests | Service-worker unit tests | **Untested** |
| IndexedDB | Implemented | Offset/chunk semantics incomplete | Unit cleanup only | jsdom/component tests | **Untested** |
| RAM Blob fallback | Implemented for smaller files | Not durable | Page-lifetime only | Component tests | **Untested** |

## Browser and Environment Evidence

| Environment | Current evidence | Status |
|---|---|---|
| Chromium on local system Chrome | Seven network-matrix scenarios passed with exact-hash checks where applicable | **Verified** |
| Chromium in GitHub Actions | Required E2E workflow configured; latest protected-branch run must remain green | **Verified** when required check passes |
| Firefox | Restoring the mandatory `a=sctp-port` SDP attribute fixes both direct WebRTC modes; the complete local Firefox suite passes 7/7 and protected run `48293315088` passes | **Verified** for the current network matrix |
| WebKit/Mobile Safari in GitHub Actions | Earlier run `48293315088` required a WebKit Mode 1b retry. After early `ondatachannel` capture, PR #277 run `48295800582` passes 28/28 without retry; targeted storage/request-stream coverage remains incomplete. | **Verified** for the current network matrix; untested for uncovered storage/request-stream cells |
| Real external WAN/TURN | README states local-loopback-only stress evidence | **Untested** |
| Public receiver origin → private LAN | Headless only (see the relay-link LAN row): Chromium 158 needs the Local Network Access permission; Firefox 155 and WebKit 26.6 block it as mixed content | **Untested** on real phones (#330) |

## Known Documentation Mismatches

- README says WebRTC payloads are AES-GCM encrypted, but CLI direct WebRTC currently sends plaintext.
- UI claims complete zero-cloud end-to-end encryption, while local HTTP is plaintext and browser-to-CLI relay reverse uploads are intentionally disabled until an encrypted protocol exists.
- “Always gets through” fallback language is stronger than the verified browser/network matrix.
- Cross-browser workflow success does not yet prove every storage, upload, resume, and cancellation path in each browser.
- Earlier GitHub runs `48289700240` and `48289773791` were red because QR SDP minification removed Firefox's mandatory `a=sctp-port` attribute. Protected run `48293315088` confirms the corrected producer, with one separately tracked WebKit retry.

These claims must be corrected or the implementations upgraded before the recovery freeze ends.

## Immediate Matrix-Closing Tests

- [ ] Two-browser Web Sender → Web Receiver encrypted WebRTC exact-hash E2E.
- [ ] Web Sender `enc=all` relay HTTP fallback exact-hash E2E.
- [ ] Browser → CLI direct WebRTC upload with serialized writes and EOF.
- [x] Browser → CLI relay reverse upload is explicitly disabled with a visible error until an encrypted protocol exists.
- [ ] `beam receive` against a standalone encrypted relay session.
- [ ] Resume before, on, and after encryption frame boundaries.
- [ ] Targeted Firefox/WebKit request-stream, storage, and download tests.
- [ ] Live-stream slow-reader/backpressure and wrapped-offset tests.
