# Usage

## Sending

```bash
# Send a file: starts a local server, prints the link and a QR code
beam send path/to/file.zip        # or ./bin/beam when built from source

# Stream stdin live to a browser (experimental)
cat app.log | ./bin/beam

# Run your own relay
PORT=8080 ./bin/relay

# Laptop with several network adapters: advertise the IP the receiver can reach
BEAM_HOST=192.168.1.25 ./bin/beam send path/to/file.zip
```

`BEAM_HOST` only changes the IP printed in the link and QR code. `beam` still listens on all interfaces. Pick the address on the same LAN as the receiver.

## Flags

| Flag | Meaning |
|---|---|
| `--no-relay` | Don't use the relay (same as `--relay none`) |
| `--fast` | Fast mode, not private: the relay carries the file unencrypted and WebRTC is skipped. Use it only for files you'd be fine posting publicly. |
| `--relay <url>` | Relay to use as a fallback (default `https://beamshare.onrender.com`) |
| `--receiver <url>`, `--receiver-url <url>` | Custom receiver page URL |
| `--key <key>`, `-k <key>` | Decryption key for `beam receive` |
| `--stun-server <url>` | Custom STUN server (repeatable) |
| `--turn-server <url>`, `--turn-username`, `--turn-credential` | Custom TURN server. The credentials are never put in the link or QR code; the receiver gets them from the sender's authenticated offer or, via the relay, sealed with the session key. |
| `--discovery-timeout <s>` | ICE gathering timeout in seconds (default 10, max 60) |
| `--buffer-size <bytes>` | Backlog size for live piping (experimental) |

## Environment variables

| Variable | Meaning |
|---|---|
| `BEAM_RELAY_URL` | Same as `--relay` |
| `BEAM_RECEIVER_URL` | Same as `--receiver` |
| `BEAM_HOST` | IP address to put in the LAN link |
| `BEAM_DISCOVERY_TIMEOUT` | Same as `--discovery-timeout` |
| `BEAM_EMBED_SDP_IN_QR=1` | Put the WebRTC offer in the QR code |
| `BEAM_PRINT_QR_URL=1` | Also print the URL the QR code holds |
| `NO_COLOR=1` | Turn off colored output |

## Sending several photos

`beam send a.jpg b.heic c.png` or `beam send ~/Pictures/trip/` sends several photos in one go. Allowed types are jpg, jpeg, png, heic, heif, webp and gif, up to 200 photos, 50 MB each and 2 GB in total. Every file has to be a photo, checked by its extension and its first bytes. A folder contributes the files directly inside it.

The photos travel as one stream, so the LAN, WebRTC and relay paths, resume and the SHA-256 check work as they do for one file. The list of photo names is inside that stream, so over the relay it is end-to-end encrypted, and the relay only sees "N photos" and the total size.

The receiver page shows the photos as a grid. Tap one to save it, or use "Save all to Photos" (the phone's share sheet, where the browser offers it), "Save all to a folder" (desktop Chromium) or "Download all". `beam receive` unpacks them into a folder. In the browser sender (experimental) you can pick several photos at once.

## Fast mode

Fast mode is for files you'd be fine posting publicly. It skips WebRTC (no STUN, offer or answer) and sends the file through the relay without end-to-end encryption, with 4 relay chunks in flight to start. The download is handed to the browser's own download manager, which keeps going when a phone screen locks.

It keeps HTTPS, the session token and the SHA-256. The page can't read a file the browser saved, so the done screen has a "Check the downloaded file" button: you pick the file and it hashes it and compares the result with the sender's.

Encryption isn't what limits speed (AES-GCM measured far faster than the relay). Fast mode helps by starting sooner and surviving a locked phone, not by giving you more MB/s. I haven't measured that gain on real devices.
