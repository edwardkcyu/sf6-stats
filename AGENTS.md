# Workspace Rules (`sf6-stats`)

## 1. Mandatory Git & GitHub Account (`edwardkcyu`)
- Always commit and push in this repository as **`edwardkcyu <edwardkcyu@gmail.com>`** using SSH key `~/.ssh/github_edwardkcyu`.
- Never use or commit the machine's global work email, and **never run `gh auth switch`** globally (it affects other workspaces).
- `main` is a **protected branch** (requires pull requests and 2 required status checks); never push directly to `main`.
- For any `gh` CLI operation in this repo, run `./.agents/skills/git-pr-workflow/scripts/gh-edwardkcyu.sh <args>`.
- Before every commit, ensure local git config is locked (`./.agents/skills/git-pr-workflow/scripts/ensure-git-identity.sh`) and run `./.agents/skills/git-pr-workflow/scripts/check-public-safety.sh`.
- Create feature worktrees via `./.agents/skills/git-pr-workflow/scripts/create-worktree.sh <branch> [base-ref]` (or `bun run worktree:create -- <branch> [base-ref]`) to lock git identity, create `.worktrees/<branch>`, and install workspace dependencies; stage explicit paths (avoid blind `git add -A`) before committing.
- Prefer fixed-prefix helper scripts (`./.agents/skills/git-pr-workflow/scripts/worktree-commit.sh <branch> -m "<msg>" -- <files...>`, `./.agents/skills/git-pr-workflow/scripts/worktree-push.sh <branch>`, and `./.agents/skills/verify-sf6-stats/scripts/verify-local-d1.sh [--keep-state] [branch]`) and invoke single, unchained commands (avoid `&&` chains or branch-specific `cd` / `--cwd` prefixes) whenever running commands outside the sandbox so persisted prefix approvals match across PRs.
- Once worktree changes are implemented and local verification passes, proceed directly to committing, pushing, opening the PR via `gh-edwardkcyu.sh`, running the primary local blind/multi-agent PR review (`.agents/skills/pr-review/SKILL.md`), posting the report via `post-pr-review.sh`, and monitoring GitHub Actions CI until green (using `schedule` with `DurationSeconds: 90` when CI is still pending) without pausing to ask first (unless the user explicitly opts out); always stop before merging for final human review.
- **Local multi-agent `pr-review` (`.agents/skills/pr-review/SKILL.md`) is the primary automated PR reviewer.** Do **not** automatically post `@coderabbitai review` on PR open or follow-up pushes (CodeRabbit's free tier is capped at 1 review/hour). Only trigger or triage CodeRabbit via `.agents/skills/coderabbit-triage/SKILL.md` when the user explicitly requests an optional one-off second opinion.

## 2. Public Repository Privacy Invariants (`edwardkcyu/sf6-stats`)
- This is a **Public GitHub repository** (`https://github.com/edwardkcyu/sf6-stats`). Treat every committed file as world-readable.
- **Never commit**: Capcom ID cookies/session tokens, `INGEST_TOKEN`, `.env*` / `.dev.vars*` files, `.wrangler/`, or `data/` (local backups, SQLite `.db*` files, `inbox/`, or `private/` personal rival/tilt notes).
- Live match telemetry is stored in Cloudflare D1 (not committed to git), backed up automatically by D1 Time Travel. Optional offline SQL dumps exported via `bunx wrangler d1 export` stay gitignored under `data/` and must remain strictly free of personal `notes` or credentials.

## 3. Architecture, Stack & SF6 Domain Rules
- **Source of Truth**: Consult `spec/README.md` (the Spec Index & status registry) alongside `spec/PLAN.md` and active feature specs under `spec/`. Every spec under `spec/` must maintain standardized status tracking validated by `./.agents/skills/spec-status/scripts/check-spec-status.sh`.
- **Alignment & Runtime Verification Pipeline**: Route rough feature ideas through `.agents/skills/reframe/SKILL.md` -> `/grill-me` -> `.agents/skills/spec-authoring/SKILL.md` (recording `## Decisions & Non-Goals`). Before reviewing `packages/worker` or `packages/web` PRs, run `.agents/skills/verify-sf6-stats/SKILL.md` (`migrate:local` + `seed:local` + `wrangler dev --local` + Chrome DevTools MCP checks) and include its `Verification Evidence` block.
- **Pure Bun Stack**: Use Bun built-ins exclusively — `bun:sqlite` (WAL mode), `Bun.serve()`, `Bun.file()` / `Bun.write()`, `bun test`, `bun build`, and `bun.lock`. Do not introduce `npm`, `pnpm`, `yarn`, `better-sqlite3`, or `express`.
- **Cloudflare Worker (`packages/worker`, `workerd` Scope)**: `packages/worker` targets Web Standard APIs (`workerd`) + Cloudflare D1 (`env.DB`) + Workers Static Assets (`wrangler.jsonc`) and reuses pure TS modules from `@sf6-stats/shared`. Managed via `bunx wrangler` (`wrangler deploy`, `wrangler d1 migrations apply`, `wrangler secret put INGEST_TOKEN`).
- **Target Profile**: CFN User Code `1155748759`, primary character `ryu` (`character_id: 1`).
- **Domain Invariants**:
  - Deduplicate idempotently using `replay_id` as `PRIMARY KEY`.
  - Compute `mr_delta` strictly within the same `phase_id` (never across 3-month Phase resets).
  - Never build headless credential scrapers or anti-bot/CAPTCHA bypasses against Buckler's Boot Camp; use the user-authenticated browser capture flow.
