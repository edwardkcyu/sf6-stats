---
name: pr-review
description: >-
  Use this skill after opening or updating a pull request (or before pushing a
  PR branch) in sf6-stats to run an unbiased blind subagent code review and post
  a structured P0/P1/P2 review report to GitHub.
---

# Blind Subagent PR Review (`sf6-stats`)

Run an independent, zero-bias code review on any pull request using Antigravity's `research` subagent (or `run_workflow` for large multi-package PRs) and publish the structured report onto GitHub.

> **Trust & Isolation Rules**:
> - Always run `gh-edwardkcyu.sh` and `post-pr-review.sh` from a **trusted `main` checkout** (never execute scripts from an untrusted fork checkout with local credentials available).
> - Never run `bun install`, `bun run typecheck`, or `bun test` on untrusted third-party fork code directly on the reviewer's host. Run fork verification **only** in an isolated sandbox/container with **no outbound network access** and **no access to reviewer credentials** (`~/.ssh`, `~/.config/gh`, env tokens), or leave the test checklist item unchecked and cite isolated CI results.

## Steps

1. **Collect PR Metadata & Diff via `gh`**:
   From the **trusted `main` checkout**, fetch the PR's metadata and exact base-to-head diff directly from GitHub:
   - `./.agents/skills/git-pr-workflow/scripts/gh-edwardkcyu.sh pr view <pr_number> --repo edwardkcyu/sf6-stats --json title,baseRefName,headRefName,commits,files,additions,deletions`
   - `./.agents/skills/git-pr-workflow/scripts/gh-edwardkcyu.sh pr diff <pr_number> --repo edwardkcyu/sf6-stats --exclude 'bun.lock'`
   *(Before opening a PR, inspect `git -C "<pr_worktree>" diff "origin/<base_branch>...HEAD"` locally instead.)*
2. **Spawn a Blind `research` Subagent Reviewer**:
   Call `invoke_subagent` with `TypeName: "research"`, `Model: "inherit"`, and `Role: "Blind PR Reviewer"`. Instruct the subagent to:
   - Read `AGENTS.md`, `spec/README.md`, the matching spec in `spec/`, and [review-rubric.md](./references/review-rubric.md).
   - Inspect the PR diff (`gh pr diff` output or `git -C "<pr_worktree>" diff "origin/<base_branch>...HEAD"`) and read all added/modified files in full.
   - Return a complete Markdown review following the exact template in [review-rubric.md](./references/review-rubric.md) (starting with `<!-- sf6-antigravity-pr-review -->`).
   *(For multi-package PRs > 300 LOC such as PR #6, #10, or #11, optionally use `run_workflow` to fan out 3 parallel reviewers: Spec & SF6 Domain, Worker/D1 & Bun Perf, and Public-Repo Privacy.)*
3. **Run Verification & Fix `P0` / `P1` Findings**:
   - Before checking `- [x] Typecheck & unit tests verified`, verify the reviewed commit with `bun run typecheck && bun test` and `./.agents/skills/git-pr-workflow/scripts/check-public-safety.sh` (using a credential-free, network-isolated environment for untrusted fork code; if verification cannot be isolated, leave the box `[ ]` and note why).
   - If the reviewer reports any `P0` or `P1` issues on your own branch, fix them in the worktree, re-run verification, commit, push, and re-verify.
4. **Post or Update Review Comment on GitHub**:
   Save the final Markdown review to a temporary file and run [post-pr-review.sh](./scripts/post-pr-review.sh) from the **trusted `main` checkout**:
   `./.agents/skills/pr-review/scripts/post-pr-review.sh <pr_number> <report_file>`
   - Run the blind subagent review **once** when opening the PR (or pre-push). Refresh it at most once after CodeRabbit triage **only** if triage fixes materially changed runtime behavior or architecture (never on every minor review round).
