# Release checklist

Releases are built by `.github/workflows/release.yml` (GoReleaser) when a `v*` tag is pushed.

1. **Gate.** The two-device smoke test (#350) passed and its table is in `STATUS.md`: path used, file size, time and a matching SHA-256 for every row, using only the README to set up.
2. **Checks.** CI is green on `main`: `go vet ./...`, `go test -race -count=1 ./...`, `npm test`, `npx tsc --noEmit`, Playwright on Chromium (and the Firefox/WebKit matrix in CI).
3. **Version.** There is nothing to edit: the version comes from the tag (`-ldflags "-X main.version=<tag>"`). Plain `go build` prints `0.1.0-dev`.
4. **Changelog.** Add the release to `CHANGELOG.md` and list anything that changes behaviour for users.
5. **Protocol compatibility.** The `beam` binary embeds its own receiver page, so a sender and the page it serves always match. The hosted relay is shared by all versions: if a change alters `/relay/*` requests or the encryption framing, deploy the relay first and keep the old requests working until the previous release is no longer in use.
6. **Security claims.** Re-read "What is encrypted" and "What has been tested" in the README and check each line still matches what was verified.
7. **Tag.** `git tag -a vX.Y.Z -m "vX.Y.Z" && git push origin vX.Y.Z`. The workflow builds Linux, macOS and Windows (amd64 and arm64) archives plus `checksums.txt` and publishes them.
8. **Verify the release.** Run the install one-liner from the README on a clean machine, run `beam version`, and send a file.
9. **Rollback.** Delete the GitHub release and the tag (`git push --delete origin vX.Y.Z`), and tell users to install the previous version with `BEAM_VERSION=vX.Y.Z-1 sh install.sh`. If the relay was changed, redeploy the previous relay build from Render.
