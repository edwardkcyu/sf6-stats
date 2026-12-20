---
name: spec-authoring
description: >-
  Use this skill when creating, proposing, scoping, or tidying feature specs
  and architectural plans under spec/ in sf6-stats so every spec goes through
  /grill-me alignment, follows the status tracking contract, and registers in
  spec/README.md.
---

# Spec Authoring & Lifecycle (`spec/`)

Author clear, implementation-ready specifications under `spec/` that give AI agents instant architectural context, enforce `sf6-stats` invariants, and pass automated validation.

## Steps

0. **Design-Tree Grill (`/grill-me`)**:
   - For rough or ambiguous ideas, run [reframe](../reframe/SKILL.md) first (`reframe` -> `/grill-me` -> `spec-authoring`).
   - Before writing any new spec (unless explicitly waived by the user), run an adversarial design-tree interrogation (`/grill-me`) resolving decisions branch by branch using this `sf6-stats`-specific checklist:
     - **YAGNI / Surface-Area Audit**: Is every proposed field, filter, UI control, or API parameter needed right now (or speculative YAGNI)?
     - **D1 Budget & Caching Impact**: What is the Cloudflare D1 free-tier read/write budget (`EXPLAIN QUERY PLAN` / index impact) and `Cache-Tag` invalidation impact?
     - **SF6 Domain & Time Boundaries**: How does the design behave across 3-month `phase_id` resets (`mr_delta` isolation), LP vs. MR mixed scopes, and browser-local vs. UTC calendar day boundaries?
     - **Runtime Verification & Feature Map**: What is the concrete runtime verification proof (local `workerd` API / browser checks / tests), and which feature map file (under `.agents/skills/verify-sf6-stats/features/` once available) gets added or updated?
   - Record resolved decisions and explicit non-goals in `## Decisions & Non-Goals`, and runtime proof steps in `### Runtime Verification Plan`.
1. **Review Existing Context First**:
   Read [spec/README.md](../../../spec/README.md) and any related specs (such as [spec/PLAN.md](../../../spec/PLAN.md)) so new proposals build on shipped architecture and do not duplicate or contradict existing decisions.
2. **Choose a Stable Filename**:
   Create the new file directly under `spec/` using `UPPER_SNAKE_CASE.md` (for example, `spec/RIVAL_NOTES_SYNC.md`). Never rename existing specs without updating all cross-references.
3. **Use the Standard Spec Template**:
   Start from [spec-template.md](./resources/spec-template.md) so the document includes:
   - The standardized top-of-file status block (`> **Spec Status**:`, `> **Spec Progress**:`, `> **Spec Index**:`).
   - Problem statement, architecture/data flow, `## Decisions & Non-Goals`, and explicit checks against `AGENTS.md` invariants (public-repo privacy, Pure Bun stack, `replay_id` idempotency, intra-`phase_id` MR deltas, browser-authenticated Buckler capture).
   - File-by-file change scope, `### Runtime Verification Plan`, and verification commands.
   - `### Implementation Progress Tracker` Markdown table with 6+ columns (`| PR | Scope | Title | Status | Branch / PR | Notes |`).
4. **Register in `spec/README.md`**:
   Add a row for the new spec in [spec/README.md](../../../spec/README.md) under `## Spec Registry` and update the `> **Spec Registry**:` banner counts (and link major feature specs in root [README.md](../../../README.md)).
5. **Validate**:
   Run `./.agents/skills/spec-status/scripts/check-spec-status.sh` and confirm 0 validation errors.
6. **Commit, Push & Open PR**:
   Once validation passes on the spec worktree, proceed directly through [git-pr-workflow](../git-pr-workflow/SKILL.md) to commit, push, and open the PR without pausing to ask (unless the user explicitly opts out).
