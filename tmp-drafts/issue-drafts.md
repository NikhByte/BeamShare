Format: "=== EDIT #N" edits an existing issue in place; "=== NEW" creates one. Line numbers refer to main at d64f51a.
Labels: v0.1 = needed to ship the first release, post-launch = do after v0.1.


=== EDIT #326 | bug,area:web,v0.1 | Remove the leftover beam_temp_* OPFS file after a successful download
**Scope: v0.1 launch blocker.** Keep the fix small.

## What is wrong
After a successful receive that used OPFS storage (shown as "LAN HTTP (OPFS)"), the `beam_temp_*` file stays in the browser's origin-private storage. It was still present 3 s after completion. It uses disk space the user cannot see and never gets cleaned up.

## Where
`internal/assets/web/app.js`: `showDone()` only removes the temp file named in the saved resume metadata (`beam_resume`), so a transfer that finished without resume metadata leaves its file behind. Related cleanup helper near line 1357 (`navigator.storage.getDirectory().then(root => root.removeEntry(fileName)...)`).

## How to reproduce
1. Run `beam send some-large-file` and open the link in Chromium.
2. Let the download finish.
3. In DevTools console: `const r = await navigator.storage.getDirectory(); for await (const [n] of r.entries()) console.log(n)` and see `beam_temp_...` still listed.

## Suggested fix
Delete the temp entry after the browser download has actually finished. Do not revoke the Blob/URL before that, or the browser download fails. Options: remove it on the download `click` + a timeout, or on `pagehide`, and also sweep stale `beam_temp_*` entries at page start.

## Done when
A Chromium E2E check shows no `beam_temp*` entry remains after a successful OPFS download, and the downloaded file still matches the source SHA-256. The existing aborted-download test already asserts the cleanup case; add the success case beside it in `e2e/tests/transfer-matrix.spec.ts`.

=== EDIT #327 | documentation,post-launch | Write PROTOCOL.md for the supported CLI-to-browser path (post-launch)
**Scope: post-launch.** Not needed to ship v0.1; do after the release.

## What is wrong
There is no written protocol. The behaviour lives in URL flags (`enc=relay`, `mode=webrtc`, `local=`, `backend=`, `#k=`) spread across `cmd/beam/main.go` (QR/URL building around lines 1036-1110), `internal/relay/*` and `app.js`. Every fix has to re-derive it, and the capability matrix has already drifted from reality.

## Where
New file `docs/PROTOCOL.md` (1 to 2 pages). Sources: `cmd/beam/main.go` (`runSend`), `internal/signaling/signaling.go`, `internal/relay/crypto.go` (framing, `MaxFrameSize`), `internal/server/server.go` (`/api/meta`, `/api/download`, `/api/signal/*`), `internal/assets/web/app.js`.

## What it must say
- Roles: sender CLI, browser receiver, optional relay.
- How a session is created and what each URL parameter means.
- Fallback order: direct WebRTC, LAN HTTP, relay HTTP.
- Byte domains: plaintext offsets vs ciphertext frames vs HTTP Range; which one resume uses.
- AES-GCM frame format and maximum frame size (check: README says 128 KB, `docs`/handoff said 1 MB; read `crypto.go` and state the real value).
- Exactly which transports are plaintext today (CLI WebRTC and LAN HTTP) and which are encrypted (relay).
- Termination and error behaviour.

Out of scope: browser sender, reverse upload, live stdin.

## Done when
Someone can implement a receiver from the doc alone, and `docs/CAPABILITY_MATRIX.md` links to it.

=== EDIT #328 | enhancement,area:ci,v0.1 | Use one Go version in CI and run the race detector in the required job
**Scope: v0.1 launch blocker.** Keep the fix small.

## What is wrong
Go versions disagree and the required job does not run the race detector.
- `go.mod`: `go 1.22.5`
- `Dockerfile`: `golang:1.22-alpine`
- `.github/workflows/ci.yml`: Go 1.23, runs `go test -v ./...` (no `-race`)
- `.github/workflows/e2e.yml`: Go 1.24
- `README.md` says "Go 1.21+", which `go.mod` does not allow.

## Where
`go.mod`, `Dockerfile`, `.github/workflows/ci.yml` (Setup Go step and the "Run Go Unit Tests" step), `.github/workflows/e2e.yml`, README prerequisites.

## Suggested fix
1. Pick one version (for example 1.24) and set it in `go.mod`, both workflows, the Dockerfile and the README.
2. In the required job run `go vet ./...` and `go test -race -count=1 ./...` (Linux and macOS; Windows can stay without `-race`).
3. Add `npx tsc --noEmit`.
4. The current step wraps `go test` in `if ! ... > test.log`; make sure a failing command fails the job and prints the log.

## Done when
CI shows one Go version everywhere and a deliberately racy test fails the required check.

=== EDIT #329 | bug,area:relay,v0.1 | Handle a sleeping relay (cold start) instead of timing out silently
**Scope: v0.1 launch blocker.** Keep the fix small.

## What is wrong
The default relay is `https://beamshare.onrender.com`, which runs on Render's free plan (`render.yaml`: `plan: free`). Free services sleep when idle and take roughly a minute to wake. The CLI waits only 10 s to register, then silently drops the relay. The user gets LAN-only links without knowing why, and the first share of the day is the most likely to hit this.

## Where
- `cmd/beam/main.go` `runSend` around line 688: `regCtx, regCancel := context.WithTimeout(mainCtx, 10*time.Second)`; on error it prints `warn: Relay connection failed` and sets `relClient = nil`, with no retry.
- `render.yaml`, `Dockerfile`: deployment config is not validated anywhere in CI.

## How to reproduce
Let the Render service sleep (or point `BEAM_RELAY_URL` at a server that answers after 30 s), run `beam send file` on a NAT'd network, and see the relay dropped after 10 s.

## Suggested fix
1. At startup send a cheap request to the relay health endpoint in the background while the rest of setup continues.
2. If it is slow, print "Waking the relay (can take up to a minute)..." and retry with backoff for up to about 60 s instead of giving up at 10 s.
3. Print which path the user ended up with ("relay ready", "LAN only: relay unreachable").
Post-launch ideas (not part of this issue): move the relay off the free tier, a scheduled health-check workflow, CI validation of `render.yaml`/`vercel.json`.

## Done when
With a slow-starting relay, `beam send` waits and succeeds, or explains clearly why it fell back.

=== EDIT #330 | bug,area:web,area:relay,post-launch | Verify the https relay page can reach the LAN HTTP server (mixed content / Local Network Access) (post-launch)
**Scope: post-launch.** Not needed to ship v0.1; do after the release.

## What is wrong
When the receiver opens the relay link (an https page), the page first probes the sender's LAN server at `http://192.168.x.x:PORT` (the `local=` parameter). An https page fetching an http private address is mixed content, and recent Chrome also puts it behind Local Network Access permission. The code does not use `targetAddressSpace`. The probe likely fails silently after 1.5 s and the transfer always goes through the relay, so the "Verified" LAN rows in the capability matrix do not apply to relay-link users. This has not been tested in a real browser from a public origin.

## Where
- `internal/assets/web/app.js` around line 2396-2420: `authFetch(apiPath('/api/meta', localURL), { signal })` with a 1500 ms abort.
- `internal/server/server.go` CORS / `Access-Control-Allow-Private-Network` handling in `AuthMiddleware` (line 389 onward). Note it never sets `Access-Control-Allow-Private-Network` itself.
- `cmd/beam/main.go` lines 1043 and 1068 build the `local=` parameter.

## How to reproduce
1. Run `beam send file` on a NAT'd network so a relay link is printed.
2. Open that https link in current Chrome on a phone on the same Wi-Fi.
3. Open DevTools (remote debugging) and look for a blocked/mixed-content or LNA error on `/api/meta`; note which path the status label reports (LAN or relay).

## Suggested fix
Decide the supported behaviour from what you see. Options: (a) accept that relay-link users always use relay/WebRTC and stop probing the LAN, saving the 1.5 s; (b) print both the https relay link and the plain `http://<ip>:<port>` link and say which one is faster; (c) add `targetAddressSpace: 'local'` to the probe and handle the permission prompt. Record the finding in `docs/CAPABILITY_MATRIX.md`.

## Done when
The behaviour in current Chrome, Firefox and Safari is written down, and the matrix row matches it.

=== EDIT #331 | enhancement,area:web,area:cli,post-launch | Prove bounded memory for large CLI-to-browser transfers (post-launch)
**Scope: post-launch.** Not needed to ship v0.1; do after the release.

## What is wrong
Tests use small payloads, so nothing shows that memory stays flat for multi-GB files. This matters because on some receivers the data is buffered (see the issue about plain-HTTP receivers having no disk streaming).

## Where
`e2e/tests/transfer-matrix.spec.ts`, `e2e/harness/cli-runner.ts`.

## Suggested fix
Add a test that sends a sparse or generated multi-GB file and samples CLI RSS (`ps -o rss=`) and browser JS heap during the transfer, for the OPFS and Service Worker storage targets. Fail if memory grows with file size. README currently measures only a 1 MB file.

## Done when
A documented run shows peak CLI and browser memory stay within a fixed bound for a multi-GB file.

=== EDIT #332 | enhancement,area:cli,area:web,v0.1 | Show which transport a transfer used
**Scope: v0.1 launch blocker.** Keep the fix small.

## What is wrong
Neither the CLI nor the receiver page says plainly which path a transfer used (direct WebRTC, LAN HTTP or relay), and there are no timings per path, so slow or fallback behaviour cannot be diagnosed.

## Where
CLI: `runSend` and the transfer loops in `cmd/beam/main.go` (the "P2P Transfer Complete" message near line 590 is printed only for WebRTC). Browser: the status label code in `app.js` (`setMode`, `setLoadingSub`).

## Suggested fix
- CLI: on completion print the path, bytes, time and average speed for every path (including HTTP and relay).
- Receiver: show "Direct", "LAN" or "Via relay" in the status line.
Keep it to these two changes; detailed per-path measurements can wait until after v0.1.

## Done when
Every completed transfer says which path it used, on both sides.

=== EDIT #333 | enhancement,area:ci,post-launch | Run the receiver transfer tests in Firefox and WebKit (post-launch)
**Scope: post-launch.** Not needed to ship v0.1; do after the release.

## What is wrong
Firefox and WebKit run only the network matrix; the storage, cancellation and resume paths of the browser receiver run in Chromium only, and some are skipped on the other engines.

## Where
`e2e/tests/transfer-matrix.spec.ts`, `playwright.config.ts`, `.github/workflows/e2e.yml`.

## Suggested fix
Run the receiver paths in all three engines on a schedule (not every PR if too slow), and document each genuine platform exclusion next to the test that is skipped. Experimental paths (Web Sender, reverse upload, live stream) are out of scope.

## Done when
CI shows the receiver tests green in three engines, and every skip has a written reason.

=== EDIT #334 | documentation,v0.1 | Make the README claims match verified behaviour
**Scope: v0.1 launch blocker.** Keep the fix small.

## What is wrong
The README and CLI banner overstate what is verified.
- The banner and README say "Unstoppable P2P file transfer — even on restricted Wi-Fi". No test or record covers two real devices on two real networks (the capability matrix says "Real external WAN/TURN: Untested").
- The "Security Layers" section is mostly accurate but CLI direct WebRTC and LAN HTTP are plaintext; make that prominent, not a footnote.
- The measured performance section is loopback only.
- Prerequisite "Go 1.21+" conflicts with `go.mod` (1.22.5).
- `--relay`, `--receiver`, `--key`, `--buffer-size` and the `BEAM_*` environment variables are not documented (see the separate issue on relay disclosure).

## Where
`README.md`, `cmd/beam/main.go` `printHelp()` (banner text at line ~1180), `internal/assets/web/index.html` hero copy, `docs/CAPABILITY_MATRIX.md`.

## Suggested fix
Rewrite after the real two-device smoke test so every claim cites a result. Until then soften the tagline and state clearly what is verified (loopback only).

=== EDIT #335 | enhancement,area:ci,v0.1 | Add a release checklist and ship v0.1.0 binaries
**Scope: v0.1 launch blocker.** Keep the fix small.

## What is wrong
There are no tags, releases, prebuilt binaries or install script. Today the only way to use BeamShare is to clone and `go build`, so there is no real-network feedback.

## Suggested fix
- GoReleaser config for linux/macOS/windows (amd64 and arm64) and an install one-liner.
- A short release checklist: version, changelog, protocol compatibility, security claims, rollback.
- Tag `v0.1.0` only after the release gate passes: someone on a different network receives a file with a matching SHA-256 using only the README.
- `beam version` currently prints `version` from `main.go`; set it with `-ldflags` at release.

=== NEW | bug,area:cli,v0.1 | beam treats almost every home or office network as "behind NAT" and forces the relay
**Scope: v0.1 launch blocker.** Keep the fix small.

## What is wrong
`CheckNAT` returns true whenever the STUN-mapped public IP differs from the local IP, and also on any error or timeout. That is true on practically every home, campus or office network, so `beam` switches to the hosted relay almost every time, even when direct WebRTC or the LAN link would work. Being behind NAT is not a reason to force the relay.

## Where
- `cmd/beam/main.go` lines 626-650: `if isBehindNAT { relayURL = "https://beamshare.onrender.com" }`.
- `internal/signaling/signaling.go` lines 390-432 (`CheckNAT`): compares IPs, returns true on dial error, STUN error and a 500 ms timeout.

## How to reproduce
Run `beam send file` on any home Wi-Fi. It prints "NAT detected: automatic relay enabled" even though the receiver is on the same Wi-Fi.

## Suggested fix
Do not auto-enable the relay from the NAT check. Start with the LAN link and direct WebRTC, keep the relay as a fallback that is registered in the background, and print which one is in use. If the NAT type matters, use it only to decide whether to warn, not to switch. Also treat a STUN timeout as "unknown", not "NAT".

## Done when
On a normal home network the first link printed is direct/LAN and the relay is used only when direct fails (or the user passes a flag).

=== NEW | bug,area:web,v0.1 | Receiver on a plain-HTTP LAN page has no disk streaming, so large files fall back to RAM
**Scope: v0.1 launch blocker.** Keep the fix small.

## What is wrong
The default link printed for a phone or laptop on the same Wi-Fi is `http://192.168.x.x:PORT/...`. That is not a secure context, so `window.showSaveFilePicker`, `navigator.storage.getDirectory` (OPFS) and `navigator.serviceWorker` are all unavailable. The code only checks for the presence of these APIs and then falls through to IndexedDB or an in-memory Blob. A multi-GB file can crash the tab. The user sees a blocking `alert()` ("Streaming direct-to-disk is not supported...").

## Where
- `internal/assets/web/app.js`: lines 2027-2036 (`checkRamWarning`), 2627-2636 and 3033-3040 (storage selection, `alert(`).
- The E2E tests run on `localhost`, which IS a secure context, so they never exercise this case.

## How to reproduce
Open the printed `http://<lan-ip>:<port>/?token=...` link in Chrome from a second device (or use a non-localhost origin), and check `window.isSecureContext` (false) and `navigator.storage` (undefined). Receive a file larger than 500 MB.

## Suggested fix
On the LAN HTTP path the sender already serves the raw file with Content-Disposition at `/api/download`. Let the browser stream it natively: trigger the download with a plain navigation or `<a href download>` to `/api/download?token=...`. The browser writes to disk itself, supports Range resume, and needs no JavaScript storage. Use the JS storage paths only on secure origins (hosted https page, localhost). Also add `window.isSecureContext` to the storage decision and replace `alert()` with an inline message.

## Done when
A 2 GB file received over `http://<lan-ip>` from a real phone completes with flat memory, and an E2E test covers a non-secure origin (for example by serving the page from a LAN IP in the test).

=== NEW | bug,area:web,post-launch | Receiver sends its WebRTC answer after at most 1.5 s without trickle ICE (post-launch)
**Scope: post-launch.** Not needed to ship v0.1; do after the release.

## What is wrong
The receiver waits at most 1.5 s for its first ICE candidate, then posts the answer, and never sends later candidates. The code comment says receiver-side trickle ICE "can be added later". Without server-reflexive or TURN-relay candidates from the receiver, direct WebRTC across different NATs (the case the project exists for) usually cannot connect and silently falls back to HTTP or relay.

## Where
`internal/assets/web/app.js` lines 2940-2975 (`waitForInitialICECandidate(pc, [], maxInitialICEWait)`, then POST to `/api/signal/answer`, then GET `/api/signal/candidates`). The sender side is in `internal/signaling/signaling.go` and its handlers (`RegisterHandlers`).

## How to reproduce
Open the receiver on a phone on cellular and the sender on home Wi-Fi with `--stun-server` default. Watch `pc.iceConnectionState` and the candidates in `RTCPeerConnection.localDescription`: only host candidates are present at answer time.

## Suggested fix
Implement trickle ICE both ways: post each new receiver candidate to a `/api/signal/candidates` POST endpoint (and relay equivalent) as `onicecandidate` fires, and have the sender add them with `AddICECandidate`. Keep the 1.5 s limit only for the first answer.

## Done when
Two devices on different networks (or one behind a simulated NAT) connect over direct WebRTC, with the transport label showing "Direct".

=== NEW | bug,area:cli,v0.1 | beam send accepts a directory and serves its inode size as a file
**Scope: v0.1 launch blocker.** Keep the fix small.

## What is wrong
`beam send somedir` succeeds: it prints `File : somedir  Size : 4.0 KB` and serves the directory entry. A receiver gets a broken or empty download. There is no check that the path is a regular, readable file.

## Where
`cmd/beam/main.go` `runSend` (`os.Stat`, around lines 603-616) and `internal/server/server.go` `New` (line 80, `os.Stat` without a mode check).

## How to reproduce
```
mkdir d && beam send --relay none d
```

## Suggested fix
After `os.Stat`, reject anything that is not `info.Mode().IsRegular()` with a clear message ("beam: 'd' is a directory; zip it first, e.g. `zip -r d.zip d`"), and check the file can be opened for reading before printing the QR. Also add a Go test for directory, missing file, unreadable file and zero-byte file.

## Done when
`beam send <dir>` exits with a non-zero code and the message above, and the tests cover it.

=== NEW | bug,area:cli,v0.1 | Debug log lines and zeroconf errors leak into the CLI output
**Scope: v0.1 launch blocker.** Keep the fix small.

## What is wrong
Every run prints lines like `2026/12/12 17:37:45 [DEBUG] skipping interface lo: loopback interface` and `[zeroconf] no suitable IPv6 interface...` between the file info and the QR code. Users read this as errors, and they push the QR code off screen on machines with many interfaces. (Earlier notes blamed pion for this; it is our own mDNS code.)

## Where
`internal/mdns/mdns.go`: seven `log.Printf("[DEBUG] ...")` calls (lines 71-111, 217, 223). The zeroconf line comes from the `github.com/grandcat/zeroconf` dependency writing to the standard logger.

## How to reproduce
Run `beam send any-file` and look at the output before "Open on the receiver device".

## Suggested fix
Remove the `[DEBUG]` calls or gate them behind a `BEAM_DEBUG=1` environment variable, and call `log.SetOutput(io.Discard)` for the standard logger unless that variable is set (the CLI uses `fmt` for user output). Print one friendly line if mDNS cannot start ("mDNS unavailable; use the IP link").

## Done when
A default run prints no timestamped log lines.

=== NEW | bug,area:cli,area:relay,post-launch | Session token and LAN IP are sent to the relay/hosted-page host inside the URL query (post-launch)
**Scope: post-launch.** Not needed to ship v0.1; do after the release.

## What is wrong
The link printed for relay users is `https://<relay-host>/?s=<session>&token=<token>&local=<http://192.168.x.x:port/?token=<token>>&enc=relay#k=<key>`. Everything before `#` is sent to the host that serves the page (Render or Vercel) and ends up in its access logs and referrer data. That includes the LAN server's bearer token and the sender's private IP. The encryption key is correctly in the fragment, so the file stays private, but anyone with log access plus a route to the LAN can download from the sender while it runs, and the private IP leaks.

## Where
`cmd/beam/main.go` lines 1043 and 1068 (relay URL building; `token=` and `local=`), and the receiver parsing in `internal/assets/web/app.js` (`params.get('token')`, `params.get('local')`). `internal/server/server.go` accepts `?token=` as a credential (`extractCandidateTokens`, line 358).

## Suggested fix
Move `token`, `local` and other sensitive parameters into the URL fragment (next to `#k=`), parse them from `location.hash` in `app.js`, and `history.replaceState` to strip them after reading. Keep only the non-secret session id `s` in the query. Update the E2E harness URL parsing accordingly. Consider a short-lived token that only works for `/api/meta` and `/api/download`.

## Done when
A request log of the relay/hosted host contains no token and no LAN address; the transfer still works.

=== NEW | bug,area:cli,post-launch | TURN credentials are placed in the QR/link and sent to the relay in plaintext (post-launch)
**Scope: post-launch.** Not needed to ship v0.1; do after the release.

## What is wrong
When the user passes `--turn-server`, `--turn-username` and `--turn-credential`, the credential is appended to the link and QR as `turn_credential=...` (so it appears in scrollback, screenshots and, for relay links, the host's request logs) and is also pushed to the relay in the ICE server list. Anyone who sees the link can use the user's TURN account.

## Where
`cmd/beam/main.go`: lines 1075-1085 and 1096-1105 (URL building), 729-736 (`mIceServers` with `username`/`credential` pushed through `relClient.PushState`). Receiver parsing in `app.js` (`turn_server`, `turn_credential`).

## Suggested fix
Do not put credentials in the link. Deliver ICE servers to the receiver over the authenticated signaling endpoint (`/api/signal/...`), or use short-lived TURN credentials (REST API style) so a leaked link expires quickly. Document recommended TURN setup (coturn) in README.

## Done when
No TURN secret appears in any printed URL, QR or relay request, and a transfer through TURN still works.

=== NEW | enhancement,area:cli,area:relay,v0.1 | The hosted relay is used by default without telling the user, and its flags are undocumented
**Scope: v0.1 launch blocker.** Keep the fix small.

## What is wrong
With default settings, `beam send` contacts `https://beamshare.onrender.com` (hardcoded) and sends it the filename, size, the sender's ICE servers and the session token/LAN URL; file bytes go through it when direct paths fail (encrypted). Users are not told this, and the way to turn it off is not in `beam help` or the README.

## Where
- `cmd/beam/main.go`: hardcoded URL at line 644; the flag handling in `main()` (lines ~200-225) accepts `--relay`, `--relay=`, `--receiver`, `--receiver-url`, `--key`/`-k`, `--buffer-size`, plus env `BEAM_RELAY_URL`, `BEAM_RECEIVER_URL`, `BEAM_HOST`, `BEAM_DISCOVERY_TIMEOUT`, `BEAM_EMBED_SDP_IN_QR`, `BEAM_PRINT_QR_URL`. `printHelp()` lists none of them. `--relay none` works but is only discoverable in the source.
- The README "Usage" section does not mention a relay default either.

## Suggested fix
1. Add an explicit `--no-relay` (keep `none`/`disabled` as aliases) and document all flags and `BEAM_*` variables in `beam help` and the README.
2. Print one line naming the relay in use and what it sees ("Relay: beamshare.onrender.com (file bytes encrypted; filename and size visible)").

## Done when
`beam help` lists every flag and variable, the relay and its visibility are printed when used, and `--no-relay` is tested.

=== NEW | bug,area:cli,post-launch | Content-Disposition filename is not escaped and breaks on quotes or non-ASCII names (post-launch)
**Scope: post-launch.** Not needed to ship v0.1; do after the release.

## What is wrong
The download header is built with `fmt.Sprintf(`attachment; filename="%s"`, name)`. A file name containing `"` produces a malformed header, and non-ASCII names (accents, CJK, emoji) have no RFC 5987 `filename*` form, so browsers may save a mangled name.

## Where
`internal/server/server.go` lines 591 and 610 (`handleDownload`); also check the same pattern in `internal/relay/server.go`.

## How to reproduce
```
touch 'we"ird é 漢字.txt' && beam send --relay none 'we"ird é 漢字.txt'
```
then `curl -sI -H 'Range: bytes=0-0' '<link>/api/download?token=...'` and download in a browser.

## Suggested fix
Use `mime.FormatMediaType("attachment", map[string]string{"filename": name})`, which quotes and adds `filename*=UTF-8''...` where needed. Add a unit test with a quote, a space, a non-ASCII name and a name containing a newline.

=== NEW | bug,area:cli,post-launch | The sender prints "Receiver connected (download #N)" on every request and never reports completion on the HTTP path (post-launch)
**Scope: post-launch.** Not needed to ship v0.1; do after the release.

## What is wrong
Each HTTP request, including each Range retry or browser prefetch, increments the counter and prints "Receiver connected (download #N)". There is no "transfer complete" summary for HTTP downloads (only the WebRTC path prints one), and the process keeps running after a full download with no hint to the user. During testing a 3 MB download completed and the sender printed nothing further.

## Where
`internal/server/server.go` `handleDownload` (lines 569-614; `s.downloads++` and the `fmt.Printf` at 585). `http.ServeContent` is used, so bytes served are not tracked.

## Suggested fix
Wrap the `ResponseWriter` to count bytes written; when a response finishes and the bytes served cover the whole file, print "Sent <size> in <time> (<speed>)". Count a "download" only for requests without a Range header or with `bytes=0-`. Consider a `--once` flag that exits after the first complete download.

=== NEW | enhancement,area:cli,post-launch | Harden the CLI's local HTTP server (timeouts, port race, listening scope) (post-launch)
**Scope: post-launch.** Not needed to ship v0.1; do after the release.

## What is wrong
- `http.Server` for the sender has no `ReadHeaderTimeout` (only `ReadTimeout: 0` and `WriteTimeout: 0`), so a LAN client can hold connections open by sending headers slowly.
- `findFreePort()` opens a listener on `:0`, reads the port and closes it; the real server binds later, so another process can take the port in between.
- The server listens on all interfaces even though only one address is advertised, so it is reachable from every network the laptop is on (VPN, hotspot).

## Where
`internal/server/server.go` lines 93 (`findFreePort`), 137-141 (`http.Server` literal), 705-713 (`findFreePort`); listen address in `Serve`.

## Suggested fix
Set `ReadHeaderTimeout: 10 * time.Second` (keep body/write timeouts off for big files), create the listener first with `net.Listen("tcp", ":0")` and pass it to `Serve` so there is no race, and add a `--bind <ip>` option (default: all, as today) so users on VPNs can restrict it. The token already protects `/api/*`, so this is hardening, not an open hole.

=== NEW | enhancement,area:web,post-launch | Tighten the Content-Security-Policy on the hosted page (post-launch)
**Scope: post-launch.** Not needed to ship v0.1; do after the release.

## What is wrong
`vercel.json` sets `script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:` and `connect-src *`. The app does not use `eval(` or `new Function` (a grep of `app.js` finds none), so `unsafe-eval` looks unnecessary, and a wildcard `connect-src` lets any injected script send the session token anywhere.

## Where
`vercel.json` (headers block), and any `<meta http-equiv="Content-Security-Policy">` in `internal/assets/web/*.html`.

## Suggested fix
Remove `'unsafe-eval'`, run the Playwright suite, and fix whatever breaks (check `pako.min.js`, `qrious.min.js`, `qrcode.min.js`). Move inline scripts to files so `'unsafe-inline'` can go. Restrict `connect-src` to `'self'`, the relay origin and `http:`/`ws:` private addresses the receiver needs.

=== NEW | enhancement,area:cli,post-launch | QR code is printed only after relay registration and ICE gathering finish (post-launch)
**Scope: post-launch.** Not needed to ship v0.1; do after the release.

## What is wrong
`runSend` is sequential: a 500 ms STUN NAT probe, then relay registration (up to 10 s), then WebRTC offer creation which waits for ICE gathering (default `--discovery-timeout` 10 s, max 60 s). On a slow or filtered network the user can wait 20 s or more before any link or QR appears, even though the LAN link was ready immediately. This was not measured on a real network (the build sandbox has no internet), so measure it first.

## Where
`cmd/beam/main.go` `runSend`: NAT probe line 642, relay register lines 685-700, `session.CreateOffer` around line 712, QR print at line 1134 (`ui.PrintQR`).

## How to reproduce
Run `beam send file` on a network where UDP to `stun.l.google.com:19302` is blocked and the relay is slow; time how long until "Open on the receiver device" appears.

## Suggested fix
Print the LAN link and QR as soon as the HTTP server is up, then add the relay/WebRTC links when they are ready (or reprint), instead of blocking. Record the QR-ready time in the measurements table from the transport-visibility issue.

=== NEW | enhancement,v0.1 | Real two-device smoke test (the v0.1 release gate)
**Scope: v0.1 launch blocker.** This is the gate for tagging v0.1.0.

## What is wrong
Every automated test runs on loopback. Nothing shows that `beam send` to a browser works on real networks, which is the whole point of the project.

## What to do
Run the transfer for real and record it in one table in `STATUS.md` (path used, file size, time, SHA-256 match):
1. Laptop on Wi-Fi to a phone on the same Wi-Fi (LAN link).
2. Laptop on Wi-Fi to a phone on cellular (relay and/or direct).
3. If you can, one strict network (campus or corporate Wi-Fi).
Use a file of at least a few hundred MB for one run, and also one run with the default relay while it is asleep, to see the cold start.

## Done when
The table exists, every row has a matching SHA-256, and any failure has its own issue. Tag v0.1.0 after this passes, using only the README to set it up.
