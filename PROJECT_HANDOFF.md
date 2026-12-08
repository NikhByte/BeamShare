# Project Handoff & Context

## 1. Project Overview

- **Goal:** BeamShare (`beam` + Gaze) is a peer-to-peer file transfer and live stdin piping CLI with an embedded zero-install web receiver/sender UI (`Gaze`), designed to work across restrictive campus/corporate Wi-Fi via direct WebRTC `RTCDataChannel`, direct LAN HTTP fallback, and an end-to-end AES-256-GCM encrypted Go relay server (`relay`).
- **Tech Stack:** Go 1.21+ (`cmd/beam`, `cmd/relay`, `internal/*`, `pion/webrtc/v3`, `skip2/go-qrcode`), embedded vanilla JS/HTML/CSS + Service Worker (`internal/assets/web/`), Node built-in test runner + `jsdom` + `pako` + `qrious` + `qrcode-generator`, Playwright + TypeScript (`e2e/`).
- **Current Phase:** Post-PR regression audit, reliability hardening, and local verification (fixes committed locally on `main`; push to `origin/main` pending authorization).

## 2. Completed Work (Done)

- **QR Display & Share Speedup (pushed to `origin/main`, commit `7b8c684` in prior session, now behind `39a75037`):** Replaced the unconditional 2-second WebRTC offer delay with candidate-aware signaling + incremental ICE candidate publishing, embedded `qrious.min.js` properly in `internal/assets/assets.go`, and fixed `showDone()` post-upload QR visibility in `internal/assets/web/app.js`.
- **Relay Teardown & Encrypted Range Resume (`internal/relay/server.go`, `internal/relay/relay_test.go`, `cmd/beam/main.go`):**
  - Prevented session-expiry deadlocks during active multipart uploads/pulls by broadcasting `bufCond` under `stopped = true`, triggering asynchronous `origBody.Close()` in `abortRequestRead`, and removing `defer part.Close()` inside Goroutine A (which risked draining a stalled body on abort).
  - Added `relay_encrypted` session metadata from `beam send` and skipped plaintext `Content-Length` / `io.LimitReader` truncation in `handleDownload` when `relayEncrypted` is true, preventing mid-frame truncation on AES-GCM resumed relay downloads (`TestEncryptedRelayResumeUsesPlaintextOffsetWithoutTruncatingFrames`).
- **Transport-Scoped Encryption & Streaming Safety (`cmd/beam/main.go`, `internal/assets/web/app.js`, `internal/assets/web/app.test.js`):**
  - Switched `runSend` P2P streaming from `streamFileP2P` to `streamFile` (which checks `ReadyState()` and enforces a 5-second flush timeout) and removed unused `streamSender` / `p2p` import in `cmd/beam/main.go`.
  - Added `getTransportEncryptionMode()` and `shouldDecryptTransport()` with explicit `enc=relay` (CLI relay HTTP only; plaintext CLI WebRTC & LAN HTTP), `enc=all` (Web Sender: encrypts both WebRTC and HTTP relay fallback), `enc=webrtc`, and `legacy` modes.
  - Bounded AES-GCM frame length validation to `[28, 1024*1024]` across `WebRTCStreamDecrypter`, `startHTTPDownload()`, and `startWebRTC()`.
  - Removed the full-file `await file.arrayBuffer()` RAM copy on OPFS completion (`triggerSave(file, currentFile.name)`).
  - Consolidated OPFS resume handling via `openOPFSTarget()` and `removeOPFSTempFile()`, storing `opfsFileName` in `beam_resume` and resetting `initialOffset` if no valid partial prefix exists (preventing zero-padded/corrupted resumes), plus `keepExistingData` + `seek(initialOffset)` for `showSaveFilePicker` in `startHTTPDownload()`.
  - Updated `showDone()` to preserve session auth query parameters (`token`, `t`, `s`, `local`, `backend`) in the post-upload share QR URL.
- **E2E Harness & Matrix Coverage (`e2e/harness/cli-runner.ts`, `e2e/tests/transfer-matrix.spec.ts`, `e2e/tests/client-qr.spec.ts`):**
  - Updated `ensureBinariesExist()` to rebuild `bin/beam` and `bin/relay` once per test-runner run instead of testing stale binaries.
  - Added `BEAM_PRINT_QR_URL=1` support in `cmd/beam/main.go` and `(qr url)` parsing in `startBeamSender` so E2E WebRTC tests (`Mode 1` and `Mode 1b`) exercise the real QR URL (`enc=relay`, `sdp=...`, `#k=...`).
  - Added `Mode 1b` (relay-enabled QR plaintext direct WebRTC) and `Mode 2b` (relay share link plaintext LAN HTTP preference) in `e2e/tests/transfer-matrix.spec.ts`; removed unused `jsqr` import from `e2e/tests/client-qr.spec.ts`.
  - Changed E2E screenshots to use Playwright `testInfo.outputPath()`, avoiding collisions with unwritable stale files under `/tmp`.
- **Key Decisions Made:**
  - Keep CLI WebRTC and LAN HTTP plaintext while encrypting remote relay HTTP (`enc=relay`), and encrypt both WebRTC + relay HTTP fallback for Web Sender (`enc=all`), preserving compatibility with `#k=`-only `legacy` links.
  - Use `.playwright.local.config.ts` pointing to `/usr/bin/google-chrome` for local Chromium E2E runs without breaking `playwright.config.ts` for CI.

## 3. Current State & Blockers

- **Working:**
  - `go vet ./...`
  - `npm test` (74/74 JS unit tests passing across 5 suites)
  - `go test -race -count=1 ./...` (all 11 testable Go packages passing uncached; `cmd/relay` has no test files)
  - `npx tsc --noEmit`
  - `npx playwright test --config=.playwright.local.config.ts --output=/tmp/beamshare-playwright-results-3` (7/7 Chromium E2E scenarios passed)
- **Local verification note (2026-12-09):** The initial local Playwright run was blocked in 3 scenarios by unwritable stale `/tmp` screenshots. The tests now write screenshots under Playwright's per-test output path; the clean rerun passed all 7 scenarios. `npx tsc --noEmit` also passed after the change.
  - 20x `-race` stress run of relay upload/pull session-expiry tests (`TestServer_ActiveUploadPipeTeardownOnSessionExpiration`, `TestServer_UploadPipeStreamingTeardownOnSessionExpiration`, `TestServer_SweepExpiredSessionsUnblocksUploadAndPullHandlers`) passed in 33.3s.
- **Broken / In-Progress:**
  - Verified changes are committed locally as `69fb4ea6` (`Harden BeamShare transfers and local E2E coverage`); only the intentionally untracked `.playwright.local.config.ts` remains. Push to `origin/main` is pending explicit authorization.
  - No dedicated Playwright E2E test yet for Web Sender HTTP relay fallback (`enc=all` + `streamFileToHTTP` + `startHTTPDownload`) or live stdin pipe mode in Chromium.
- **Constraints / Gotchas:**
  - **File permissions / Git filemode:** `sudo chmod -R 777 /home/nikhil/BeamShare` was run locally, marking every tracked file's executable mode as changed in `git status`. Use `git -c core.filemode=false status` / `git -c core.filemode=false diff` (or decide whether to restore modes / set `git config core.filemode false`) before staging/committing so mode-only changes are not committed across the repo.
  - **Playwright local browsers:** `playwright.config.ts` expects Playwright-managed Chromium/Firefox/WebKit (`npx playwright install`); locally use `--config=.playwright.local.config.ts` (uses `/usr/bin/google-chrome`) and keep `.playwright.local.config.ts` untracked or gitignored.
  - **Jules v2 rule:** Always use `/home/nikhil/.local/bin/jules` (workspace ID `8fdf6848-6cd4-4aa1-9182-58024e5d82e4`), never legacy Jules v1 alpha `create_session` MCP tools.
  - **Duplicate legacy helper:** `streamFileP2P` in `cmd/beam/main.go` is still referenced by older unit tests in `cmd/beam/main_test.go`; production `runSend` uses `streamFile`.

## 4. Next Steps (Immediate TODOs)

1. Push local commit `69fb4ea6` to `origin/main` after explicit authorization.
2. Add an E2E test (or integration test) covering Web Sender -> HTTP relay fallback (`enc=all` end-to-end encryption through `streamFileToHTTP` -> `startHTTPDownload`) and `beam receive <code>` against an encrypted relay session.
3. Audit `internal/server/server.go` (`AuthMiddleware` vs `s.authMiddleware` double-wrapping and `Access-Control-Allow-Private-Network` behavior for cross-origin `--receiver` / public relay -> LAN HTTP requests) and unify `streamFileP2P` / `streamFile` tests in `cmd/beam/main_test.go`.

## 5. File Map (Important Files Only)

- `PROJECT_HANDOFF.md` - Persistent handoff context checked first and updated on every agent run
- `GEMINI.md` / `AGENTS.md` - Workspace rules (Jules v2 directives + mandatory handoff read/update protocol)
- `cmd/beam/main.go` - CLI entry point (`beam send`, live stdin pipe, `beam receive`, WebRTC/relay orchestration)
- `cmd/relay/main.go` - Standalone relay server binary entry point
- `internal/server/server.go` - Local HTTP server, session token auth, CORS, range download, upload, SSE live stream
- `internal/relay/server.go` - Relay session broker, long-poll control plane, upload/pull & data/download pipes
- `internal/relay/client.go` - CLI relay client with exponential backoff polling and offset-resumable encrypted uploads
- `internal/relay/crypto.go` - Bounded AES-256-GCM frame stream encryption/decryption (`MaxFrameSize = 1MB`)
- `internal/signaling/signaling.go` - Pion WebRTC offer/answer, SDP compression/minification, ICE candidate collection, NAT probe
- `internal/assets/web/app.js` - Gaze web receiver & sender UI, WebRTC/HTTP/SSE transport, OPFS/SW/IDB streaming, client QR
- `internal/assets/web/sw.js` - Service Worker download streaming pipe (`INIT_PORT`, `/sw-download-pipe/`)
- `internal/assets/web/app.test.js` - Node/jsdom unit test suites for Gaze sender/receiver/backpressure/crypto
- `e2e/harness/cli-runner.ts` - Playwright process harness building and driving `bin/beam` and `bin/relay`
- `e2e/tests/transfer-matrix.spec.ts` - Full Chromium network matrix E2E suite (Modes 1, 1b, 2, 2b, 3, 4)
- `.playwright.local.config.ts` - Machine-local Playwright Chromium config using `/usr/bin/google-chrome` (untracked)
