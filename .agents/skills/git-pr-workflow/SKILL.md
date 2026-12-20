---
name: git-pr-workflow
description: >-
  Use this skill when initializing git, creating feature branches, staging,
  committing, pushing, or opening pull requests in sf6-stats to enforce the
  edwardkcyu GitHub identity, public-repo safety checks, and spec PR scoping.
---

# Git & PR Workflow (`edwardkcyu/sf6-stats`)

Follow this runbook for all Git and GitHub operations in `sf6-stats`. Never alter global `~/.gitconfig` or run `gh auth switch`. `main` is protected (requires pull requests + 2 required status checks); never push directly to `main`.

## Steps

1. **Lock Local Repository Identity**:
   Run [ensure-git-identity.sh](./scripts/ensure-git-identity.sh) so `.git/config` uses `edwardkcyu <edwardkcyu@gmail.com>`, SSH key `~/.ssh/github_edwardkcyu`, and `git@github.com:edwardkcyu/sf6-stats.git`.
2. **Create a Focused Branch or Worktree Aligned to `spec/`**:
   - Pick the next PR from [spec/README.md](../../../spec/README.md) and the active spec under `spec/`, and isolate work in a dedicated git worktree under `.worktrees/<branch>` using [create-worktree.sh](./scripts/create-worktree.sh) (e.g., `./.agents/skills/git-pr-workflow/scripts/create-worktree.sh pr-02-shared-schemas-elo main` or `bun run worktree:create -- pr-02-shared-schemas-elo main`). This locks git identity, creates `.worktrees/<branch>`, and installs workspace dependencies.
   - Keep the diff tightly scoped (~150–400 LOC) and mark the PR row `✅ Done` directly in the active spec and `spec/README.md` inside the PR itself using [spec-status](../spec-status/SKILL.md) (no PR number, merge SHA, or follow-up sync PR needed).
3. **Verify Tests & Public-Repo Safety Before Committing**:
   - Run the PR's Bun verification command (e.g., `bun test` — runs 100% in-process without binding TCP ports).
   - Commit via the fixed-prefix helper [worktree-commit.sh](./scripts/worktree-commit.sh) with explicit file paths (`./.agents/skills/git-pr-workflow/scripts/worktree-commit.sh <branch> -m "<message>" -- <paths...>`), which locks git identity, refuses blind staging (`.`/`-A`/`--all`), runs [check-public-safety.sh](./scripts/check-public-safety.sh), and commits without needing `&&` chains.
4. **Commit & Push as `edwardkcyu`**:
   - Commit with conventional messages (`feat(cli): ...`, `docs: ...`).
   - Push via the fixed-prefix helper [worktree-push.sh](./scripts/worktree-push.sh) (`./.agents/skills/git-pr-workflow/scripts/worktree-push.sh <branch>`).
5. **Create / Inspect PRs via `edwardkcyu` Token**:
   - **Auto-Open PR on Completion**: Once local verification passes on a feature or spec worktree, proceed directly to committing, pushing, and opening the PR without asking for confirmation first (unless the user explicitly opts out). Always stop before merging for final human review.
   - Use [gh-edwardkcyu.sh](./scripts/gh-edwardkcyu.sh) to open PRs with a structured Markdown description following [`.github/pull_request_template.md`](../../../.github/pull_request_template.md) (`## Summary`, `### Changes` grouped by package/file/symbol, and `### Verification` with exact command outputs + runtime verification status): write the description to a temporary/scratch file and pass `--body-file <path>` (avoid bare `--fill` or single-line inline `--body "..."` summaries).
   - Since the PR already marks its spec row `✅ Done` in [spec/README.md](../../../spec/README.md) and the active spec under `spec/`, merging the PR completes the tracker automatically with no post-merge housekeeping PR.
   - Do **not** automatically post `@coderabbitai review` on PR open or follow-up pushes (CodeRabbit's free tier is capped at 1 review/hour).
6. **Run Primary Local Multi-Agent PR Review & Monitor CI**:
   - Run the primary local PR review workflow in [pr-review](../pr-review/SKILL.md) (single blind `research` subagent for small low-risk PRs, or 3-specialist parallel `research` subagent fan-out for multi-package/large/high-risk PRs).
   - Address valid `P0`/`P1` findings within the **2-round auto-fix push budget**, post/update the structured review comment via `post-pr-review.sh`, and monitor GitHub Actions CI (`gh-edwardkcyu.sh pr checks <pr_number> --repo edwardkcyu/sf6-stats`, using `schedule` `DurationSeconds: 90` while pending).
   - [coderabbit-triage](../coderabbit-triage/SKILL.md) is **opt-in / manual-only**: only trigger or triage CodeRabbit when the user explicitly requests a one-off second opinion. Always stop for final human review before merging.
