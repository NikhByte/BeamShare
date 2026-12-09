# Recovery Contribution Workflow

BeamShare is under a feature freeze until the recovery exit gate in `RECOVERY_PLAN.md` passes. Correctness, security, interoperability, tests, and simplification are allowed. New features and broad redesigns are not.

## Branch Ownership

- Codex branches: `codex/recovery-<phase>-<short-task>`
- Antigravity branches: `antigravity/recovery-<phase>-<short-task>`
- Jules-generated branches may be inspected, but must satisfy the same recovery checklist before merge.
- `main` is protected. Do not develop directly on it and do not bypass required reviews or checks.
- One branch has one primary owner. A second agent may audit or test it, but must not edit overlapping files simultaneously.

## Worktrees

Use a separate worktree for each agent or recovery item. Example:

```bash
git fetch origin
git worktree add ../BeamShare-codex-protocol -b codex/recovery-phase2-protocol origin/main
git worktree add ../BeamShare-antigravity-relay -b antigravity/recovery-phase3-relay-auth origin/main
```

Before removing a worktree, confirm its branch is committed and pushed. Never use a shared worktree for concurrent agents.

## Starting Work

1. Read `PROJECT_HANDOFF.md`.
2. Read `RECOVERY_PLAN.md`.
3. Run `git status -sb` and confirm the branch is not `main`.
4. Run the Jules insights command documented in `AGENTS.md`.
5. Select the highest-priority unblocked recovery item.
6. Record the active item and invariant in `PROJECT_HANDOFF.md`.

## Pull Request Gate

Every recovery PR must contain:

- The recovery checklist item and protected invariant.
- A reproducer or explanation of why a documentation-only change needs none.
- Focused test commands and exact results.
- Full gate results appropriate to the affected surface.
- Protocol, capability-matrix, handoff, and recovery-plan updates where behavior or status changed.
- Explicit remaining risks and unsupported paths.

Required GitHub controls on `main`:

- Strict required checks against current `main`.
- Linux, macOS, and Windows test jobs.
- Docker build verification.
- Playwright cross-browser transfer matrix.
- PR-only changes with manual diff review. The repository currently has one collaborator, so GitHub approval count is temporarily `0`; raise it to `1` as soon as a second reviewer is added.
- Resolved conversations and linear history.
- No force pushes or branch deletion.
- Enforcement for administrators.

## Autonomous PR Policy

Autonomous PRs are proposals, not trusted changes. Do not merge one because its own checks are green. First map it to a recovery item, inspect production call paths, check for duplicate implementations, run the relevant adversarial tests, and confirm it reduces rather than expands complexity.

If an autonomous PR adds a new path, abstraction, storage backend, protocol flag, or fallback while P0/P1 work remains, label it deferred and do not merge it.

## Pausing or Switching Agents

Use the exact switching block in `RECOVERY_PLAN.md`. The outgoing agent must commit or clearly identify every uncommitted file, record test evidence, and provide the exact next command. The incoming agent verifies repository state before continuing.
