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
2. **Create a Focused Branch Aligned to `spec/PLAN.md`**:
   Pick the next PR from `spec/PLAN.md` Section 9 (e.g., `git checkout -b pr-01-bun-bootstrap`) and keep the diff tightly scoped (~150–400 LOC).
3. **Verify Tests & Public-Repo Safety Before Committing**:
   - Run the PR's Bun verification command (e.g., `bun test`).
   - Stage changes and run [check-public-safety.sh](./scripts/check-public-safety.sh) to block work emails, tokens, local SQLite DBs, or `data/private/` files from entering public history.
4. **Commit & Push as `edwardkcyu`**:
   - Commit with conventional messages (`feat(cli): ...`, `docs: ...`).
   - Push via SSH (`git push -u origin <branch>`).
5. **Create / Inspect PRs via `edwardkcyu` Token**:
   Use [gh-edwardkcyu.sh](./scripts/gh-edwardkcyu.sh) (e.g., `./.agents/skills/git-pr-workflow/scripts/gh-edwardkcyu.sh pr create --fill`).
6. **Run AI PR Reviews & Triage**:
   - Run the blind subagent review workflow in [pr-review](../pr-review/SKILL.md) to post a structured `P0`/`P1`/`P2` review onto the PR.
   - Check and triage any external CodeRabbit bot feedback using [coderabbit-triage](../coderabbit-triage/SKILL.md).
