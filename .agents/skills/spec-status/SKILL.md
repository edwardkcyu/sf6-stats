---
name: spec-status
description: >-
  Use this skill when starting, updating, opening, merging, or auditing any
  spec or PR against spec/README.md and spec/*.md in sf6-stats to keep all
  spec status trackers synchronized with git and GitHub PR state.
---

# Spec Implementation Status Tracker (`spec/`)

Keep the central registry in [spec/README.md](../../../spec/README.md) and every specification document under `spec/*.md` synchronized with local worktrees, git commits on `main`, and GitHub pull requests in `edwardkcyu/sf6-stats`.

## Source of Truth

- **[spec/README.md](../../../spec/README.md)**:
  - Summary banner: `> **Spec Registry**: <doneSpecs> / <activeSpecs> active specs done (<donePrs> / <totalPrs> tracked PRs merged) · Last updated: YYYY-MM-DD`
  - `## Spec Registry` Markdown table listing every `spec/*.md` file (excluding `README.md`), its `Status`, `Progress` (`<done> / <total> PRs`), and `Last Updated`.
- **Every `spec/*.md` file** (such as [spec/PLAN.md](../../../spec/PLAN.md) and [spec/PLAY_STATS_MR_PLAN.md](../../../spec/PLAY_STATS_MR_PLAN.md)):
  - Top-of-file status block:
    - `> **Spec Status**: <doc-badge>`
    - `> **Spec Progress**: <done> / <total> PRs merged (...) · Last updated: YYYY-MM-DD`
    - `> **Spec Index**: [spec/README.md](./README.md)`
  - `### Implementation Progress Tracker` Markdown table with 6+ columns (`| PR | ... | Status | Branch / PR | Notes |`).

## Canonical Status Badges

### Document-Level (`> **Spec Status**:`)
- `📝 Draft` — Exploratory or still being scoped (allowed when tracker has 0 PR rows)
- `⬜ Not Started` — Approved spec, 0 PRs started
- `🚧 In Progress` — Active feature branch / worktree under development
- `👀 In Review` — All remaining PRs opened on GitHub (`edwardkcyu/sf6-stats`), pending review/merge
- `✅ Done` — All tracked PRs merged into `main`
- `⏸️ Blocked` — Blocked on dependency or live calibration (explain in `Notes`)
- `🗄️ Superseded` — Replaced by a newer spec (excluded from active counts in `spec/README.md`)

### PR Row-Level (`### Implementation Progress Tracker`)
- `⬜ Not Started` — Not yet started
- `🚧 In Progress` — Active feature branch / worktree under development
- `👀 In Review` — PR opened on GitHub (`edwardkcyu/sf6-stats`), pending review/merge
- `✅ Done` — Merged into `main` (include PR link `[#N](https://github.com/edwardkcyu/sf6-stats/pull/N)` and short merge SHA)
- `⏸️ Blocked` — Blocked on dependency or live calibration (explain in `Notes`)

## Update Triggers

Whenever you update a spec's status, update **both** the spec file (`spec/<SPEC>.md`) and the corresponding row + banner in `spec/README.md`:

1. **Creating a New Spec**:
   Author it via [spec-authoring](../spec-authoring/SKILL.md) and register it in `spec/README.md`.
2. **Starting a PR**:
   Mark the PR row `🚧 In Progress`, set `Branch / PR` to the feature branch name, update `> **Spec Status**: 🚧 In Progress`, refresh `Last updated: YYYY-MM-DD`, and sync `spec/README.md`.
3. **Opening a PR**:
   Mark the PR row `👀 In Review` and link the GitHub PR `[#N](https://github.com/edwardkcyu/sf6-stats/pull/N)`. If no `⬜ Not Started` or `🚧 In Progress` rows remain, mark the spec `👀 In Review` in both the spec and `spec/README.md`.
4. **Merging / Completing a PR**:
   Mark the PR row `✅ Done`, record the PR link plus short merge commit SHA on `main`, increment `X / Y PRs merged`, and mark the spec `✅ Done` once all rows are `✅ Done`. Sync `spec/README.md`.
5. **Superseding a Spec**:
   Mark the old spec `🗄️ Superseded` with a link to its replacement, and update `spec/README.md` (which excludes `🗄️ Superseded` specs from active counts).
6. **Recording Intentional Spec Drift**:
   When implementation establishes an intentional refinement or divergence, record a concise note in that PR's `Notes` cell so the spec reflects reality without rewriting historical sections unnecessarily.

## Audit & Verification

1. Validate all specs and `spec/README.md` inside the repository or active worktree:
   ```bash
   ./.agents/skills/spec-status/scripts/check-spec-status.sh
   ```
2. Inspect a single spec or emit JSON / CI output:
   ```bash
   ./.agents/skills/spec-status/scripts/check-spec-status.sh --spec PLAN.md
   ./.agents/skills/spec-status/scripts/check-spec-status.sh --json
   ./.agents/skills/spec-status/scripts/check-spec-status.sh --ci
   ```
3. Cross-check live GitHub PR state against `spec/` via the public GitHub REST API (unauthenticated read-only check; requires no GitHub credentials):
   ```bash
   ./.agents/skills/spec-status/scripts/check-spec-status.sh --github
   ```
