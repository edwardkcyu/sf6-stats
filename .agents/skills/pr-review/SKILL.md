---
name: pr-review
description: >-
  Use this skill after opening or updating a pull request (or before pushing a
  PR branch) in sf6-stats to run an unbiased blind subagent code review and post
  a structured P0/P1/P2 review report to GitHub.
---

# Blind Subagent PR Review (`sf6-stats`)

Run an independent, zero-bias code review on any pull request using Antigravity's `research` subagent (or `run_workflow` for large multi-package PRs) and publish the structured report onto GitHub.

> **Untrusted Fork PRs**: Never execute scripts from an untrusted fork checkout with local credentials available; run context collection and publishing scripts from a trusted `main` checkout instead.

## Steps

1. **Fetch Remote Base & Collect PR Diff Context**:
   Inside the PR worktree, run `git fetch origin main`, then run [collect-pr-context.sh](./scripts/collect-pr-context.sh) (`./.agents/skills/pr-review/scripts/collect-pr-context.sh origin/main`) to inspect commits and changed files against the true remote PR base.
2. **Spawn a Blind `research` Subagent Reviewer**:
   Call `invoke_subagent` with `TypeName: "research"`, `Model: "inherit"`, and `Role: "Blind PR Reviewer"`. Instruct the subagent to:
   - Read `AGENTS.md`, the matching PR section in `spec/PLAN.md`, and [review-rubric.md](./references/review-rubric.md).
   - Inspect `git -C <worktree> diff origin/main...HEAD` and read all added/modified files in full.
   - Return a complete Markdown review following the exact template in [review-rubric.md](./references/review-rubric.md) (starting with `<!-- sf6-antigravity-pr-review -->`).
   *(For multi-package PRs > 300 LOC such as PR #6, #10, or #11, optionally use `run_workflow` to fan out 3 parallel reviewers: Spec & SF6 Domain, Bun/SQLite Perf, and Public-Repo Privacy.)*
3. **Run Verification & Fix `P0` / `P1` Findings**:
   - Always run `bun run typecheck && bun test` and `./.agents/skills/git-pr-workflow/scripts/check-public-safety.sh` on the reviewed commit before checking verification boxes in the report.
   - If the reviewer reports any `P0` or `P1` issues, fix them in the worktree, re-run verification, commit, push, and re-verify.
4. **Post or Update Review Comment on GitHub**:
   Save the final Markdown review to a temporary file and run [post-pr-review.sh](./scripts/post-pr-review.sh):
   `./.agents/skills/pr-review/scripts/post-pr-review.sh <pr_number> <report_file>`
