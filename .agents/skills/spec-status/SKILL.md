---
name: spec-status
description: >-
  Use this skill when starting, updating, opening, merging, or auditing any
  PR (#1-#12) or phase against spec/PLAN.md in sf6-stats to keep the spec
  implementation status tracker accurate and synchronized with git and GitHub PR state.
---

# Spec Implementation Status Tracker (`spec/PLAN.md`)

Keep the implementation roadmap in [spec/PLAN.md](../../../spec/PLAN.md) synchronized with local worktrees, git commits on `main`, and GitHub pull requests in `edwardkcyu/sf6-stats`.

## Source of Truth

`spec/PLAN.md` Section 9 maintains:
- A summary banner: `> **Spec Progress**: <done> / <total> PRs merged (...) · Last updated: YYYY-MM-DD`
- The `### Implementation Progress Tracker` Markdown table covering `PR #1` through `PR #12`.

## Canonical Status Badges

- `⬜ Not Started` — Not yet started
- `🚧 In Progress` — Active feature branch / worktree under development
- `👀 In Review` — PR opened on GitHub (`edwardkcyu/sf6-stats`), pending review/merge
- `✅ Done` — Merged into `main` (include PR link `[#N](https://github.com/edwardkcyu/sf6-stats/pull/N)` and short merge SHA)
- `⏸️ Blocked` — Blocked on dependency or live calibration (explain in `Notes`)

## Update Triggers

1. **Starting a PR**:
   Mark the PR `🚧 In Progress`, set `Branch / PR` to the feature branch name, update the `Spec Progress` banner (e.g., `(PR #2 in progress)`), and refresh `Last updated: YYYY-MM-DD`.
2. **Opening a PR**:
   Mark the PR `👀 In Review` and link the GitHub PR `[#N](https://github.com/edwardkcyu/sf6-stats/pull/N)`.
3. **Merging / Completing a PR**:
   Mark the PR `✅ Done`, record the PR link plus short merge commit SHA on `main`, increment `X / 12 PRs merged`, and log any deferred follow-ups (such as PR #7 live Buckler calibration) in `Notes`.
4. **Recording Intentional Spec Drift**:
   When implementation establishes an intentional refinement or divergence (for example, consolidating workspace `tsconfig` files into a single root `tsconfig.json` or using native `bun check`), record a concise note in that PR's `Notes` cell so `spec/PLAN.md` reflects reality without rewriting historical sections unnecessarily.

## Audit & Verification

1. Run [check-spec-status.sh](./scripts/check-spec-status.sh) inside the repository or active worktree to validate that the `Spec Progress` count matches the `✅ Done` rows in `spec/PLAN.md` and inspect active worktrees and recent commits:
   ```bash
   ./.agents/skills/spec-status/scripts/check-spec-status.sh
   ```
2. Cross-check live GitHub PR state against `spec/PLAN.md` via the public GitHub REST API (unauthenticated read-only check; requires no GitHub credentials):
   ```bash
   ./.agents/skills/spec-status/scripts/check-spec-status.sh --github
   ```
