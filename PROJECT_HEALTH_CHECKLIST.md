# BeamShare Project Health Checklist

This is the practical recovery checklist. It intentionally avoids new transports,
protocol redesigns, large refactors, and speculative hardening until the core
product is stable.

## Working Rules

- Keep `main` stable; do not merge speculative or autonomous PRs without review.
- Prefer small, local fixes over new abstractions or parallel implementations.
- Fix reproducible user-visible failures first.
- Do not claim a path works unless it has a repeatable test or an explicit limitation.
- Treat complex fallback/storage behavior as experimental until it is proven by a real transfer test.
- If an over-engineered path breaks a core transfer, comment out or disable that path with a clear reason and preserve the code for later review; do not delete it or replace the working core path with another fallback.
- Keep the simplest known-good path first: direct WebRTC, then basic LAN HTTP, then relay only when explicitly needed.
- Keep this checklist and `PROJECT_HANDOFF.md` updated after each change.

## Checklist

- [x] Verify the existing core flows: CLI → browser WebRTC, LAN HTTP, relay HTTP, and fallback. Chromium Modes 1, 1b, 2, 2b, 3, and 4 passed with exact-hash assertions where applicable.
- [x] Confirm the simplest direct paths remain the default before testing optional fallbacks. Default QR links use `mode=webrtc` and let the receiver fetch signaling; LAN and relay HTTP remain fallback paths.
- [x] Automated browser checks are green: `npm test` 78/78 and the Chromium transfer checklist passes.
- [ ] Fix only reproducible correctness bugs.
- [x] Ensure failed transfers show a clear error instead of hanging or presenting corrupt output as complete. Added a receiver regression test for failed metadata fetches; sender streaming failures were already covered.
- [x] Correct the README's encryption claim to match the currently implemented transports.
- [ ] Reduce the terminal QR footprint by about 50% while preserving mobile scanability.
- [x] Correct remaining UI/documentation claims about encryption, reliability, and fallback guarantees. README and Gaze UI copy now describe route-dependent encryption and best-effort fallback honestly.
- [x] Add only small regression tests for bugs that are actually found. Added focused tests for the early data-channel race and failed receiver metadata requests.
- [x] Keep the repository buildable and understandable from a clean checkout. Current build, vet, race, TypeScript, JS, and Chromium gates pass.
- [ ] Avoid protocol redesigns, new transports, storage backends, and broad rewrites.
- [x] Re-run the core verification suite after each implementation change. Latest full gate passed on 2026-12-10.
- [x] Reassess the checklist after repeated green core-flow runs. Three fresh Chromium matrix runs passed all 7 scenarios (21/21 total); physical QR scanning remains an external check.

## Current Audit Note

The current working tree contains two focused fixes: capture the WebRTC
data-channel event before signaling work completes, and keep the default QR
payload compact by fetching the offer through authenticated signaling. Both have
deterministic coverage and do not add a transport or fallback path. No existing
transfer path has been commented out because no reproducible core-transfer
regression has been demonstrated in this audit.

The reverse-upload audit found a real browser race: chunks and `UPLOAD_EOF`
could overtake a delayed save-picker promise, while the no-picker fallback had
no memory ceiling. The fix serializes that path, sanitizes the filename, and
fails visibly above a 64 MiB in-memory limit; the relay's existing single-slot
replacement semantics remain unchanged.

The relay lifecycle audit now has a concrete implementation contract in
`docs/RELAY_SESSION_LIFECYCLE.md`. It documents the current implicit states and
transitions without adding a speculative state enum. It also calls out two
known limits still requiring code work: absolute session TTL during active
transfers and sweeper restart safety.

## New Finding: WebRTC Opening Delay

The normal CLI QR includes `timeout=10000`. The receiver uses that value as the
maximum ICE-gathering wait before POSTing its SDP answer, so a mobile receiver
can wait about 10 seconds before the data channel opens even when the transfer
will succeed. The local Playwright harness uses `--discovery-timeout=1`, so its
passing matrix does not expose the normal 10-second delay. This is a signaling
latency issue, not evidence of a broken data channel. A safe fix must preserve
cross-network ICE candidates; simply removing the wait could make NAT/TURN
transfers less reliable.

## Verification Log

- 2026-12-10: `npm test` — 78/78 passed, including the receiver failure-state and balanced ICE startup regressions.
- 2026-12-10: Chromium checklist — all checks passed.
- Automated confirmation complete: Go build/vet/race suite, TypeScript, and Chromium transfer checks all pass. Manual phone scanning and physical-device hash checks remain external checks.
- 2026-12-10: The first Braille-based QR compression was reverted because mobile scanning failed. The safer fix now keeps standard half-block rendering and shortens the QR by omitting embedded SDP by default; embedded SDP remains opt-in via `BEAM_EMBED_SDP_IN_QR=1`. Local verification: UI tests, Beam tests, TypeScript, and Chromium E2E 7/7 passed. Mobile scan confirmation is still pending.
- 2026-12-10: Full automated gate passed: both Go binaries built; `go vet ./...`; `go test -race -count=1 ./...`; `npm test` 76/76; `npx tsc --noEmit`; Chromium E2E 7/7.
- 2026-12-10: Final post-cleanup gate passed: Go race suite, `npm test` 77/77, TypeScript, and Chromium E2E 7/7.
- 2026-12-10: Stability reassessment passed: three consecutive fresh Chromium matrix runs completed 21/21 scenarios with exact-hash transfer assertions where applicable.
- 2026-12-10: Balanced WebRTC startup fix implemented: the receiver now waits for the first local ICE candidate or a 1.5-second cap instead of the sender's full 10-second discovery timeout. Existing HTTP fallback remains unchanged; direct transfer coverage passed 7/7.
- 2026-12-10: Added the low-risk `BEAM_HOST` override for multi-homed laptops so QR/link generation can advertise the receiver-facing Wi-Fi IP instead of an unreachable default-route adapter.
- 2026-12-10: Added Web Sender `enc=all` relay HTTP fallback E2E coverage. The receiver's WebRTC was forced to fail, relay HTTP completed the transfer, and the downloaded SHA-256 matched.
- 2026-12-11: Added and tested method guards for relay control routes: register/state/data require POST; poll/pull require GET. Invalid methods now return 405 with an `Allow` header.
- 2026-12-11: Added relay sender-control authentication on the four sender-only relay routes. The random token is returned only during registration, sent in `X-Relay-Sender-Token`, excluded from QR/share URLs, and does not gate receiver `/api/*` links. Go relay tests and browser tests pass; session/resource bounds remain open.
- 2026-12-11: Added a configurable relay session cap with expired-first cleanup, oldest-idle eviction, and busy-session protection. Focused normal and race relay tests pass; per-session connection/pipe/buffer quotas remain open.
- 2026-12-11: Added a conservative per-session long-poll cap. Excess polls return 429 with a retry hint, cancellation releases capacity, and relay/race tests pass; data/pull byte quotas remain open.
- 2026-12-11: Audited relay data/pull resource ownership: pending downloads are single-slot, each direction has one pipe pair, request bodies stream, and state/frame inputs are bounded. Avoided adding a risky concurrent-stream quota that would disrupt existing replacement semantics; reverse-upload hardening is next.
- 2026-12-11: Reverse WebRTC upload hardening passed `npm test` 81/81. Metadata, chunks, and EOF now serialize behind one queue; browser filenames are sanitized; declared sizes are checked; and the no-picker fallback rejects files above 64 MiB before buffering. Focused tests cover delayed picker ordering, filename sanitization, and the visible memory-limit failure.
- 2026-12-11: Reverse-upload full local gate passed: `go vet ./...`, `go test -race -count=1 ./...`, both Go builds, `npm test` 81/81, `npx tsc --noEmit`, and local Chromium Playwright 8/8.
- 2026-12-11: Reconciled the stale relay method-guard checklist entry against `main`: focused normal and race tests pass for POST-only register/state/data and GET-only poll/pull, with 405 plus `Allow` on invalid methods. No production code changed; per-session data/pull bounds are next.
- 2026-12-11: Added and stress-tested per-session relay data/pull handler bounds. `/relay/data` and `/relay/pull` now allow one active handler by default and return retryable 429s for excess callers; pending downloads/pipes remain single-slot and bodies stream without relay-side accumulation. Focused tests pass normally, under race, and 20 repetitions under race.
- 2026-12-11: Added registration rate limiting to the existing failed-lookup limiter: 30 attempts per IP per minute, bounded cleanup, and `429 Retry-After: 60` on excess registration attempts. Focused isolation/expiry tests pass normally, under race, and 20 repetitions under race. Reverse browser-to-CLI relay encryption remains open.
- 2026-12-11: Audited browser-to-CLI relay reverse upload and confirmed the browser multipart body is plaintext to the relay while the CLI saves the raw pull stream. Disabled only that unsafe HTTP fallback with a visible error and documented direct WebRTC/LAN as the supported alternatives. Added a jsdom regression proving no XMLHttpRequest is attempted; no new transport or speculative fallback was added.
- 2026-12-11: Rejected concurrent relay reverse-upload requests with `409 Conflict` while an active upload pipe exists, preserving the original filename/pipe pairing. Updated stale replacement tests to assert pipe preservation; focused relay race and full repository race gates pass.
- 2026-12-11: Added the relay abuse/authentication/exhaustion/session-isolation gate: missing and cross-session sender tokens are rejected on state/poll/data/pull, valid ownership remains accepted, and a busy single-slot registration returns 503 without evicting the active session. Focused tests pass normally and under `-race`.
- 2026-12-11: Defined deterministic cancellation cleanup for browser transfers: failures clear `beam_resume`, abort direct-to-disk writers when supported, terminate the active Service Worker pipe, and retain the existing OPFS/IndexedDB temporary-file cleanup. The focused jsdom suite passes 74/74; exact-hash cancellation/resume E2E remains open.
- 2026-12-11: Added Chromium exact-hash regressions for a real OPFS/LAN HTTP resume and an aborted-first-download followed by retry. Both paths pass against the source SHA-256; normal/direct, relay, and automatic fallback hash checks were already green. Full storage-layer cancellation E2E remains open.
- 2026-12-11: Cross-browser verification reached 36 applicable passes; WebKit/mobile Safari cannot run the new Chromium-specific OPFS/abort fixtures consistently, so those two recovery tests are explicitly skipped there. Existing cross-browser transfer cases remain enabled.
- 2026-12-11: Fixed live-stream silent drops by replacing the non-blocking discard path with cancellation-aware backpressure. Ring-buffer writes now track absolute offsets and reject stale post-wrap relay resumes. Focused normal/race tests, 10x race repetition, and live SSE/relay integration tests pass.
- 2026-12-11: Documented the current relay session lifecycle in `docs/RELAY_SESSION_LIFECYCLE.md`, including observable states, legal transitions, pipe/control ownership, cancellation/expiry behavior, and explicit known limits. This was documentation-only; no speculative state machine or transport/fallback was added.
- 2026-12-11: Fixed a reproducible relay identity edge case: a cancelled upload could leave a stale filename notification beside a closed pipe. Upload notifications now carry filename and matching pipe endpoints as one request object; teardown drains stale notifications, and focused normal/race tests prove the next upload keeps its own identity.
- 2026-12-11: Added authenticated relay transfer lease refresh: registered sessions renew expiry through an owned heartbeat during `/relay/data` and `/relay/pull`, with immediate activity refresh and clean stop on handler return. Tokenless legacy sessions retain absolute TTL; the short-TTL authenticated lease regression passes 20× under race.
- 2026-12-12: Fixed relay sweeper restart/idempotence: each generation captures its own stop channel, start/stop are serialized, and `Stop()` waits for workers before clearing the channel for a fresh restart. The double-stop/restart expiry regression passes normally and 20× under race.
- 2026-12-12: Fixed the immediate-download `/relay/poll` owner-count leak by registering poller-slot cleanup before the fast return. The focused normal/race tests and all local Go/JS/TypeScript/build/Chromium gates pass; stale browser poll auditing remains open.
- 2026-12-12: Made browser sender polling cancellation-safe with an owned AbortController and session/token generation checks. Stop aborts in-flight polls, late old-session responses are ignored, and candidate timers cannot publish into a newer share. Focused jsdom and full local gates pass; repeated race/stress coverage remains.
- 2026-12-12: Added a 25-iteration relay data-cancellation stress regression and ran the focused lifecycle trio 20× under `-race`; blocked writers release their handler slot and both pipe owners. Full local gates pass; only the remaining request-body/pipe edge audit is open.
- 2026-12-12: Completed the relay owner/cancellation audit and hardened the standalone relay binary with bounded HTTP header/idle timeouts plus signal-driven graceful shutdown and relay cleanup. Added timeout configuration coverage; full gates are pending on the lifecycle branch.
- 2026-12-12: Deduplicated the browser WebRTC upload branch by delegating `handleUploadFile()` to the tested `uploadFileP2P()` implementation with visible error handling; CLI streamer deduplication remains open.
- 2026-12-12: Consolidated CLI WebRTC streaming on `streamFile()`, removed the unused duplicate algorithm and semaphore, migrated the focused streamer tests, and merged protected PR #306 after all required checks passed.
- 2026-12-12: Consolidated browser AES-GCM frame parsing on `AESGCMFrameParser` for HTTP and WebRTC, preserving the 1 MiB limit and EOF validation; added parser edge-case coverage and passed the full local Go/JS/TypeScript/build/Chromium gates, including 85/85 JavaScript and 10/10 Chromium cases. Protected review is pending.
- 2026-12-12: Consolidated browser QR generation on the local `qrcodegen` encoder, removed duplicate legacy encoders and the QRious branch, and passed the full local Go/JS/TypeScript/build/Chromium gates, including 85/85 JavaScript and 10/10 Chromium cases. Protected review is pending.
- 2026-12-12: Removed the proven-dead `showQRError()` helper after confirming zero production/test call sites; full gates are pending on the dead-code audit branch.
- 2026-12-12: Reconciled the stale checklist: existing `e2e/tests/client-qr.spec.ts` already covers Web Sender `enc=all` encrypted relay HTTP fallback with forced WebRTC failure and exact SHA-256 verification; local and protected matrices pass.
- 2026-12-12: Added encrypted relay resume boundary coverage at 65,535, 65,536, and 65,537 plaintext bytes around the 64 KiB AES-GCM frame boundary. Each real relay range case returns the exact suffix without a plaintext `Content-Length`; focused normal/race tests and the full local gate pass in commit `5c5f10e`.
- 2026-12-12: Extended the Chromium aborted-download regression to verify cancellation cleanup: `beam_resume` is cleared and all temporary `beam_temp*` OPFS entries are gone before retry; the retry still matches the source hash. Focused 1/1 and full 10/10 Chromium checks pass in commit `0f4e98f`.
- 2026-12-12: Added IndexedDB fallback cancellation coverage: the no-picker live-stream path clears its store during setup and again when `showError()` handles failure. The focused regression and full JavaScript suite pass 86/86 in commit `fd98a8e`; Service Worker ABORT/cancel/error/TTL coverage was also reconciled as already present.
- 2026-12-12: Picker cancellation remains intentionally open. A jsdom-only fixture was tried but did not reach the intended OPFS/IndexedDB capability branch, so it was discarded without commit; the next agent should use a browser-boundary fixture instead of weakening the production path for test convenience.
- 2026-12-12: Closed picker cancellation with two Chromium Playwright cases at the real browser boundary: a cancelled `showSaveFilePicker()` falls back to OPFS, or to the Service Worker pipe when OPFS is unavailable, with no error state, cleared `beam_resume`, and the exact source SHA-256. 30× repeat 60/60; full local gate passes (JS 86/86, Chromium 12/12). New finding: a successful OPFS download leaves its `beam_temp_*` file in OPFS.

## Commands for Manual Verification

Run from the repository root:

```bash
gofmt -l .
go vet ./...
go test -race -count=1 ./...
npm test
npx tsc --noEmit
npx playwright test --config=.playwright.local.config.ts --output=/tmp/beamshare-playwright-results
```

For a clean checkout, also build both binaries first:

```bash
go build -o bin/beam ./cmd/beam
go build -o bin/relay ./cmd/relay
```

Manual behavior checks:

1. Send a small file over direct WebRTC and verify the downloaded hash.
2. Send the same file through LAN HTTP and verify the hash.
3. Send with the relay enabled and verify both the direct path and relay fallback.
4. Try an invalid or expired link and confirm the UI reports a visible failure.
5. Try an empty file and a file with a non-ASCII filename.
6. Interrupt a transfer and confirm it does not report success or leave an unexplained corrupted output.
