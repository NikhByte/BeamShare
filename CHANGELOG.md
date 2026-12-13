# Changelog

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
