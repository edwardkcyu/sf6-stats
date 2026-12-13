---
name: spec-authoring
description: >-
  Use this skill when creating, proposing, scoping, or tidying feature specs
  and architectural plans under spec/ in sf6-stats so every spec follows the
  status tracking contract and registers in spec/README.md.
---

# Spec Authoring & Lifecycle (`spec/`)

Author clear, implementation-ready specifications under `spec/` that give AI agents instant architectural context, enforce `sf6-stats` invariants, and pass automated validation.

## Steps

1. **Review Existing Context First**:
   Read [spec/README.md](../../../spec/README.md) and any related specs (such as [spec/PLAN.md](../../../spec/PLAN.md)) so new proposals build on shipped architecture and do not duplicate or contradict existing decisions.
2. **Choose a Stable Filename**:
   Create the new file directly under `spec/` using `UPPER_SNAKE_CASE.md` (for example, `spec/RIVAL_NOTES_SYNC.md`). Never rename existing specs without updating all cross-references.
3. **Use the Standard Spec Template**:
   Start from [spec-template.md](./resources/spec-template.md) so the document includes:
   - The standardized top-of-file status block (`> **Spec Status**:`, `> **Spec Progress**:`, `> **Spec Index**:`).
   - Problem statement, architecture/data flow, and explicit checks against `AGENTS.md` invariants (public-repo privacy, Pure Bun stack, `replay_id` idempotency, intra-`phase_id` MR deltas, browser-authenticated Buckler capture).
   - File-by-file change scope and verification commands.
   - `### Implementation Progress Tracker` Markdown table with 6+ columns (`| PR | Scope | Title | Status | Branch / PR | Notes |`).
4. **Register in `spec/README.md`**:
   Add a row for the new spec in [spec/README.md](../../../spec/README.md) under `## Spec Registry` and update the `> **Spec Registry**:` banner counts (and link major feature specs in root [README.md](../../../README.md)).
5. **Validate**:
   Run `./.agents/skills/spec-status/scripts/check-spec-status.sh` and confirm 0 validation errors.
6. **Commit, Push & Open PR**:
   Once validation passes on the spec worktree, proceed directly through [git-pr-workflow](../git-pr-workflow/SKILL.md) to commit, push, and open the PR without pausing to ask (unless the user explicitly opts out).
