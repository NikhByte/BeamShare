# Critical Project Rules: Jules v2 (Jitro) Usage

- ALWAYS use the new Jules v2 (Jitro) API / CLI (`/home/nikhil/.local/bin/jules`), NEVER use the legacy Jules v1 alpha session tools (`create_session` MCP tool) to avoid wasting credits.
- The user has unlimited usage access to Jules v2 (Jitro).
- The Jules workspace ID for BeamShare is `8fdf6848-6cd4-4aa1-9182-58024e5d82e4`.
- Use `jules` CLI commands (`jules goals`, `jules tasks`, `jules insights`, `jules assessments`) to manage, inspect, and execute tasks.
- Keep verifying test suites (`go test -race ./...` and `npm test`) and merging pull requests / branches into `main`.

# Mandatory Project Handoff & Context Maintenance

- **Check First on Every Run:** At the very start of every session/run in BeamShare, read `PROJECT_HANDOFF.md` before exploring code or taking any action.
- **Read the Recovery Plan:** Immediately after the handoff, read `RECOVERY_PLAN.md` and work from the highest-priority unblocked checklist item.
- **Maintain & Update on Every Run:** Before ending every session/run, update `PROJECT_HANDOFF.md` so all 5 sections (Project Overview, Completed Work, Current State & Blockers, Section 4 Continuous Checklist, File Map) accurately reflect all changes made, verified test results, checked-off `[x]` items, and newly discovered `[ ]` TODOs.
- **Update After Every Change:** Update `RECOVERY_PLAN.md` after every completed fix, failed verification, blocker, priority change, or deferred alternative.
- **Keep Momentum:** When continuing work, pick the highest-priority unchecked `[ ]` items in Section 4 of `PROJECT_HANDOFF.md` (and verify against `/home/nikhil/.local/bin/jules insights list`), test thoroughly, and add any follow-up gaps discovered during implementation.
- **Protected Main:** Never develop directly on `main`. Antigravity uses `antigravity/recovery-<phase>-<task>` branches; Codex uses `codex/recovery-<phase>-<task>`. Use separate worktrees and merge only through reviewed PRs with required checks.
- **Feature Freeze:** Follow `docs/RECOVERY_WORKFLOW.md`; do not add features or parallel paths until the recovery exit gate passes.
