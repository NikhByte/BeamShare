# BeamShare Agent Instructions (Gemini)

## Start here

- Read `STATUS.md` first. It states the supported product, what is experimental, and the order of the next work. Open work is tracked in GitHub issues.
- Work on what you were asked to do, then stop. Do not pick up further issues or items on your own.

## Scope

- **Supported:** `beam send <file>` (CLI) → browser receiver, one file at a time.
- **Experimental:** browser sender, reverse upload (send back to laptop), and live stdin streaming. Keep them labelled as experimental in the UI and CLI. Do not add hardening, tests or features for them unless asked.
- No new transports, fallback paths, storage backends, protocol flags or broad rewrites without an issue that asks for it.

## Branches and PRs

- **Protected main:** never develop directly on `main`. Codex uses `codex/<task>` branches; Antigravity uses `antigravity/<task>`. Use separate worktrees for concurrent agents and merge only through a reviewed PR with required checks. See `docs/RECOVERY_WORKFLOW.md`.
- Update `STATUS.md` only when the supported scope, the known problems or the next-work order actually change. Do not add checklists or logs to it.
- Report new bugs as GitHub issues, not as doc checklists.

## Tests

- `go vet ./...`
- `go test -race -count=1 ./...`
- `npm test`
- `npx tsc --noEmit`
- `npx playwright install --with-deps chromium` then `npx playwright test --project=chromium`

## Jules v2 (Jitro)

- If you use Jules, use the v2 CLI (`/home/nikhil/.local/bin/jules`), never the legacy Jules v1 alpha session tools (`create_session` MCP tool). Workspace ID: `8fdf6848-6cd4-4aa1-9182-58024e5d82e4`.
- Jules insights are not a work queue. Do not pull work from them unless asked.
