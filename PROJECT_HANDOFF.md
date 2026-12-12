# Project Handoff & Context

## 1. Project Overview

- **Goal:** BeamShare (`beam` + Gaze) is a peer-to-peer file transfer and live stdin piping CLI with an embedded zero-install web receiver/sender UI (`Gaze`), designed to work across restrictive campus/corporate Wi-Fi via direct WebRTC `RTCDataChannel`, direct LAN HTTP fallback, and an end-to-end AES-256-GCM encrypted Go relay server (`relay`).
- **Tech Stack:** Go 1.21+ (`cmd/beam`, `cmd/relay`, `internal/*`, `pion/webrtc/v3`, `skip2/go-qrcode`), embedded vanilla JS/HTML/CSS + Service Worker (`internal/assets/web/`), Node built-in test runner + `jsdom` + `pako` + `qrious` + `qrcode-generator`, Playwright + TypeScript (`e2e/`).
- **Current Phase:** Recovery Phase 5 lifecycle/concurrency audit after completing relay auth, bounds, reverse-upload safety, identity pairing, abuse/isolation coverage, deterministic browser cancellation cleanup, exact-hash coverage, and live-stream backpressure/offset handling. The relay session-state contract, authenticated active-transfer expiry refresh, and restart-safe sweeper behavior are complete; the next active item is owner/cancellation auditing. No Jules PR is in scope.
- **Canonical Execution Plan:** `RECOVERY_PLAN.md` is the ordered source of truth for the multi-day recovery, recursive fix loop, switching protocol, exit gates, and parked ambitious alternatives.

## 2. Completed Work (Done)

- **QR Display & Share Speedup (pushed to `origin/main`, commit `7b8c6842`, prior to `39a75037`):** Replaced the unconditional 2-second WebRTC offer delay with candidate-aware signaling + incremental ICE candidate publishing, embedded `qrious.min.js` in `internal/assets/assets.go`, and fixed `showDone()` post-upload QR visibility in `internal/assets/web/app.js`.
- **Relay Teardown & Encrypted Range Resume (`internal/relay/server.go`, `internal/relay/relay_test.go`, `cmd/beam/main.go`):**
  - Prevented session-expiry deadlocks during active multipart uploads/pulls by broadcasting `bufCond` under `stopped = true`, calling asynchronous `origBody.Close()` in `abortRequestRead`, and removing `defer part.Close()` inside Goroutine A.
  - Added `relay_encrypted` session metadata from `beam send` and skipped plaintext `Content-Length` / `io.LimitReader` truncation in `handleDownload` when `relayEncrypted` is true (`TestEncryptedRelayResumeUsesPlaintextOffsetWithoutTruncatingFrames`).
- **Transport-Scoped Encryption & Streaming Safety (`cmd/beam/main.go`, `internal/assets/web/app.js`, `internal/assets/web/app.test.js`):**
  - Switched `runSend` P2P streaming from `streamFileP2P` to `streamFile` (which checks `ReadyState()` and enforces a 5-second flush timeout) and removed unused `streamSender` / `p2p` import in `cmd/beam/main.go`.
  - Added `getTransportEncryptionMode()` and `shouldDecryptTransport()` with explicit `enc=relay` (CLI relay HTTP only; plaintext CLI WebRTC & LAN HTTP), `enc=all` (Web Sender: encrypts both WebRTC and HTTP relay fallback), `enc=webrtc`, and `legacy` modes.
  - Bounded AES-GCM frame length validation to `[28, 1024*1024]` across `WebRTCStreamDecrypter`, `startHTTPDownload()`, and `startWebRTC()`.
  - Removed the full-file `await file.arrayBuffer()` RAM copy on OPFS completion (`triggerSave(file, currentFile.name)`).
  - Consolidated OPFS resume handling via `openOPFSTarget()` and `removeOPFSTempFile()`, storing `opfsFileName` in `beam_resume` and resetting `initialOffset` if no valid partial prefix exists, plus `keepExistingData` + `seek(initialOffset)` for `showSaveFilePicker` in `startHTTPDownload()`.
  - Updated `showDone()` to preserve session auth query parameters (`token`, `t`, `s`, `local`, `backend`) in the post-upload share QR URL.
- **E2E Harness & Matrix Coverage (`e2e/harness/cli-runner.ts`, `e2e/tests/transfer-matrix.spec.ts`, `e2e/tests/client-qr.spec.ts`):**
  - Updated `ensureBinariesExist()` to rebuild `bin/beam` and `bin/relay` once per test-runner run instead of testing stale binaries.
  - Added `BEAM_PRINT_QR_URL=1` support in `cmd/beam/main.go` and `(qr url)` parsing in `startBeamSender` so `Mode 1` and `Mode 1b` exercise the real QR URL (`enc=relay`, `sdp=...`, `#k=...`).
  - Added `Mode 1b` (relay-enabled QR plaintext direct WebRTC) and `Mode 2b` (relay share link plaintext LAN HTTP preference) in `e2e/tests/transfer-matrix.spec.ts`; removed unused `jsqr` import from `e2e/tests/client-qr.spec.ts`.
  - Updated E2E screenshots (`client-qr.spec.ts`, `transfer-matrix.spec.ts`) to write under Playwright `testInfo.outputPath()` instead of `/tmp/...` to avoid permission collisions with stale `/tmp` artifacts.
- **Last Agent Stop Point (`irfan` session, `2026-12-09 01:29–01:32 IST`):**
  - Rebuilt `bin/beam` & `bin/relay`, verified `npx tsc --noEmit` and `npx playwright test --config=.playwright.local.config.ts --output=/tmp/beamshare-playwright-results-3` (7/7 Chromium tests passed), and committed all changes locally on `main` as `f8c15afd` (`Harden BeamShare transfers and local E2E coverage`, 11 files, `+481 / -102`).
  - **Where it stopped:** Did not push `f8c15afd` to `origin/main`; amended commit so `HEAD` changed from `69fb4ea6` to `f8c15afd` (leaving the old hash in `PROJECT_HANDOFF.md` until fixed here); left `bin/beam`, `bin/relay`, and `.git/{config,index,refs/heads/main,objects/*}` objects from that commit owned by `irfan:irfan`; did not yet start the remaining P1/P2 audit items or Jules active insights.
- **Continuation P1 Hardening (working tree after `f8c15afd`, 2026-12-09):**
  - Added atomic, non-clobbering reverse-upload destinations so HTTP, relay, and WebRTC uploads cannot overwrite existing `received_*` files. Reverse uploads preserve an active share; only an idle receive-only HTTP server adopts the uploaded file.
  - Limited `/api/signal/answer` bodies to 1 MiB with HTTP 413 handling.
  - Added a real streamed-request capability probe and TypeError-only XHR fallback for browsers that expose `ReadableStream` but reject streamed fetch request bodies.
  - Added `.playwright.local.config.ts` to `.gitignore` and regression tests for each change.
- **Project Drag Assessment (2026-12-09):** Reviewed the current handoff and repository state. The dominant delivery bottlenecks are uncontrolled autonomous PR intake, excessive transport/state duplication, protocol semantics encoded in URL flags rather than one shared contract, missing cross-browser/failure-path E2E gates, unresolved relay security/lifecycle debt, oversized entry-point files, Git/workspace ownership drift, and an active backlog that exceeds the team’s demonstrated review capacity.
- **Recovery System (2026-12-09):** Added `RECOVERY_PLAN.md` with ordered P0–P2 phases, phase exit gates, a recursive fix loop, Codex/Antigravity switching protocol, a seven-day execution sequence, final recovery criteria, and a separate parking lot for ambitious alternatives. Updated agent instructions so every run reads and maintains both handoff documents.
- **Repository Recovery Commit & Push (2026-12-09):** After the user repaired `.git` ownership, verified no foreign-owned Git metadata remained, confirmed `origin/main` had not advanced, committed the staged recovery batch as `e2496f63`, and pushed `39a75037..e2496f63` to `origin/main`.
- **Protected Workflow & Capability Truth (2026-12-09):** Protected `main` with strict OS, Docker, and Playwright checks; admin enforcement; linear history; resolved conversations; and no force-push/deletion. Added recovery branch/worktree rules, feature freeze, and `docs/CAPABILITY_MATRIX.md`. Commit `ab339518` is pushed in [PR #275](https://github.com/NikhByte/BeamShare/pull/275). Latest CI evidence shows Chromium green but Firefox direct WebRTC modes failing (26/28 E2E tests pass).
- **Firefox Direct-WebRTC Repair (2026-12-09):** CI trace analysis showed QR SDP minification removed the standards-required `a=sctp-port` attribute, causing Firefox to reject `setRemoteDescription` before ICE negotiation. Preserved the attribute and added a compression-boundary regression test. Focused Firefox Modes 1/1b pass 2/2 and the complete local Firefox suite passes 7/7. Fix commit `50454e23` is pushed in stacked [PR #276](https://github.com/NikhByte/BeamShare/pull/276).
- **Recovery Foundation Merged (2026-12-09):** PR #276 was folded into PR #275, all protected OS/Docker/browser checks passed, and PR #275 was squash-merged to `main` as `5ca38c22`. The cross-browser run passed with 27 direct passes and one WebKit Mode 1b retry; Firefox's formerly broken modes passed in protected CI.
- **Early Data-Channel Capture (2026-12-10):** Found that `startWebRTC()` registered `ondatachannel` only after answer submission and candidate fetch, allowing a fast peer to emit the event before a handler existed. The receiver now captures the event immediately after peer-connection creation and starts its 30-second timeout only when signaling reaches the wait stage. A deterministic unit test covers the early event; WebKit Mode 1b passes 10/10 repeated local runs after the change (the unmodified baseline also passed 10/10 locally, so the original CI flake was not deterministically reproduced). Commit `4c4057c8` is pushed in [PR #277](https://github.com/NikhByte/BeamShare/pull/277); protected run `48295800582` passes 28/28 with no retry.
- **Key Decisions Made:**
  - Keep CLI WebRTC and LAN HTTP plaintext while encrypting remote relay HTTP (`enc=relay`), and encrypt both WebRTC + relay HTTP fallback for Web Sender (`enc=all`), preserving compatibility with `#k=`-only `legacy` links.
  - Use `.playwright.local.config.ts` pointing to `/usr/bin/google-chrome` for local Chromium E2E runs without breaking `playwright.config.ts` for CI.

- **Relay Sender Authentication (2026-12-11, branch `codex/relay-sender-auth`):** Added a cryptographically random per-registration sender token, constant-time header validation on `/relay/state`, `/relay/poll`, `/relay/data`, and `/relay/pull`, CORS support for `X-Relay-Sender-Token`, and token propagation through the Go client and browser sender. Receiver `/api/*` access and QR/share URLs remain token-free. Added regression coverage for missing/wrong/correct tokens and browser header/link behavior.
- **Relay Session Bound (2026-12-11, branch `codex/relay-session-bounds`):** Added a configurable `MaxSessions` cap (default 1000). At capacity, expired sessions are reclaimed first, then the oldest idle session is evicted; sessions with active polls, pipes, or pending downloads are preserved, and registration returns 503 when every slot is busy. Added focused eviction/rejection tests.
- **Per-Session Poll Bound (2026-12-11, branch `codex/relay-resource-limits`):** Added configurable `MaxPollersPerSession` (default 32). Excess sender polls receive `429` with `Retry-After: 1`; cancellation releases the slot. No data framing or active transfer ownership was changed.
- **Data/Pull Resource Audit (2026-12-11):** Reviewed the remaining relay data/pull paths. Pending downloads are single-slot, upload/download use one pipe pair per direction with replacement/close semantics, request bodies stream rather than accumulate, and signaling/state/frame inputs are already bounded. No additional quota was added because a naive concurrent-stream cap would break the existing replacement behavior; reverse-upload encryption/identity hardening remains the safer next item.
- **Reverse WebRTC Upload Hardening (2026-12-11, merged PR #288 as `2101f487`):** Serialized reverse-upload metadata, chunks, and EOF behind one promise chain so a delayed save picker cannot race writes or completion. Sanitized browser-provided filenames, rejected declared-size mismatches, and capped the no-picker in-memory fallback at 64 MiB with a visible failure. Added jsdom regressions for picker ordering, filename sanitization, and the memory cap; no relay transport or speculative fallback was added.
- **Relay Method Guards (2026-12-11, already present on `main`):** Verified register/state/data require POST and poll/pull require GET; invalid methods return 405 with `Allow`, covered by `TestServer_RelayRoutesRejectUnexpectedMethods` under normal and race tests. Reconciled the stale unchecked recovery-plan entry without changing relay code.
- **Per-Session Data/Pull Bounds (2026-12-11, branch `codex/recovery-phase3-data-pull-bounds`):** Added configurable default-one active handler slots for `/relay/data` and `/relay/pull`; excess handlers receive `429 Retry-After: 1` without interrupting the active pipe. Existing single-slot pending-download/upload/data pipe ownership and streaming/no-accumulation behavior remain intact. Added normal, race, and 20x race stress regressions.
- **Registration/Lookup Rate Limits (2026-12-11, branch `codex/recovery-phase3-registration-rate-limit`):** Added a separate per-IP registration-attempt window matching the existing 30-per-minute failed-lookup policy. Excess registrations return `429 Retry-After: 60`; the bounded map is swept with failed-lookup records, and separate IPs remain independent. Added normal, race, 20x race, and expiry-cleanup regressions.
- **Browser-to-CLI Relay Reverse Upload Safety (2026-12-11):** Traced the relay reverse-upload path and confirmed browser multipart bytes are plaintext to the relay while the CLI saves the raw pull stream. Disabled only that unsafe HTTP fallback with a visible error; direct WebRTC and direct LAN HTTP remain available. Added a jsdom regression proving no XMLHttpRequest is attempted, with no new transport or speculative fallback.
- **Concurrent Reverse Upload Identity (2026-12-11):** `/api/upload` now returns `409 Conflict` when a session already owns an upload pipe and leaves the original pipe untouched. This prevents the poll filename and pull byte stream from being paired across concurrent requests. Updated stale replacement tests; focused relay race and full repository race gates pass.
- **Relay Abuse/Auth/Isolation Gate (2026-12-11):** Added table-driven tests for missing and cross-session tokens on state, poll, data, and pull, plus an HTTP registration-cap test proving a busy single-slot relay returns 503 without evicting the active session. Focused normal and race tests pass.
- **Live Stream Reliability (2026-12-11):** Replaced silent non-blocking live-client drops with cancellation-aware backpressure. `RingBuffer` now tracks absolute byte positions and `NewLiveStreamReader` rejects offsets outside the retained complete-line range instead of silently skipping data after wraparound. Added queue-drain, stale-offset, SSE, relay-live, and repeated race coverage.

## 3. Current State & Blockers

- **Working (verified on `origin/main` at `83c32f5` and the current owner-audit branch):**
  - `go vet ./...`
  - `npm test` — 83/83 JS unit tests passing across 5 suites
  - `go test -race -count=1 ./...` — all 11 testable Go packages passing uncached (`cmd/relay` has no test files)
  - `npx tsc --noEmit` — clean
  - `npx playwright test --config=.playwright.local.config.ts` — 8/8 Chromium E2E scenarios passing on the merged cancellation-policy commit (Client QR, Web Sender fallback, Modes 1, 1b, 2, 2b, 3, 4)
  - 20x `-race` stress run of relay upload/pull session-expiry tests (`TestServer_ActiveUploadPipeTeardownOnSessionExpiration`, `TestServer_UploadPipeStreamingTeardownOnSessionExpiration`, `TestServer_SweepExpiredSessionsUnblocksUploadAndPullHandlers`) passed in 33.3s.
  - Exact-hash branch focused verification: resumed OPFS/LAN HTTP and aborted-then-retried LAN HTTP Playwright tests pass 2/2 in Chromium; the protected cross-browser run passed its 36 applicable cases and skips only these two browser-specific fixtures because WebKit/mobile Safari lack equivalent OPFS/abort behavior.
  - Live-stream focused verification: server and integration live tests pass under `-race`, including 10 repetitions of the live-stream suite.
  - The merged cancellation/exact-hash gates passed `go vet ./...`, `go test -race -count=1 -timeout=5m ./...`, both Go builds, `npm test` 83/83, and local Chromium 10/10.
- **Broken / In-Progress:**
  - The previous WebKit/data-channel, relay-security, cancellation-policy, exact-hash, live-stream, lifecycle documentation, atomic upload identity, authenticated lease, sweeper lifecycle, poller ownership, stale-poll, and stress work is merged and protected on `main`; the active unmerged work hardens standalone relay HTTP lifecycle.
  - `main` protection approval count is temporarily zero because `NikhByte` is the only collaborator; PRs and strict required checks are still enforced. Raise approvals to one after adding a second reviewer.
  - Several active P1/P2 findings from `jules insights list` (goal `NMZvyi__TKU` "Fix all P1 insights", ~4h ago) and codebase inspection remain open — tracked in the Section 4 checklist below.
- **Constraints / Gotchas:**
  - **File permissions:** Cross-user `.git` ownership is repaired. Continue checking staged diffs for accidental file-mode changes because an earlier recursive `chmod 777` affected the workspace.
  - **Playwright local browsers:** `playwright.config.ts` expects Playwright-managed browsers (`npx playwright install`); locally use `--config=.playwright.local.config.ts` (uses `/usr/bin/google-chrome`) and keep `.playwright.local.config.ts` untracked or gitignored.
  - **Relay binary restart:** The standalone relay is a compiled process and does not hot-reload after `git pull`; stop it, rebuild `bin/relay`, and restart it. The merged binary's CORS response includes `X-Relay-Sender-Token`; an older process will return 400 `EOF` for an empty state body and omit that header.
  - **Jules v2 rule:** Always use `/home/nikhil/.local/bin/jules` (workspace ID `8fdf6848-6cd4-4aa1-9182-58024e5d82e4`), never legacy Jules v1 alpha `create_session` MCP tools.
  - **Agent engagement loop:** On every run, pick the highest-priority unchecked `[ ]` items in Section 4, verify each fix with tests, mark `[x]` with commit hash/notes, and append any newly found bugs or `/home/nikhil/.local/bin/jules insights list` items so the backlog never goes stale.

## 4. Next Steps (Continuous Engagement Checklist)

`RECOVERY_PLAN.md` is now the canonical detailed checklist. This section remains the short current-work view and must agree with that plan.

### Phase A — Git Hygiene & Push Readiness
- [x] **Finish repository recovery:** Ownership, clean history, commit/push, recovery branch convention, feature freeze, and protected `main` are established. Recovery work now proceeds only through isolated branches and PR checks.
- [x] **Ignore local Playwright config:** Added `/.playwright.local.config.ts` to `.gitignore`.

### Phase B — P1 Security, Auth & Reliability Fixes (Active Jules P1 Insights + Audit)
- [x] **Guard reverse uploads against hijacking/clobbering (`internal/server/server.go`, `cmd/beam/main.go`):** Atomic `O_EXCL` creation adds numeric suffixes on collisions; relay/WebRTC uploads preserve the active share, while HTTP adopts a file only for an idle receive-only server.
- [x] **Authenticate relay sender control routes (`internal/relay/server.go`, `internal/relay/client.go`, `internal/assets/web/app.js`):** `/relay/register` returns a random sender token; state/poll/data/pull require `X-Relay-Sender-Token` for registered sessions; Go and browser senders propagate it; receiver `/api/*` routes and QR links remain public to the receiver.
- [x] **Enforce relay control-route methods (`internal/relay/server.go`):** register/state/data require POST; poll/pull require GET; invalid methods return 405 with an `Allow` header and focused normal/race tests pass.
- [x] **Bound active relay sessions (`internal/relay/server.go`):** Added configurable `MaxSessions` (default 1000), expired-first reclamation, oldest-idle eviction, and 503 rejection when all sessions are busy.
- [x] **Bound per-session long-poll handlers (`internal/relay/server.go`):** Added configurable `MaxPollersPerSession` (default 32), `429 Retry-After: 1` on excess polls, and cancellation-safe slot release.
- [x] **Bound per-session data/pull handlers and bytes (`internal/relay/server.go`):** `/relay/data` and `/relay/pull` have configurable default-one active handler slots with `429 Retry-After: 1` for excess callers. Pending downloads and each direction's pipe pair remain single-slot/replacement-owned; data/pull bodies stream through `io.Pipe` without accumulating server buffers.
- [x] **Rate-limit registration and failed session lookups (`internal/relay/server.go`):** Registrations and failed lookups are capped at 30 attempts per IP per one-minute window; registration excess returns 429 with `Retry-After: 60`. Both maps are bounded and swept; existing session-enumeration tests and new registration isolation/expiry tests pass.
- [x] **Bound WebRTC signaling & reverse-upload memory (`internal/signaling/signaling.go`, `internal/assets/web/app.js`):** `/api/signal/answer` retains its tested 1 MiB limit. Reverse metadata/chunks/EOF are serialized, `reverseName` is sanitized, and the no-picker `reverseChunks` fallback is capped at 64 MiB; oversized transfers fail visibly before buffering.
- [x] **Disable unsafe browser-to-CLI relay reverse upload (`internal/assets/web/app.js`):** Relay-mode HTTP reverse upload now fails visibly before creating an XHR because the current relay path is plaintext to the relay; direct WebRTC and LAN HTTP remain available, and the capability matrix is explicit.
- [x] **Prevent concurrent reverse-upload identity mismatch (`internal/relay/server.go`):** Reject active-session upload replacement with `409 Conflict` and preserve the existing pipe/filename pairing; focused normal/race tests cover rejection and pipe identity.
- [x] **Define browser cancellation cleanup (`internal/assets/web/app.js`):** Failed or cancelled transfers clear `beam_resume`, abort active direct-to-disk writers when supported, terminate the active Service Worker pipe, and retain the existing OPFS/IndexedDB temporary-file cleanup. The user receives an explicit error and no partial output is presented as complete; focused jsdom coverage passes 74/74.
- [x] **Verify exact transfer hashes (`e2e/tests/transfer-matrix.spec.ts`):** Existing normal/direct, relay, and automatic-fallback tests compare SHA-256. Added a real OPFS-prefix resume test and an aborted-first-download/retry test; both pass locally and compare the final download with the source hash.
- [ ] **Audit cross-origin PNA & token handling (`internal/server/server.go`, `internal/assets/web/app.js`):** Verify `Access-Control-Request-Private-Network` / `Access-Control-Allow-Private-Network` handling for authenticated `--receiver` / public relay -> LAN HTTP requests (`server.go` currently wraps both `ServeHTTP` and individual handlers in `AuthMiddleware`), check `sessionStorage` / URL `?token=` stripping so tokens don't leak in browser history/Referrer headers, and verify `handleUploadFile` HTTP path (`app.js`) works reliably across browsers and retries.
- [ ] **Audit & fix browser relay upload reliability (`internal/assets/web/app.js`):** `[x]` Added tested request-body-stream detection plus TypeError-only XHR fallback. `[x]` Disabled the unsafe browser-to-CLI relay reverse-upload fallback with a visible error and documented direct WebRTC/LAN alternatives. `[ ]` Add Web Sender `enc=all` HTTP fallback E2E coverage.

### Phase C — P2 Code Deduplication & Server Lifecycle Hardening
- [x] **Fix live-stream drops and stale relay offsets (`internal/server/server.go`):** Live subscribers now receive cancellation-aware backpressure instead of silently dropped chunks. Ring-buffer absolute byte positions make stale post-wrap offsets return an explicit error. Focused normal/race, repeated stress, SSE, and relay-live integration tests pass.
- [x] **Document relay session lifecycle (`docs/RELAY_SESSION_LIFECYCLE.md`):** Recorded the observable registered/waiting/signaling/transferring/cancelling/complete/expired/closed states, legal transitions, ownership rules, and known limits without adding a speculative state enum or changing transport behavior.
- [x] **Keep relay upload identity atomic (`internal/relay/server.go`):** Upload poll notifications now carry the filename and matching pipe endpoints together; stale queued notifications are removed when their pair closes, and pull consumes the same request identity. Focused normal/race coverage proves a cancelled upload cannot poison the next filename/pipe pairing.
- [x] **Refresh authenticated relay transfer leases (`internal/relay/server.go`):** Registered sender-token sessions renew their expiry through an owned heartbeat while `/relay/data` or `/relay/pull` is active; activity writes refresh immediately, and tokenless legacy in-process sessions retain absolute TTL behavior. Focused expiry/teardown tests pass normally, under race, and the authenticated lease test passes 20× under race.
- [x] **Make relay sweepers restart-safe (`internal/relay/server.go`):** Each sweeper generation captures its own stop channel; `Stop()` is idempotent, waits for old sweeper goroutines, clears the closed channel, and permits a later start to create fresh tickers. Focused normal/race stress coverage passes.
- [x] **Release immediate relay download poll slots (`internal/relay/server.go`):** Register poller-slot cleanup before the immediate-download fast path returns, so repeated sender polls cannot consume `MaxPollersPerSession`. A focused normal test and 20× race run pass.
- [x] **Abort stale browser sender polls (`internal/assets/web/app.js`):** Sender polling now owns an `AbortController`, captures the session/token generation, aborts on Stop, and ignores late responses or retry timers from an older share. A focused jsdom regression proves an aborted old response cannot call the peer connection.
- [x] **Repeat relay cancellation stress (`internal/relay/server_test.go`):** A bounded 25-iteration stress regression repeatedly cancels a blocked `/relay/data` writer and verifies the handler slot and both data-pipe owners are released; the focused lifecycle trio passes 20× under `-race`.
- [x] **Harden standalone relay server lifecycle (`cmd/relay/main.go`):** Use an `http.Server` with `ReadHeaderTimeout` / `IdleTimeout`, run it under a signal-aware lifecycle, and gracefully call `Shutdown` followed by `relay.Server.Stop()` on `SIGINT`/`SIGTERM`. Configuration coverage passes.
- [x] **Deduplicate browser WebRTC upload (`internal/assets/web/app.js`):** `handleUploadFile()` now delegates its WebRTC branch to the tested `uploadFileP2P()` path with visible error handling.
- [x] **Deduplicate CLI WebRTC streaming (`cmd/beam/main.go`, `cmd/beam/main_test.go`):** Removed the unused duplicate `streamFileP2P` algorithm and its semaphore; the existing CLI tests now exercise the production `streamFile()` implementation directly.
- [x] **Deduplicate WebRTC upload & streaming paths (`internal/assets/web/app.js`, `cmd/beam/main.go`):** Browser WebRTC uploads now delegate to `uploadFileP2P()`, and CLI streaming tests now exercise the production `streamFile()` implementation, so both paths have one authoritative implementation.
- [x] **Deduplicate QR generation (`internal/assets/web/app.js`):** Removed the unused legacy QR encoders and third-party QRious branch; production renderers and test helpers now use the same local `qrcodegen` encoder and error-correction settings.
- [x] **Delete proven-dead QR error helper (`internal/assets/web/app.js`):** `showQRError()` had no production/test call sites and was removed without changing the active QR or transfer paths.
- [ ] **Inspect active Jules P1/P2 insights regularly:** Run `/home/nikhil/.local/bin/jules insights list` and `/home/nikhil/.local/bin/jules assessments list` to reconcile remaining P1/P2 insights (e.g., Vercel rewrite soft-404s, percent-encoded `#k=` edge cases, live pipe relay fallback) against current `main`.

### Phase D — Testing & CI/CD Hardening
- [x] **Restore Firefox direct WebRTC compatibility:** Preserve mandatory `a=sctp-port` through QR SDP compression. Regression test passes under `-race`; focused Firefox Modes 1/1b pass 2/2 and the full Firefox suite passes 7/7 locally.
- [x] **Capture incoming WebRTC data channels before signaling awaits:** Register `ondatachannel` immediately after peer creation so fast browsers cannot emit the event before the receiver starts listening; deterministic unit test added and WebKit Mode 1b repeated 10/10 locally.
- [ ] **Add E2E test for Web Sender `enc=all` HTTP relay fallback:** Verify in Playwright Chromium that a Web Sender session falling back to `streamFileToHTTP` -> `startHTTPDownload` transfers encrypted chunks and saves an exact hash-matched file.
- [ ] **Add integration tests for `cmd/relay` and `beam receive <code>`:** Test the standalone `relay` binary end-to-end (startup, `/relay/*` + `/api/*`, graceful shutdown) and test `beam receive <relay-url>` against an AES-GCM encrypted relay session.
- [ ] **Add E2E stream cancellation, resume & multi-browser tests:** Add Playwright tests covering aborted/cancelled downloads (verifying Service Worker / OPFS cleanup and zero leaked goroutines) and verify `webkit` / `firefox` E2E compatibility when Playwright browsers are installed.
- [ ] **Upgrade CI workflows (`.github/workflows/ci.yml`, `.github/workflows/e2e.yml`):** Enable `go test -race ./...` (on Linux/macOS), `go vet ./...`, `npx tsc --noEmit`, fail-fast exit code propagation, and automated validation of `Dockerfile` / `render.yaml` / `vercel.json`.

## 5. File Map (Important Files Only)

- `PROJECT_HANDOFF.md` - Persistent handoff context & continuous checklist checked first and updated on every agent run
- `RECOVERY_PLAN.md` - Canonical ordered recovery checklist, recursive execution loop, agent-switch protocol, phase gates, and deferred alternatives
- `GEMINI.md` / `AGENTS.md` - Workspace rules (Jules v2 directives + mandatory handoff read/update protocol)
- `cmd/beam/main.go` - CLI entry point (`beam send`, live stdin pipe, `beam receive`, WebRTC/relay orchestration)
- `cmd/relay/main.go` - Standalone relay server binary entry point
- `internal/server/server.go` - Local HTTP server, session token auth, CORS, range download, upload, SSE live stream
- `internal/server/sanitize.go` - Filename sanitization and atomic non-clobbering reverse-upload file creation
- `internal/relay/server.go` - Relay session broker, long-poll control plane, upload/pull & data/download pipes
- `internal/relay/client.go` - CLI relay client with exponential backoff polling and offset-resumable encrypted uploads
- `internal/relay/crypto.go` - Bounded AES-256-GCM frame stream encryption/decryption (`MaxFrameSize = 1MB`)
- `internal/signaling/signaling.go` - Pion WebRTC offer/answer, SDP compression/minification, ICE candidate collection, NAT probe
- `internal/assets/web/app.js` - Gaze web receiver & sender UI, WebRTC/HTTP/SSE transport, OPFS/SW/IDB streaming, client QR
- `internal/assets/web/sw.js` - Service Worker download streaming pipe (`INIT_PORT`, `/sw-download-pipe/`)
- `internal/assets/web/app.test.js` - Node/jsdom unit test suites for Gaze sender/receiver/backpressure/crypto
- `e2e/harness/cli-runner.ts` - Playwright process harness building and driving `bin/beam` and `bin/relay`
- `e2e/tests/transfer-matrix.spec.ts` - Full Chromium network matrix E2E suite (Modes 1, 1b, 2, 2b, 3, 4)
- `docs/RECOVERY_WORKFLOW.md` - Recovery branch/worktree ownership, feature freeze, and protected-PR process
- `docs/CAPABILITY_MATRIX.md` - Conservative verified/broken/untested capability inventory and evidence gaps
- `.github/workflows/ci.yml` & `.github/workflows/e2e.yml` - GitHub Actions CI & Playwright E2E workflows
- `Dockerfile` / `render.yaml` / `vercel.json` - Relay container & deployment configs
- `.playwright.local.config.ts` - Machine-local Playwright Chromium config using `/usr/bin/google-chrome` (untracked)

## Active Switching Block

Active item: Phase 6 proven-dead code cleanup
Status: browser upload, CLI streaming, AES-GCM frame parsing, and QR generation now each have one authoritative implementation; the proven-dead QR error helper is removed and needs the local gates plus protected review
Branch and HEAD: `codex/recovery-phase6-dead-code-audit` from `origin/main` at `1af0efa`
Files changed: `internal/assets/web/app.js`, `PROJECT_HANDOFF.md`, `PROJECT_HEALTH_CHECKLIST.md`, and `RECOVERY_PLAN.md`
Invariant being protected: relay state transitions must remain observable, ownership must stay paired, and cancellation/expiry must unblock every handler without introducing a parallel transport or speculative fallback.
Evidence/reproducer: `showQRError()` is defined but has no call sites in production or tests and is not exported; the active `renderQRCode()` error handling remains unchanged.
Tests already run and exact results: the preceding QR branch passed `npm test` (85/85), full Go/TypeScript/build gates, and local Chromium Playwright (10/10). This dead-code branch still requires the local gates and protected review.
Tests still required: run the full local gates, open a protected PR, and merge only when every required check is green.
Blocker, if any: none; do not add a new transport or a speculative buffering fallback.
Exact next command or edit: run the full local gates, commit the proven-dead helper cleanup, open its protected PR, and merge only after every required check is green; then inspect the next dead-code candidate.
Do not touch: do not merge Jules/autonomous PRs, add new transports, or place sender tokens in URLs/QRs.
