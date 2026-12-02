---
name: git-pr-workflow
description: >-
  Use this skill when initializing git, creating feature branches, staging,
  committing, pushing, or opening pull requests in sf6-stats to enforce the
  edwardkcyu GitHub identity, public-repo safety checks, and PR #1-#12 scoping.
---

# Git & PR Workflow (`edwardkcyu/sf6-stats`)

Follow this runbook for all Git and GitHub operations in `sf6-stats`. Never alter global `~/.gitconfig` or run `gh auth switch`.

## Steps

1. **Lock Local Repository Identity**:
   Run [ensure-git-identity.sh](./scripts/ensure-git-identity.sh) so `.git/config` uses `edwardkcyu <edwardkcyu@gmail.com>`, SSH key `~/.ssh/github_edwardkcyu`, and `git@github.com:edwardkcyu/sf6-stats.git`.
2. **Create a Focused Branch or Worktree Aligned to `spec/PLAN.md`**:
   - Pick the next PR from `spec/PLAN.md` Section 9 and isolate work in a dedicated git worktree under `.worktrees/<branch>` so `main` stays clean (e.g., `git worktree add -b pr-02-shared-schemas-elo .worktrees/pr-02-shared-schemas-elo main`).
   - Keep the diff tightly scoped (~150–400 LOC) and mark the PR `🚧 In Progress` in `spec/PLAN.md` using [spec-status](../spec-status/SKILL.md).
3. **Verify Tests & Public-Repo Safety Before Committing**:
   - Run the PR's Bun verification command (e.g., `bun test`).
   - Stage changes and run [check-public-safety.sh](./scripts/check-public-safety.sh) to block work emails, tokens, local SQLite DBs, or `data/private/` files from entering public history.
4. **Commit & Push as `edwardkcyu`**:
   - Commit with conventional messages (`feat(cli): ...`, `docs: ...`).
   - Push via SSH (`git push -u origin <branch>`).
5. **Create / Inspect PRs via `edwardkcyu` Token**:
   - Use [gh-edwardkcyu.sh](./scripts/gh-edwardkcyu.sh) (e.g., `./.agents/skills/git-pr-workflow/scripts/gh-edwardkcyu.sh pr create --fill`).
   - Keep `spec/PLAN.md` synchronized using [spec-status](../spec-status/SKILL.md) (`👀 In Review` once opened, `✅ Done` with PR link and merge SHA once merged).
6. **Run AI PR Reviews & Triage**:
   - Run the blind subagent review workflow in [pr-review](../pr-review/SKILL.md) **once** when opening the PR to post a structured `P0`/`P1`/`P2` review onto the PR (refresh at most once at the end only if triage fixes materially change runtime behavior or architecture).
   - Monitor CI + CodeRabbit via [coderabbit-triage](../coderabbit-triage/SKILL.md) with the severity gate, fix-on-fix rule, and hard **2-round auto-fix push budget**, then stop for final human review before merging.
