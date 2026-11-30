---
name: coderabbit-triage
description: >-
  Use this skill when checking, triaging, addressing, or replying to CodeRabbit
  AI review comments on pull requests in edwardkcyu/sf6-stats.
---

# CodeRabbit PR Triage (`edwardkcyu/sf6-stats`)

Fetch, evaluate, and respond to CodeRabbit (`coderabbitai[bot]`) review feedback while enforcing `AGENTS.md` and `spec/PLAN.md` constraints.

## Steps

1. **Fetch CodeRabbit Status & Comments**:
   Run [fetch-coderabbit-reviews.sh](./scripts/fetch-coderabbit-reviews.sh) (`./.agents/skills/coderabbit-triage/scripts/fetch-coderabbit-reviews.sh <pr_number>`).
   *(If CodeRabbit has not run on an existing PR yet, trigger it via `./.agents/skills/git-pr-workflow/scripts/gh-edwardkcyu.sh pr comment <pr_number> --repo edwardkcyu/sf6-stats --body "@coderabbitai review"`.)*
2. **Triage Against Project Invariants**:
   - **Accept & Fix**: Real bugs, edge cases, type safety issues, shell quoting/safety improvements, or public-repo privacy catches. Fix in the PR worktree and add/update `bun test` coverage.
   - **Decline with Rationale**: Suggestions that introduce `npm`/`pnpm`/`better-sqlite3`/`express`, violate `replay_id` idempotency, or compute `mr_delta` across SF6 `phase_id` boundaries.
3. **Verify, Push & Reply**:
   Run `bun run typecheck && bun test` and `./.agents/skills/git-pr-workflow/scripts/check-public-safety.sh`, commit and push fixes as `edwardkcyu`, and reply to CodeRabbit comments or summarize addressed vs. declined items.
