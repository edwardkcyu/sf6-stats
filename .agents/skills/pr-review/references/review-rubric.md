# PR Review Rubric (`sf6-stats`)

## Severity Definitions

- **`P0 (Blocker)`**:
  - Public-repo privacy or secret leak (Capcom cookies/tokens, `.env*`, work emails, `data/sf6_stats.db*`, `data/inbox/`, `data/private/` personal notes).
  - Failing `bun run typecheck` or `bun test`.
  - Violating SF6 domain invariants: non-idempotent `replay_id` writes, computing `mr_delta` across `phase_id` boundaries, or headless anti-bot/CAPTCHA scraping.
- **`P1 (Major)`**:
  - Missing deliverable or broken acceptance criterion from the matching spec in `spec/` (`spec/README.md` / `spec/PLAN.md`).
  - SQLite queries causing full-table `SCAN matches` instead of indexed `SEARCH` at 100k scale.
  - Introducing banned dependencies/tools (`npm`, `pnpm`, `yarn`, `better-sqlite3`, `express`).
  - Broken shell script permissions/syntax or missing boundary tests.
- **`P2 (Minor / Nit)`**:
  - Type narrowing opportunities, naming clarity, docstrings, or minor scope drift beyond the target PR.

## Required Markdown Output Template

Return the report in this exact format (keep the HTML marker on line 1 so `post-pr-review.sh` updates the existing comment cleanly on re-runs). Only mark `- [x] Typecheck & unit tests verified` when `bun run typecheck` and `bun test` were executed on the reviewed commit; otherwise leave it `- [ ]` and note `(not run)`:

```markdown
<!-- sf6-antigravity-pr-review -->
## 🤖 Antigravity Blind Subagent Review

- **Reviewed Commit**: `<short-sha>`
- **Verdict**: `✅ READY TO MERGE` (or `❌ CHANGES REQUESTED`)

### Checklist
- [x] `AGENTS.md` compliance (`edwardkcyu` identity, Bun-only stack, SF6 invariants)
- [x] Public-repo safety (no secrets, cookies, local DBs, or private notes)
- [x] `spec/` PR scope & deliverables verified
- [x] Typecheck & unit tests verified

### Findings
- No `P0`/`P1` issues found. (Or list `[P0|P1|P2] path/to/file#L10 — description and suggested fix`)
```
