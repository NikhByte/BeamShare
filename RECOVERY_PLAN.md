# BeamShare Recovery Plan

This is the canonical execution checklist for restoring BeamShare to a reliable, understandable, and maintainable state. Codex, Antigravity, Jules, and human contributors must update this file after every completed change, failed attempt, newly discovered blocker, or priority change.

`PROJECT_HANDOFF.md` answers **where the last run stopped**. This file answers **what must be done, in what order, and what “done” means**.

## 1. Recovery Objective

Restore a trustworthy release where:

- Every advertised transfer path is either verified or explicitly disabled.
- File bytes are never silently corrupted, truncated, dropped, decrypted incorrectly, or overwritten.
- Relay control routes are authenticated and resource-bounded.
- One documented protocol defines encryption, offsets, resume, fallback, and compatibility behavior.
- Production uses the same implementations exercised by tests.
- Switching agents never loses the active task, evidence, commands, or next action.
- New features remain frozen until the recovery exit gate passes.

## 2. Non-Negotiable Operating Rules

- [ ] Read `PROJECT_HANDOFF.md`, then this file, before inspecting or modifying code.
- [ ] Run `git status -sb` and record the active branch, staged changes, unstaged changes, and ownership blockers before work.
- [ ] Run `/home/nikhil/.local/bin/jules insights list -w 8fdf6848-6cd4-4aa1-9182-58024e5d82e4` before selecting new work.
- [ ] Keep exactly one primary recovery item in progress. Small independent checks may be delegated, but agents must not edit overlapping files concurrently.
- [ ] Do not merge autonomous PRs directly into `main`. Review them against this plan and the full release gate first.
- [ ] Do not add features, redesign UI, rename the product, change protocols, or perform broad rewrites while a P0/P1 recovery item remains open.
- [ ] Every bug fix starts with a reproducer or failing regression test when practical.
- [ ] Every change ends with focused tests, the appropriate full gate, documentation updates, and a small commit.
- [ ] Never claim a task is complete when verification was skipped, flaky, unavailable, or only mocked.
- [ ] Keep `PROJECT_HANDOFF.md` concise and current; keep durable execution detail and checklists here.

## 3. Recursive Fix Loop

Use this loop for every checklist item. If any step fails, stop advancing and create a sub-item describing the failure.

- [ ] **Select:** Take the highest-priority unchecked item whose prerequisites are complete.
- [ ] **Inspect:** Identify the production call path, duplicate implementations, current tests, protocol assumptions, and failure boundaries.
- [ ] **Reproduce:** Produce the failure with the smallest realistic test or command. Record exact evidence.
- [ ] **Specify:** Write the invariant that must remain true, such as “resume offsets are plaintext byte offsets” or “reverse uploads never replace the active share.”
- [ ] **Fix minimally:** Change the smallest authoritative implementation. Avoid parallel implementations and compatibility guessing.
- [ ] **Focused verification:** Run the directly affected unit, integration, race, or browser tests.
- [ ] **Adversarial verification:** Test cancellation, malformed input, zero bytes, large files, retry, timeout, and concurrency where relevant.
- [ ] **Full verification:** Run the release gate required for the phase.
- [ ] **Document:** Update this file and `PROJECT_HANDOFF.md` with results, commit, open risks, and the exact next item.
- [ ] **Commit:** Create one reviewable commit. Do not mix unrelated cleanup.
- [ ] **Reassess:** Re-run Jules insights and check whether the fix exposed a higher-priority issue.

## 4. Agent Switching and Pause Protocol

Before pausing or switching between Codex and Antigravity, the active agent must leave this block in `PROJECT_HANDOFF.md`:

```text
Active item:
Status: not-started | reproducing | fixing | verifying | blocked | complete
Branch and HEAD:
Files changed:
Invariant being protected:
Evidence/reproducer:
Tests already run and exact results:
Tests still required:
Blocker, if any:
Exact next command or edit:
Do not touch:
```

Rules:

- [ ] The incoming agent verifies Git state before trusting the handoff.
- [ ] The incoming agent continues the active item instead of restarting the audit.
- [ ] If the handoff and repository disagree, repository evidence wins and the discrepancy is documented.
- [ ] Agents may not amend, reset, discard, or overwrite another agent’s uncommitted changes.
- [ ] Subagents report findings to the primary agent; only the primary agent integrates overlapping changes.

## 5. Ordered Recovery Checklist

### Phase 0 — Regain Control of the Repository (P0, do first)

- [x] Fix `.git` ownership so the normal project user can create objects, commits, branches, and refs. Verified 2026-12-09: no `.git` entries remain owned by another user.
- [x] Remove accidental `chmod 777`/file-mode drift without losing content changes. Verified 2026-12-09: staged diff contains no unexplained mode-only changes.
- [x] Verify staged and unstaged changes line by line; preserve the already verified continuation fixes. Verified 2026-12-09: unstaged tree clean, staged diff passes `git diff --cached --check`.
- [x] Commit the staged recovery batch with a clear message. Committed as `e2496f63` after the previously verified `f8c15afd` batch.
- [x] Push the known-good commits only after confirming the remote has not advanced unexpectedly. Pushed `39a75037..e2496f63` to `origin/main` on 2026-12-09.
- [x] Create a recovery branch/worktree convention: `codex/recovery-*` or `antigravity/recovery-*`; stop direct multi-agent edits on `main`. Documented in `docs/RECOVERY_WORKFLOW.md`; first branch is `codex/recovery-phase1-capability-matrix`.
- [x] Add branch protection or a documented equivalent: strict Linux/macOS/Windows tests, Docker verification, Playwright matrix, PR-only changes, resolved conversations, linear history, admin enforcement, and no force-push/deletion. Approval count is temporarily zero because the repository has only one collaborator; raise it when a second reviewer is added.

**Exit gate:** clean writable repository, no unexplained mode changes, all recovery work committed, local and remote history understood.

### Phase 1 — Freeze Scope and Establish the Truth (P0/P1)

- [x] Announce a feature freeze until Phase 8 passes. Enforced in agent instructions and `docs/RECOVERY_WORKFLOW.md`.
- [x] Inventory every advertised capability from README, CLI help, UI, deployment files, and release notes. Recorded in `docs/CAPABILITY_MATRIX.md`.
- [x] Build a transfer matrix covering sender, receiver, transport, encryption, fallback, resume, reverse upload, storage target, and browser.
- [x] Mark each matrix cell `verified`, `broken`, `untested`, or `not supported`.
- [x] Disable or clearly label broken paths instead of leaving silent fallback behavior: the browser-to-CLI relay reverse-upload fallback is now explicitly disabled and documented.
- [x] Identify production implementations that are not exercised by tests and tests that target unused implementations. Matrix records browser sender, reverse upload, live stream, storage, and `beam receive` gaps; duplicate-path removal remains Phase 6 work.
- [x] Reconcile active Jules insights with this checklist; close stale items only with evidence. Active P1/P2 items are represented; Jules status itself is not changed without its own evidence workflow.

**Exit gate:** one truthful capability matrix and no unsupported capability presented as working.

### Phase 2 — Define One Transfer Protocol (P1)

- [ ] Write `docs/PROTOCOL.md` describing protocol version, roles, session creation, signaling, data framing, fallback, and termination.
- [ ] Define encryption per transport. State exactly which paths are plaintext, encrypted, or unsupported.
- [ ] Define byte domains: plaintext offsets, ciphertext frames, HTTP ranges, progress counters, and total sizes.
- [ ] Define AES-GCM framing once: frame header, nonce, tag, maximum frame size, EOF behavior, and malformed-frame handling.
- [ ] Define resume semantics for WebRTC, LAN HTTP, relay HTTP, OPFS, Service Worker, IndexedDB, and file-picker targets.
- [ ] Replace inference from scattered URL flags with a validated transfer manifest/capability object where feasible.
- [ ] Define compatibility behavior for legacy `#k=` links and a retirement date or migration path.
- [ ] Add protocol conformance tests shared across browser and Go implementations.

**Exit gate:** the browser, CLI, relay, tests, and documentation agree on the same bytes and state transitions.

### Phase 3 — Secure and Bound the Relay (P1)

- [x] Add a cryptographically random sender-control token during `/relay/register`.
- [x] Require sender authentication for `/relay/state`, `/relay/poll`, `/relay/data`, and `/relay/pull`.
- [x] Keep receiver access separate from sender-control authority.
- [x] Enforce HTTP methods on every relay route; register/state/data require POST and poll/pull require GET, with 405/Allow regression coverage.
- [x] Add a maximum active-session count with deterministic expired/LRU eviction.
- [x] Add per-session limits for pending downloads, reverse uploads, pipes, buffered bytes, and concurrent handlers: pending downloads and pipe ownership are single-slot, request bodies stream without accumulation, and `/relay/data` plus `/relay/pull` now cap active handlers at one by default with retryable 429 responses.
- [x] Add a bounded long-poll handler count per session; excess polls return 429 and cancellation releases the slot.
- [x] Add registration and failed-lookup rate limits suitable for public deployment: cap both at 30 attempts per IP per one-minute window, bound each map at 10,000 entries, sweep expired records, and return 429/Retry-After for excess registrations.
- [x] Encrypt browser-to-CLI reverse relay uploads end to end or temporarily disable that path and correct the documentation: the unsafe relay HTTP reverse-upload fallback is disabled with a visible error; direct WebRTC/LAN paths remain available.
- [x] Prevent concurrent reverse uploads from pairing one filename with another upload’s bytes: `/api/upload` returns 409 while a session upload pipe exists and preserves the active pipe; focused normal/race regressions cover the rejection and pipe identity.
- [x] Add abuse, authentication, exhaustion, and session-isolation tests: all four sender-control routes reject missing or cross-session tokens; valid ownership remains accepted; registration returns 503 when the only session slot is busy; existing rate-limit and per-handler exhaustion tests remain green.

**Exit gate:** knowing a session ID alone cannot control the sender, and an unauthenticated client cannot exhaust relay memory indefinitely.

### Phase 4 — Eliminate Data Loss and Corruption (P1)

- [x] Fix encrypted relay resume truncation caused by plaintext lengths being applied to ciphertext frames.
- [x] Scope decryption to the actual transport so relay-enabled QR links do not decrypt plaintext WebRTC/LAN transfers.
- [x] Prevent reverse uploads from clobbering files or silently replacing an active share.
- [x] Preserve and validate OPFS resume identity instead of seeking into a new empty file.
- [x] Serialize reverse WebRTC writes and EOF so close cannot race pending writes.
- [x] Queue chunks while the save picker is pending so they are written in order, or reject the transfer visibly when the bounded no-picker path cannot accept it.
- [x] Remove unbounded `reverseChunks` buffering and sanitize all browser-provided filenames; the no-picker fallback is capped at 64 MiB.
- [x] Make cancellation delete or retain partial files according to an explicit resume policy: failed or cancelled browser transfers clear `beam_resume`, discard temporary IndexedDB/OPFS/Service Worker state, abort direct-to-disk writers when supported, and never call `showDone`; successful transfers already clear resume metadata.
- [x] Verify exact hashes after normal, resumed, retried, cancelled, and fallback transfers: the existing matrix covers normal/direct, relay, and automatic fallback; Chromium-only regressions seed a real OPFS partial prefix for resumed LAN HTTP and abort the first download before retrying. Both new paths compare the final downloaded SHA-256 with the source. WebKit/mobile Safari are explicitly skipped for these fixtures because CI lacks the same OPFS/abort behavior; full cancellation/storage-layer E2E coverage remains a separate Phase 7 item.
- [x] Fix live-stream silent drops with backpressure or sequence-aware buffering: live SSE and relay readers now block a producer only while a subscriber's bounded queue is full, and subscriber cancellation releases the writer; no chunk is discarded by a non-blocking default path.
- [x] Track absolute live-stream offsets after ring-buffer wrap and reject offsets older than retained data: the ring records total bytes written, maps relay resume offsets to the retained complete-line window, and returns an explicit error for stale or future offsets.

**Exit gate:** every supported path either delivers the exact source hash or returns an explicit failure without presenting a corrupt file as complete.

### Phase 5 — Make Lifecycle and Concurrency Explicit (P1/P2)

- [x] Document relay session states and allowed transitions: registered, waiting, signaling, transferring, cancelling, complete, expired, closed. `docs/RELAY_SESSION_LIFECYCLE.md` records the current implicit-state model, ownership/cancellation rules, legal transitions, implementation limits, and focused test evidence without introducing a speculative state-machine abstraction.
- [x] Replace loosely coupled filename channels and data pipes with atomic request objects where identity must stay paired: relay upload notifications now carry the filename and matching pipe endpoints as one internal request object, stale notifications are drained when the pair closes, and pull uses the same object rather than reconstructing identity from separate fields.
- [x] Make session expiry refresh while an authenticated transfer is active: registered sessions with sender tokens renew through an owned lease heartbeat during `/relay/data` and `/relay/pull`; tokenless in-process sessions retain the previous absolute-TTL behavior.
- [x] Make sweeper start/stop restart-safe and idempotent: each ticker goroutine captures its generation stop channel; a lifecycle mutex serializes start/stop; `Stop()` is idempotent, waits for old goroutines, and clears the closed channel before restart.
- [x] Ensure every long poll, request body, pipe, goroutine, and data channel has one owner and a cancellation path: the audit verified handler-owned bounded bodies, custom upload abort/close, session-owned matching pipe closure, and request/session/done cancellation for every blocking goroutine. Immediate poll-slot cleanup, stale browser poll cancellation, and repeated data-cancellation stress are covered by focused tests and the full race gate.
- [x] Abort stale browser sender polls and prevent an old session from mutating a newer share: sender polling owns an `AbortController`, captures the session/token and generation, aborts on Stop, cancels retry waits, and checks ownership after every await before acting. Candidate publication timers use the same share generation.
- [x] Add repeated race/stress tests for expiry, replacement, cancellation, slow readers, and simultaneous requests: existing focused tests cover expiry/replacement/slow-reader/simultaneous handler limits, and the new 25-iteration blocked `/relay/data` cancellation stress test verifies handler-slot and pipe ownership release; the lifecycle trio passes 20× under `-race`.

**Exit gate:** no known goroutine leaks, deadlocks, stale-session mutations, silent drops, or identity mismatches under stress.

### Phase 6 — Remove Duplicate Implementations (P2)

- [x] Keep one production CLI WebRTC file streamer: removed the unused duplicate `streamFileP2P` algorithm and semaphore, and migrated its focused tests to the production `streamFile()` implementation.
- [x] Keep one browser WebRTC upload implementation and make all call sites use it.
- [x] Keep one AES-GCM frame parser with the same limits for HTTP and WebRTC: HTTP and WebRTC receivers now use `AESGCMFrameParser` for identical framing, limits, fragmentation, and EOF validation.
- [x] Keep one QR generation path used by both production and tests: production canvas/SVG renderers and client helpers now share the local `qrcodegen` encoder, with the unused legacy encoders and QRious branch removed.
- [ ] Extract browser modules for protocol, crypto framing, storage, WebRTC, relay HTTP, sender state, receiver state, and UI.
- [ ] Split CLI orchestration from transfer engines and persistence concerns.
- [ ] Split relay routing, session state, control plane, and streaming plane.
- [ ] Delete dead code only after production-call and coverage evidence confirms it is unused.

**Exit gate:** each core behavior has one authoritative implementation and tests exercise that implementation.

### Phase 7 — Build a Test Gate That Matches Reality (P1/P2)

- [x] Keep the current direct WebRTC, relay-enabled WebRTC, LAN HTTP, relay HTTP, and fallback Chromium tests: the local 10-case matrix and protected cross-browser matrix remain green.
- [x] Add Web Sender `enc=all` HTTP relay fallback with exact hash verification: the existing client QR E2E forces WebRTC failure and compares the final download SHA-256.
- [x] Add encrypted reverse relay upload or explicit-disabled-path tests: jsdom regression proves relay-mode HTTP fallback does not construct or send an XMLHttpRequest and reports the supported alternatives.
- [x] Add resume tests at offsets before, at, and after AES-GCM frame boundaries: `TestEncryptedRelayResumeUsesPlaintextOffsetWithoutTruncatingFrames` now exercises 65,535, 65,536, and 65,537 byte plaintext offsets through the real encrypted relay range path; all three return the exact requested suffix and the encrypted response omits a plaintext `Content-Length` (commit `5c5f10e`).
- [ ] Add cancellation tests for OPFS, Service Worker, IndexedDB, file picker, HTTP, relay, and WebRTC.
- [x] Add Chromium OPFS cleanup coverage for an aborted HTTP transfer: the real Playwright fixture now waits for `beam_resume` removal and deletion of all `beam_temp*` OPFS entries before retrying, then verifies the exact source hash (commit `0f4e98f`). The broader cancellation matrix remains open.
- [x] Verify IndexedDB fallback cleanup: the no-picker live-stream regression confirms the store is cleared during setup and after `showError()` handles failure (commit `fd98a8e`).
- [x] Verify Service Worker cancellation cleanup: existing `sw.test.js` coverage exercises ABORT, `ReadableStream.cancel()`, port errors, EOF cleanup, and TTL expiry against the production worker path.
- [x] Verify file-picker cancellation at a browser boundary: two Chromium Playwright cases reject `showSaveFilePicker()` with `AbortError` against the real sender/storage stack and prove fallback to OPFS and (with OPFS removed) to the Service Worker pipe, with no error state, cleared resume metadata, and the exact source hash. 30× repeat passes 60/60.
- [ ] Remove the completed `beam_temp_*` OPFS file after a successful OPFS download without revoking the Blob before the browser download finishes (found during picker coverage; currently left behind).
- [ ] Add standalone `relay` binary startup/shutdown/integration tests.
- [ ] Add `beam receive` encrypted relay integration tests.
- [ ] Run the transfer matrix in Chromium, Firefox, and WebKit; document genuine platform exclusions.
- [ ] Add large-file tests that prove bounded memory rather than allocating the full payload.
- [ ] Add protocol fuzzing for ranges, frame lengths, SDP answers, filenames, tokens, and state transitions.

**Exit gate:** all supported matrix cells are tested at the appropriate layer, including failure and recovery behavior.

### Phase 8 — Make CI and Releases Boring (P1/P2)

- [ ] Require `gofmt`, `go vet ./...`, `go test -race -count=1 ./...`, `npm test`, and `npx tsc --noEmit`.
- [ ] Require Chromium E2E for every PR touching transfer code.
- [ ] Run Firefox/WebKit on scheduled and release workflows until stable enough for every PR.
- [ ] Validate `Dockerfile`, `render.yaml`, `vercel.json`, and public health endpoints automatically.
- [ ] Prevent stale prebuilt binaries from being reused by E2E.
- [ ] Fail on skipped required tests, swallowed exit codes, dirty generated artifacts, and undocumented protocol changes.
- [ ] Add a release checklist with version, changelog, protocol compatibility, security claims, and rollback instructions.

**Exit gate:** a green protected branch means the supported product matrix is genuinely releasable.

### Phase 9 — Performance and UX Recovery (P2, only after correctness)

- [ ] Measure QR-ready time, connection time, first-byte time, throughput, memory, and fallback delay for each supported path.
- [ ] Remove unnecessary preflights and duplicate authentication headers without weakening security.
- [ ] Tune ICE publishing and fallback deadlines using measured results, not fixed delays or intuition.
- [ ] Verify backpressure keeps memory bounded on slow networks and multi-gigabyte files.
- [ ] Make UI states explain the actual path: connecting, direct, relay, resuming, retrying, cancelled, or failed.
- [ ] Ensure QR display never waits on optional relay or ICE work longer than the documented budget.

**Exit gate:** performance targets are documented, reproducible, and regression-tested without weakening integrity.

### Phase 10 — Documentation and Claim Audit (P2)

- [ ] Make README security and encryption claims match verified behavior exactly.
- [ ] Document supported browsers, transports, resume limitations, storage behavior, and deployment requirements.
- [ ] Document operator limits and abuse protections for public relays.
- [ ] Document troubleshooting using observable symptoms and exact checks.
- [ ] Remove stale screenshots, duplicated setup paths, and claims not backed by tests.

**Exit gate:** a new contributor or user can predict BeamShare behavior without reading implementation code.

## 6. Suggested Multi-Day Execution Order

This is an order, not a promise that each group fits exactly into one day.

- [ ] **Day 1:** Phase 0 repository repair; commit/push known-good work; establish freeze and capability matrix.
- [ ] **Day 2:** Protocol document and conformance tests; resolve encryption, offsets, resume, and legacy-link rules.
- [ ] **Day 3:** Relay sender authentication, session/resource bounds, and reverse relay encryption decision.
- [ ] **Day 4:** Data-integrity and lifecycle fixes; cancellation, reverse WebRTC sequencing, live-stream correctness, stress tests.
- [ ] **Day 5:** Deduplication of production paths and browser/CLI module boundaries without behavior changes.
- [ ] **Day 6:** Complete browser/failure-path E2E matrix and strengthen CI/release gates.
- [ ] **Day 7:** Performance measurement, UX clarity, documentation audit, and recovery exit review.

## 7. Recovery Exit Gate

Do not end the freeze until all are true:

- [ ] Repository is clean, writable, committed, pushed, and protected.
- [ ] All P0 and P1 items above are complete or an unsupported feature is disabled.
- [ ] Protocol and capability matrix match production behavior.
- [ ] Relay control plane is authenticated and resource-bounded.
- [ ] Supported transfers pass exact hash verification, including resume and fallback.
- [ ] Full Go race suite, JS tests, TypeScript, and required Playwright projects pass from a clean checkout.
- [ ] No production path depends on an untested duplicate implementation.
- [ ] README and security claims match verified behavior.
- [ ] `PROJECT_HANDOFF.md` contains no unknown ownership, uncommitted, or unpushed recovery work.

## 8. Ambitious Alternatives — Parked Until Recovery Completes

These may improve the project substantially, but implementing them during recovery would increase risk and delay stabilization.

- [ ] **Protocol v2 manifest:** Replace scattered query flags with one signed/versioned transfer manifest and explicit capability negotiation.
- [ ] **Frontend TypeScript rewrite:** Split the monolithic browser app into typed protocol, transport, crypto, storage, and UI state-machine modules.
- [ ] **Formal state machines:** Generate or validate relay and browser state transitions from one state-machine definition.
- [ ] **Content-addressed integrity:** Add streaming BLAKE3/SHA-256 manifests, per-chunk verification, and safe deduplication.
- [ ] **WebTransport/QUIC path:** Evaluate only after WebRTC/HTTP behavior is stable and measured.
- [ ] **Separate control and data services:** Isolate signaling/session coordination from relay byte transport for independent scaling and security.
- [ ] **Production relay fleet:** Regional relays, authenticated quotas, observability, health-based selection, and abuse management.
- [ ] **Rust/WASM shared framing core:** One crypto/frame parser shared by browser and native code; high potential but substantial build and maintenance cost.

When choosing one later, first create an architecture decision record explaining what existing complexity it removes. Do not add an ambitious alternative if it merely creates another parallel path.

## 9. Change Log

- [x] **2026-12-09:** Created the recovery plan from the post-PR regression audit, Jules backlog, browser/relay findings, and current Git blocker. No product behavior changed in this documentation step.
- [x] **2026-12-09:** User repaired `.git` ownership. Verified ownership, a clean unstaged tree, staged diff integrity, and that `origin/main` had not advanced beyond `39a75037` before committing.
- [x] **2026-12-09:** Committed the verified continuation and recovery documentation as `e2496f63`, then pushed both local recovery commits through `e2496f63` to `origin/main`.
- [x] **2026-12-09:** Protected `main`, moved work to `codex/recovery-phase1-capability-matrix`, documented worktree/PR discipline and feature freeze, and created the truthful capability matrix. GitHub E2E evidence revealed a current Firefox direct-WebRTC failure (26/28 tests pass).
- [x] **2026-12-09:** Committed the Phase 0/1 controls as `ab339518`, pushed the isolated branch, and opened PR #275. Verified that all five protected checks are attached; the PR remains blocked while checks run and the Firefox defect is addressed.
- [x] **2026-12-09:** Diagnosed Firefox direct-WebRTC failure from CI traces: optical-handshake SDP minification deleted mandatory `a=sctp-port`, so Firefox rejected the remote description before ICE. Preserved the attribute, added a regression test, and verified focused Firefox WebRTC 2/2 plus the complete local Firefox suite 7/7. Protected CI is pending.
- [x] **2026-12-09:** Committed the Firefox interoperability repair as `50454e23`, pushed `codex/recovery-phase1-firefox-webrtc`, and opened stacked PR #276 against the capability-matrix branch.
- [x] **2026-12-09:** Folded PR #276 into PR #275; Linux, macOS, Windows, Docker, and the cross-browser matrix passed; squash-merged the recovery controls and Firefox repair to protected `main` as `5ca38c22`. Cross-browser run `48293315088` reported one WebKit Mode 1b retry.
- [x] **2026-12-09:** On `codex/recovery-phase1-webkit-webrtc-flake`, moved receiver `ondatachannel` registration ahead of remote-description/answer/candidate work so an early channel event cannot be lost. Added a deterministic early-event unit test; JavaScript tests pass 76/76, TypeScript is clean, the full Go race suite passes, Firefox passes 7/7, and WebKit Mode 1b passes 10/10 locally with retries disabled. The old code also passed 10/10 locally, so CI remains the final flake confirmation.
- [x] **2026-12-09:** Committed the early data-channel capture fix as `4c4057c8`, pushed `codex/recovery-phase1-webkit-webrtc-flake`, and opened main-bound PR #277 for the full protected matrix.
- [x] **2026-12-10:** PR #277 protected evidence is clean at checkpoint `5776a083`: Linux, macOS, Windows, Docker, and Vercel pass; Playwright run `48295800582` passes all 28 cases without retry. Added the final agent-switch checkpoint; its documentation-only push requires one last check rerun before squash merge.
- [x] **2026-12-11:** On `codex/relay-sender-auth`, added per-registration random sender tokens, constant-time auth for relay state/poll/data/pull, CORS exposure for the sender header, and Go/browser token propagation. Tests cover 401 for missing/wrong tokens, successful authenticated state, receiver access without sender credentials, and token absence from QR/share URLs. Session/resource bounds remain the next Phase 3 item.
- [x] **2026-12-11:** On `codex/relay-session-bounds`, added configurable `MaxSessions` (default 1000), expired-first cleanup, oldest-idle eviction, and busy-session protection for active polls/pipes/pending downloads. New registrations return 503 when all slots are busy; focused normal and race tests pass. Per-session connection/pipe/buffer quotas remain open.
- [x] **2026-12-11:** On `codex/relay-resource-limits`, added configurable `MaxPollersPerSession` (default 32). Excess polls return 429 with `Retry-After: 1`, cancellation releases the slot, and the full relay/race tests pass. Data/pull handler and byte quotas remain open.
- [x] **2026-12-11:** Audited relay data/pull resource ownership and documented the existing bounds: one pending download, one pipe pair per direction, streaming request bodies, and bounded state/frame inputs. No speculative concurrent-stream quota was added because the existing replacement semantics protect transfer correctness; reverse-upload hardening is the next focused item.
- [x] **2026-12-11:** On `codex/reverse-upload-hardening`, serialized browser reverse-upload metadata/chunks/EOF, sanitized filenames, rejected declared-size mismatches, and capped the no-picker fallback at 64 MiB. Added jsdom regressions; `npm test` passes 81/81. Full protected gates are required before merge.
- [x] **2026-12-11:** Reconciled the already-merged relay method guards: focused normal and race tests pass, and `RECOVERY_PLAN.md` now records register/state/data as POST-only and poll/pull as GET-only. No relay code changed in this documentation repair; per-session data/pull bounds are next.
- [x] **2026-12-11:** On `codex/recovery-phase3-data-pull-bounds`, added default-one per-session active handler slots for relay data and pull. Excess callers receive `429 Retry-After: 1`; the existing single-slot pipes and streaming bodies remain unchanged. Focused normal/race tests and 20x race stress pass; registration/failed-lookup rate limits are next.
- [x] **2026-12-11:** On `codex/recovery-phase3-registration-rate-limit`, added a separate per-IP registration-attempt limiter matching the 30-per-minute failed-lookup policy. Excess registrations receive `429 Retry-After: 60`; the bounded registration map is swept with failed-lookup records. Focused normal/race tests and 20x race stress pass; reverse relay encryption truth is next.
- [x] **2026-12-11:** Audited browser-to-CLI relay reverse upload and confirmed the browser multipart body is plaintext to the relay while the CLI saves the raw pull stream. Disabled only that unsafe HTTP fallback with a visible error and documented direct WebRTC/LAN as the supported alternatives. Added a jsdom regression proving no XMLHttpRequest is attempted; no new transport or speculative fallback was added.
- [x] **2026-12-11:** Rejected concurrent relay reverse-upload requests with `409 Conflict` while an active upload pipe exists, preserving the original filename/pipe pairing. Updated stale replacement tests to assert pipe preservation; focused relay race and full repository race gates pass.
- [x] **2026-12-11:** Added the relay abuse/authentication/exhaustion/session-isolation gate: table-driven missing/cross-session token checks cover state, poll, data, and pull; an HTTP registration test proves a busy `MaxSessions` slot returns 503 without evicting the active session. Focused tests pass normally and under `-race`; the next ordered item is explicit cancellation/partial-file policy.
- [x] **2026-12-11:** Defined and implemented deterministic browser cancellation cleanup: `showError` clears stale `beam_resume`, aborts an active direct-to-disk writer when supported, sends `ABORT` to the active Service Worker pipe, and preserves the existing OPFS/IndexedDB cleanup. A jsdom regression proves stale resume metadata is removed and the user sees an explicit cancellation error; exact-hash resume/cancellation E2E remains open.
- [x] **2026-12-11:** Added exact-hash Chromium coverage for resumed and aborted/retried LAN HTTP transfers. The resumed test writes a real OPFS prefix and matching `beam_resume` record before reload; the retry test aborts the first download, asserts a visible failure, retries, and compares SHA-256. Both pass locally; WebKit/mobile Safari are explicitly excluded from these fixtures because their OPFS/abort behavior differs. The next ordered Phase 4 item is live-stream backpressure/drop auditing.
- [x] **2026-12-11:** The protected cross-browser rerun passed 36 applicable cases and exposed only the expected WebKit/mobile Safari incompatibility with the new Chromium-specific fixtures; the two tests now skip non-Chromium browsers with a documented reason.
- [x] **2026-12-11:** Fixed live-stream loss and offset ambiguity in `internal/server/server.go`: subscriber delivery now applies cancellation-aware backpressure, and `RingBuffer` tracks absolute byte positions so stale relay resume offsets fail explicitly after wraparound. Added normal/race regressions for 1,100 queued chunks, stale offsets, SSE, relay live streaming, and repeated live-stream stress; all pass.
- [x] **2026-12-11:** Documented the existing relay lifecycle in `docs/RELAY_SESSION_LIFECYCLE.md`. The document distinguishes observable session states from transient/semantic states, maps allowed transitions and cancellation ownership, and records the still-open absolute-TTL and sweeper-restart limitations. No relay behavior changed in this documentation-only step.
- [x] **2026-12-11:** Replaced the relay's loosely coupled upload filename channel and pipe fields with one internal request object carrying filename plus matching reader/writer endpoints. Poll and pull now validate/use the same identity, and teardown drains stale notifications before a later upload can be announced. Added a focused normal/race regression for cancellation, stale queue cleanup, and next-upload identity.
- [x] **2026-12-11:** Added authenticated active-transfer lease refresh for `/relay/data` and `/relay/pull`. A handler-owned heartbeat renews the registered session TTL while the transfer is active, activity writes refresh it immediately, and stopping/closing the handler ends the lease. Sweeper expiry rechecks under the same lock order so it cannot close a session renewed between scan and teardown. A 20x race regression proves a short-TTL authenticated transfer remains alive; legacy tokenless in-process expiry tests remain unchanged.
- [x] **2026-12-12:** Made relay sweeper lifecycle restart-safe and idempotent. Each sweeper generation captures its own stop channel, start/stop are serialized, `Stop()` waits for old workers and clears the closed channel, and a focused test proves double-stop followed by restart still expires sessions. Normal and 20x race focused runs pass.
- [x] **2026-12-12:** Fixed an owner-count leak in `/relay/poll`: the immediate download response path now registers poller-slot cleanup before its fast return. Added a regression alongside the existing max-poller test; both pass normally and 20x under `-race`, and the full local gates pass.
- [x] **2026-12-12:** Made browser sender polling cancellation-safe. Stop aborts the in-flight poll, old session/token generations cannot handle late answers or download/upload actions, retry delays are cancellable, and delayed ICE candidate publication is generation-bound. The focused stale-poll regression and full local gates pass; repeated race/stress coverage is next.
- [x] **2026-12-12:** Added repeated relay cancellation stress coverage. Twenty-five iterations cancel a blocked data writer and verify the handler slot and both pipe owners are released; the focused lifecycle trio passes 20× under `-race`, and the full local gates pass. The remaining open audit is request-body/pipe edge ownership.
- [x] **2026-12-12:** Completed the relay owner/cancellation audit and hardened `cmd/relay`: bounded `http.Server` header/idle timeouts, supervised serving, and bounded graceful `SIGINT`/`SIGTERM` shutdown calling relay cleanup. Added standalone timeout configuration coverage; full gates are required before PR.
- [x] **2026-12-12:** Deduplicated the browser WebRTC upload branch: `handleUploadFile()` now delegates to the tested `uploadFileP2P()` implementation and surfaces failures visibly. The CLI `streamFileP2P` duplicate remains a separate Phase 6 item.
- [x] **2026-12-12:** Consolidated CLI WebRTC streaming on `streamFile()`. Removed the unused `streamFileP2P` implementation and semaphore, migrated its memory/backpressure/cancellation/EOF tests, and confirmed the focused streamer suite passes.
- [x] **2026-12-12:** Consolidated browser AES-GCM frame parsing. HTTP and WebRTC receivers now share `AESGCMFrameParser`; added fragmented-frame, malformed-length, and incomplete-EOF coverage, with the JavaScript suite passing 85/85.
- [x] **2026-12-12:** Consolidated browser QR generation. Removed the duplicate legacy encoders and third-party QRious branch so production renderers and test helpers share the local `qrcodegen` encoder; full local gates and Chromium transfer matrix pass.
- [x] **2026-12-12:** Removed the proven-dead browser `showQRError()` helper after confirming no production or test call sites. The broader dead-code audit remains open and will continue only with call-site evidence.
- [x] **2026-12-12:** Added browser-boundary save-picker cancellation coverage in `e2e/tests/transfer-matrix.spec.ts`. Only the native picker is stubbed (rejecting with `AbortError`) and the page-level `navigator.webdriver` getter is overridden so production reaches the picker branch; OPFS and Service Worker fallbacks both complete with the exact hash. Focused 60/60 over 30 repeats, a fatal-rejection mutation fails both cases, and the full local gate passes (Go vet/race, builds, JS 86/86, tsc, Chromium 12/12). Logged a new item: the completed OPFS temp file is not removed after success.
