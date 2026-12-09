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
   - Pick the next PR from [spec/README.md](../../../spec/README.md) and the active spec under `spec/`, and isolate work in a dedicated git worktree under `.worktrees/<branch>` using [create-worktree.sh](./scripts/create-worktree.sh) (e.g., `./.agents/skills/git-pr-workflow/scripts/create-worktree.sh pr-02-shared-schemas-elo main` or `bun run worktree:create -- pr-02-shared-schemas-elo main`). This locks git identity, creates `.worktrees/<branch>`, copies local test data declared in [`.worktreeinclude`](../../../.worktreeinclude) (`data/export/{matches.parquet,summary.json}`, `data/archive/*.jsonl`, `data/sf6_stats.db*`, `data/private/notes.json`), and installs workspace dependencies. Use `--sync-only <worktree-path>` to refresh local data in an existing worktree.
   - Keep the diff tightly scoped (~150–400 LOC) and mark the PR row `✅ Done` directly in the active spec and `spec/README.md` inside the PR itself using [spec-status](../spec-status/SKILL.md) (no PR number, merge SHA, or follow-up sync PR needed).
3. **Verify Tests & Public-Repo Safety Before Committing**:
   - Run the PR's Bun verification command (e.g., `bun test`).
   - Stage only intended code/doc files explicitly (`git add <paths>`) rather than blind `git add -A` so copied local `data/archive/*.jsonl` and `data/export/*` files are not unintentionally committed into code-only PRs, then run [check-public-safety.sh](./scripts/check-public-safety.sh) to block work emails, tokens, local SQLite DBs, or `data/private/` files from entering public history.
4. **Commit & Push as `edwardkcyu`**:
   - Commit with conventional messages (`feat(cli): ...`, `docs: ...`).
   - Push via SSH (`git push -u origin <branch>`).
5. **Create / Inspect PRs via `edwardkcyu` Token**:
   - Use [gh-edwardkcyu.sh](./scripts/gh-edwardkcyu.sh) (e.g., `./.agents/skills/git-pr-workflow/scripts/gh-edwardkcyu.sh pr create --fill`).
   - Since the PR already marks its spec row `✅ Done` in [spec/README.md](../../../spec/README.md) and the active spec under `spec/`, merging the PR completes the tracker automatically with no post-merge housekeeping PR.
   - **Mandatory Post-PR / Post-Push Timer**: Immediately after running `gh pr create` (or pushing new commits to an open PR), call Antigravity's `schedule` tool (`DurationSeconds: 90`) in the **same turn** before finishing so you reactively monitor CodeRabbit and CI via [coderabbit-triage](../coderabbit-triage/SKILL.md) (unless the user explicitly opts out).
6. **Run AI PR Reviews & Triage**:
   - Run the blind subagent review workflow in [pr-review](../pr-review/SKILL.md) **once** when opening the PR to post a structured `P0`/`P1`/`P2` review onto the PR (refresh at most once at the end only if triage fixes materially change runtime behavior or architecture).
   - Monitor CI + CodeRabbit via [coderabbit-triage](../coderabbit-triage/SKILL.md) using the `schedule` timer (`DurationSeconds: 90`), the severity gate, fix-on-fix rule, and hard **2-round auto-fix push budget**, then stop for final human review before merging.
7. **Data Sync PRs (`sf6 sync --push`)**:
   - Run `bun run sf6 sync --push` from `main` (or an active sync branch) to ingest `data/inbox/*.json`, rebuild/export `data/export/*`, create a `data-sync-<timestamp>` branch from `main`, push via SSH as `edwardkcyu`, and open/update a PR using `gh auth token --user edwardkcyu`.
   - Re-running `bun run sf6 sync --push` while on an existing `data-sync-*` branch commits new data updates to that branch and reuses its open PR. After the PR is merged, run `git checkout main && git pull`.
   - Optional flags: `--base <branch>` (default `main`), `--branch <name>` (custom PR head branch), `--dry-run` (preview allowlisted changes without branching/pushing), and `--direct` (unprotected branches only).
