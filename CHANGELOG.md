# Changelog

## Unreleased

- Links no longer leak secrets (#342, #343). The relay stores the sender's LAN address and token, and any TURN credentials, sealed with the session key, so the relay can't read them; it gets only ICE servers without credentials. TURN credentials are no longer put in links or QR codes: on the LAN the page gets them from the authenticated `/api/signal/offer`. Fast mode links carry the LAN address in the fragment (`#l=`), `--receiver` links carry it as `#backend=`. The receiver page no longer sends the LAN token to the relay and no longer writes the LAN address into its own URL.
- Relay: `/relay/data` accepts a file in several requests (`more=1`, then `pipe=<id>` from the `X-Relay-Pipe` header). Registration reports `data_chunks`.
- Browser sender (experimental): sends over the relay in short requests and counts progress only for bytes the relay has handed to the receiver; a failed upload is reported instead of restarting from 0. The QR code fills its tile and the link no longer repeats the default relay.
- Receiver page: falls back to the relay after at most 10 s of trying direct WebRTC (was 30 s), stops early when ICE fails, keeps picking up the sender's late candidates, and shows the file size as soon as a download starts.

## 0.1.0

First release. Supported: `beam send <file>` to a browser receiver, one file at a time.

- The hosted relay is a fallback only. `beam` no longer switches to it because a network looks like NAT; the LAN link and direct WebRTC are tried first.
- A sleeping relay is given up to a minute to wake, with a notice. `--no-relay` turns the relay off. `beam help` and the README document every flag and `BEAM_*` variable.
- `beam send` rejects directories and unreadable files with a clear message.
- No debug or zeroconf log lines in the default output (`BEAM_DEBUG=1` shows them).
- On a plain-HTTP LAN link the browser downloads the file itself, so large files stream to disk instead of going through memory.
- The temporary OPFS file is removed after a successful download.
- The CLI and the receiver page say which path a transfer used (direct, LAN or relay).
- Prebuilt binaries for Linux, macOS and Windows (amd64, arm64) and an install script.

Experimental and not hardened: browser sender, sending a file back to the laptop, live stdin streaming.
