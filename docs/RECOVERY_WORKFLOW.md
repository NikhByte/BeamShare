# Contribution Workflow

BeamShare supports one product: `beam send <file>` (CLI) → browser receiver, one file at a time (see `STATUS.md`). Correctness, security, interoperability, tests, and simplification on that path are welcome. New features, broad redesigns, and hardening of experimental features (browser sender, reverse upload, live stdin streaming) are not, unless an issue asks for them.

## Branch Ownership

- Codex branches: `codex/<short-task>`
- Antigravity branches: `antigravity/<short-task>`
- Jules-generated branches may be inspected, but must meet the same PR gate before merge.
- `main` is protected. Do not develop directly on it and do not bypass required reviews or checks.
- One branch has one primary owner. A second agent may audit or test it, but must not edit overlapping files simultaneously.

## Worktrees

Use a separate worktree for each agent or task. Example:

```bash
git fetch origin
git worktree add ../BeamShare-codex-protocol -b codex/protocol-doc origin/main
git worktree add ../BeamShare-antigravity-relay -b antigravity/relay-health origin/main
```

Before removing a worktree, confirm its branch is committed and pushed. Never use a shared worktree for concurrent agents.

## Starting Work

1. Read `STATUS.md`.
2. Run `git status -sb` and confirm the branch is not `main`.
3. Work on the issue or task you were given. Do not pick up further work on your own.

## Pull Request Gate

Every PR must contain:

- The GitHub issue (or request) it addresses and the invariant it protects.
- A reproducer or explanation of why a documentation-only change needs none.
- Focused test commands and exact results.
- Full gate results appropriate to the affected surface.
- Protocol or capability-matrix updates where behavior changed, and a `STATUS.md` update only if scope, known problems, or next-work order changed.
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

Autonomous PRs are proposals, not trusted changes. Do not merge one because its own checks are green. First map it to an open issue, inspect production call paths, check for duplicate implementations, run the relevant adversarial tests, and confirm it reduces rather than expands complexity.

If an autonomous PR adds a new path, abstraction, storage backend, protocol flag, or fallback while work on the supported path remains, label it deferred and do not merge it.

## Pausing or Switching Agents

The outgoing agent must commit or clearly identify every uncommitted file, record test evidence in the PR, and state the exact next step there. The incoming agent verifies repository state before continuing.
