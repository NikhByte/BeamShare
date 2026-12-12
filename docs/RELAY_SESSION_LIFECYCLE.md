# Relay session lifecycle

This document describes the relay's current, observable session lifecycle. It
is deliberately a description of the existing implementation, not a new
state-machine implementation. `internal/relay.Session` does not expose a
single state enum; the lifecycle is represented by its offer/answer fields,
pending request, pipe ownership, context, `closed` flag, and server maps.

## States

| State | Observable condition | What is allowed | Exit condition |
| --- | --- | --- | --- |
| `registered` | `createSession` has inserted a session into `Server.sessions`; no offer, answer, or active pipe is required. | Sender may publish state or poll; receiver may read public metadata/signaling endpoints. | A poll begins (`waiting`), sender state is published (`signaling`), a transfer is requested (`transferring`), or the session is closed/expired. |
| `waiting` | A sender long-poll is active and waiting on answer, upload, download, session cancellation, or request cancellation. `activePollers` accounts for the handler. | Authenticated sender may keep polling within `MaxPollersPerSession`; receiver may enqueue one pending download. | A poll receives an answer/request, its HTTP context ends, or the session context is cancelled. |
| `signaling` | An offer and/or answer/candidate exchange is in progress. The offer is stored on the session and the answer is delivered through `AnswerReady`. | Sender-only state/poll routes require the session token; receiver signaling routes remain separate and token-free. | Data or upload pipes become active (`transferring`), the request/session is cancelled, or the session expires. |
| `transferring` | A `DataPipeR/W` pair, an `UploadPipeR/W` pair, or a corresponding data/pull handler is active. Pipes are single-owner and replacement/cancellation closes the matched pair. | One active data handler and one active pull handler are allowed by default; request bodies stream through pipes and are not accumulated by the relay. | The stream reaches EOF, the receiver/sender disconnects, a replacement is accepted where supported, or cancellation/expiry closes the pipes. |
| `cancelling` | A request context, session context, or explicit close has begun teardown. This is a transient implementation state rather than a stored enum. | No new work should rely on the session; the cancellation path closes matching pipes and unblocks long polls. | `Session.Close` finalizes the session as `closed`; an expiry sweep also removes it from the live session map. |
| `complete` | A successful transfer has reached EOF and its pipe/handler cleanup has run. There is no persisted completion flag today. | The session may remain reusable until TTL or another transfer replaces the single-slot request/pipe state. | It returns to `waiting`/`registered` for reuse, or is closed/expired. Consumers must use the transfer response/EOF, not infer completion from a session field. |
| `expired` | The sweeper observes `expiresAt` in the past, calls `Session.Close`, removes the session from `Server.sessions`, and keeps a short-lived tombstone in `expiredSessions`. | New control work is rejected; a stale poll receives HTTP 410 while the tombstone is retained. | The tombstone is removed after its one-minute retention window. |
| `closed` | `Session.Close` has set `closed`, cancelled the session context, closed control channels, and closed active pipes. | No new session work is valid. | Terminal for that `Session` object. A new registration creates a new session ID. |

## Allowed transitions

The normal paths are:

```text
registered -> waiting -> signaling -> transferring -> complete -> waiting
registered -> signaling -> transferring -> complete -> registered
registered -> transferring -> complete
```

Cancellation and expiry can interrupt any live state:

```text
any live state -> cancelling -> closed
any live state -> expired -> closed
```

An idle session can be evicted when the configured session cap is full. That
path uses the same close/cleanup behavior as cancellation and is not a
different wire-protocol state.

## Ownership and cancellation rules

- `Session.mu` owns mutable offer, metadata, pending-download, pipe, and close
  state. The server mutex owns the live-session and expired-tombstone maps.
- `AnswerReady` and `downloadNotify` are control notifications. `UploadReq`
  carries one atomic upload request object containing the filename and both
  pipe endpoints; the session mutex and matched cleanup methods keep that
  identity paired through poll, pull, replacement, and cancellation.
- A long poll owns its poller slot and releases it when the handler returns.
  Data and pull handlers likewise own one handler slot each and release it on
  return.
- The request context and the session context are both cancellation sources.
  Every streaming handler watches both and closes only the pipe pair it owns.
- `Stop` stops the sweepers and waits for their goroutines. It is idempotent;
  a later start gets a fresh stop channel and ticker generation. It does not
  invent a new transfer state or delete live sessions; session expiry/close
  remains the session-level cleanup path.

## Known implementation limits

- `complete` is a semantic endpoint, not a stored state. A future explicit
  state field must preserve the current reusable-session behavior unless the
  protocol is intentionally changed.
- Registered sessions with a sender token renew their TTL while an
  authenticated `/relay/data` or `/relay/pull` handler is active. Legacy
  in-process sessions without a sender token intentionally keep absolute TTL
  behavior and do not receive a lease extension.
- Sweeper restart safety and the full owner audit are still open checklist
  items. The restart-safety item is now implemented; the full owner audit
  remains open. This document records current behavior so those fixes can be
  checked against a stable contract instead of guessed transitions.

## Evidence

The lifecycle and teardown behavior is covered by the relay tests, including
method/authentication isolation, session-cap eviction/rejection, poll/data/pull
bounds, pipe replacement, request cancellation, and expiry unblocking. Useful
focused tests include:

- `TestServer_RelayRoutesRejectUnexpectedMethods`
- `TestServer_RelayControlAuthCoversAllRoutesAndIsolatesSessions`
- `TestServer_MaxSessionsEvictsOldestIdleSession`
- `TestServer_MaxSessionsRejectsWhenAllSessionsAreBusy`
- `TestServer_SweepExpiredSessionsUnblocksUploadAndPullHandlers`
- `TestServer_UploadClientDisconnect_ClosesUploadPipe`
- `TestServer_PullReceiverDisconnect_ClosesUploadPipe`

Run the focused relay suite with:

```bash
go test ./internal/relay -run 'TestServer_(Relay|MaxSessions|SweepExpiredSessions|UploadClientDisconnect|PullReceiverDisconnect)' -count=1
go test -race ./internal/relay -run 'TestServer_(Relay|MaxSessions|SweepExpiredSessions|UploadClientDisconnect|PullReceiverDisconnect)' -count=1
```
