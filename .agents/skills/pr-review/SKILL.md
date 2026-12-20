---
name: pr-review
description: >-
  Primary automated PR reviewer for sf6-stats. Run after opening or updating a
  pull request (or pre-push) to execute an unbiased blind subagent or
  3-specialist parallel workflow review, enforce the 4 ported pre-merge gates,
  fix valid P0/P1 findings within a 2-round budget, and post a structured report
  to GitHub.
---

# Primary Multi-Agent PR Review (`sf6-stats`)

Run an independent, zero-bias code review on every pull request using Antigravity's read-only `research` subagent (or a 3-specialist parallel `research` subagent fan-out for larger/high-risk PRs) and publish the structured report onto GitHub via [post-pr-review.sh](./scripts/post-pr-review.sh).

This is the **primary automated PR reviewer** for `edwardkcyu/sf6-stats` (CodeRabbit is opt-in/manual-only to conserve its 1 review/hour free-tier limit).

> **Trust & Isolation Rules**:
> - Always run `gh-edwardkcyu.sh` and `post-pr-review.sh` from a **trusted `main` checkout** (never execute scripts from an untrusted fork checkout with local credentials available).
> - Never run `bun install`, `bun run typecheck`, or `bun test` on untrusted third-party fork code directly on the reviewer's host. Run fork verification **only** in an isolated sandbox/container with **no outbound network access** and **no access to reviewer credentials** (`~/.ssh`, `~/.config/gh`, env tokens), or leave the test checklist item unchecked and cite isolated CI results.

## Steps

1. **Collect PR Metadata & Diff via `gh`**:
   From the **trusted `main` checkout**, fetch the PR's metadata and exact base-to-head diff directly from GitHub:
   - `./.agents/skills/git-pr-workflow/scripts/gh-edwardkcyu.sh pr view <pr_number> --repo edwardkcyu/sf6-stats --json title,baseRefName,headRefName,commits,files,additions,deletions`
   - `./.agents/skills/git-pr-workflow/scripts/gh-edwardkcyu.sh pr diff <pr_number> --repo edwardkcyu/sf6-stats --exclude 'bun.lock'`
   *(Before opening a PR, inspect `git -C "<pr_worktree>" diff "origin/<base_branch>...HEAD"` locally instead.)*

2. **Route Review Mode**:
   - **Single blind `research` subagent** — use for small, low-risk PRs (`≤ 200` changed LOC, single package or docs/skills, not touching high-risk paths):
     Call `invoke_subagent` with `TypeName: "research"`, `Model: "inherit"`, and `Role: "Blind PR Reviewer"`. Instruct the subagent to:
     - Read `AGENTS.md`, `spec/README.md`, the matching spec in `spec/`, and [review-rubric.md](./references/review-rubric.md).
     - Inspect the PR diff (`gh pr diff` output or local diff) and read all added/modified files in full.
     - Return a complete Markdown review following the exact template in [review-rubric.md](./references/review-rubric.md) (starting with `<!-- sf6-antigravity-pr-review -->`).
   - **3-specialist parallel `research` subagent fan-out** — use for multi-package PRs, PRs `> 200` changed LOC, or any PR touching high-risk paths (`packages/worker/migrations/**`, `packages/worker/src/**`, `packages/extension/**`, SF6 `mr_delta`/phase logic, `.github/workflows/**`, or `.agents/skills/git-pr-workflow/scripts/**`):
     Follow [multi-review-workflow.md](./references/multi-review-workflow.md) to launch **Spec & SF6 Domain**, **Worker, D1 & Bun Stack**, and **Security, Privacy & CI** reviewers in parallel via `invoke_subagent` (`TypeName: "research"`, `Model: "inherit"`) in a single turn and synthesize their findings into the [review-rubric.md](./references/review-rubric.md) template.

3. **Apply Severity Gate, Fix-on-Fix Rule & 2-Round Autonomous Budget**:
   - Verify every finding against the actual codebase, `AGENTS.md`, and `spec/`.
   - **Severity Gate**:
     - **`P0 (Blocker)` / `P1 (Major)`**: Fix valid defects in the PR worktree.
     - **`P2 (Minor / Nit)`**: Skip unless it is a trivial real bug in code added by this PR.
   - **Fix-on-Fix Rule**: On a follow-up check, do **not** chase minor/nitpick critiques on defensive fixes added in round 1; only fix if a new `P0`/`P1` defect is introduced.
   - **Hard cap**: Run **at most 2 autonomous fix pushes** per PR.
   - Check the matching spec's `## Decisions & Non-Goals` (from `reframe` / `/grill-me`) so review does not re-litigate resolved choices or miss recorded non-goals.
   - For PRs touching `packages/worker` or `packages/web`, verify whether [verify-sf6-stats](../verify-sf6-stats/SKILL.md) runtime verification evidence was captured (local `migrate:local` + `seed:local` + `wrangler dev --local` + Chrome DevTools MCP checks) before marking the runtime verification checklist item `[x]` (mark `[x] ... (n/a — docs/CLI only)` for PRs that do not touch `packages/worker` or `packages/web`).
   - Before checking `- [x] Typecheck & unit tests verified`, verify the reviewed commit with `bun run typecheck && bun test`, `./.agents/skills/spec-status/scripts/check-spec-status.sh`, and `./.agents/skills/git-pr-workflow/scripts/check-public-safety.sh` (using a credential-free, network-isolated environment for untrusted fork code; if verification cannot be isolated, leave the box `[ ]` and note why).

4. **Post/Update Review Comment & Monitor CI**:
   - Save the final Markdown review to a temporary file and run [post-pr-review.sh](./scripts/post-pr-review.sh) from the **trusted `main` checkout**:
     `./.agents/skills/pr-review/scripts/post-pr-review.sh <pr_number> <report_file>`
   - Refresh the posted review comment **at most once** if a follow-up fix commit materially changed runtime behavior or architecture (never on minor/cosmetic follow-ups).
   - Check GitHub Actions CI via `./.agents/skills/git-pr-workflow/scripts/gh-edwardkcyu.sh pr checks <pr_number> --repo edwardkcyu/sf6-stats`. If any check is still `PENDING`, `QUEUED`, or `IN_PROGRESS`, schedule a 90-second one-shot timer (`schedule` with `DurationSeconds: 90`, never shell `sleep`) until CI settles, then stop before merging for final human review.
