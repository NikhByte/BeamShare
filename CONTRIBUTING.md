# Contributing

Issues and pull requests are welcome.

## Build and test

You need Go 1.24 or newer. Node.js 20 or newer is only needed for the web tests.

```bash
go build -o bin/beam ./cmd/beam
go build -o bin/relay ./cmd/relay

go test -race ./...    # Go tests
npm test               # web UI and service worker unit tests
npx playwright install && npm run test:e2e:chromium   # browser tests
```

## Before you open a PR

- Run the Go and `npm test` suites above.
- If you change how something behaves, update the README or `docs/` in the same PR.
- If you tested something on a real device, add it to [STATUS.md](STATUS.md). If you didn't, say "not tested" rather than leaving it out.
