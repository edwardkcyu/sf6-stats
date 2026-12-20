# AI Workflow, Alignment & Self-Verification — Design, Spec & Implementation Plan

> **Spec Status**: ✅ Done  
> **Spec Progress**: 3 / 3 PRs merged (PR A–C done) · Last updated: 2026-12-20  
> **Spec Index**: [spec/README.md](./README.md) · **Related Specs**: [PLAN.md](./PLAN.md), [AUTOMATED_SYNC_PLAN.md](./AUTOMATED_SYNC_PLAN.md), [WORKER_CACHE_AND_D1_OPTIMIZATION_PLAN.md](./WORKER_CACHE_AND_D1_OPTIMIZATION_PLAN.md)

---

## 1. Problem Statement, Baseline Audit & Goals

Lauren Tan (`@poteto`)'s `pstack` toolkit and *"All Code Is Slop (Except Mine)"* presentation highlight a core bottleneck in AI-assisted engineering: **code generation is cheap, while intent clarity, deterministic guardrails, and runtime verification are hard.**

### Existing Strengths in `sf6-stats`

The repository already applies parts of the Inverse Trust Pyramid well:

- **Regression-to-test encoding**: [`packages/web/test/bundle-csp.test.ts`](../packages/web/test/bundle-csp.test.ts) deterministically blocks `@sf6-stats/shared` barrel imports and `eval` / `new Function` / Zod JIT eval probes from entering the web bundle.
- **Query-plan assertions**: [`packages/worker/test/queries.test.ts`](../packages/worker/test/queries.test.ts) runs `EXPLAIN QUERY PLAN` assertions to prevent full-table `matches` / `rating_snapshots` scans in D1.
- **Deterministic spec hygiene**: [`.agents/skills/spec-status/scripts/check-spec-status.ts`](../.agents/skills/spec-status/scripts/check-spec-status.ts) enforces `spec/README.md` and per-spec tracker synchronization in CI.
- **Unbiased automated review**: [`.agents/skills/pr-review/SKILL.md`](../.agents/skills/pr-review/SKILL.md) routes PRs through a blind read-only `research` subagent or a 3-specialist parallel `run_workflow` fan-out with strict signal discipline.

### Four Concrete Gaps Identified

1. **Runtime Self-Verification Gap**:
   - `packages/web` tests ([`daily-performance-ui.test.ts`](../packages/web/test/daily-performance-ui.test.ts), [`game-history-ui.test.ts`](../packages/web/test/game-history-ui.test.ts)) only cover pure helpers and `renderToStaticMarkup`. Nothing boots the built React SPA in a real browser to verify ECharts canvas rendering, click-to-filter day drill-downs, rival pinning, `pushState` URL round-trips, or runtime console/CSP errors.
   - `packages/worker` tests rely on an in-memory `bun:sqlite` shim ([`d1-adapter.ts`](../packages/worker/test/d1-adapter.ts)) instead of `workerd` (`wrangler dev --local`), so `wrangler.jsonc` `assets.run_worker_first`, `ASSETS.fetch` SPA fallback, `Cache-Tag` / `CDN-Cache-Control` / `Vary: Origin` headers, and `wrangler d1 migrations apply --local` are never exercised automatically.
   - No deterministic, zero-PII local D1 fixture seeder exists (only the 100k CLI benchmark seeder [`seed100k.ts`](../packages/cli/src/bench/seed100k.ts) and the JSONL archive backfill [`backfill.ts`](../packages/worker/src/scripts/backfill.ts)).
   - No project-local verification skill or feature map exists under `.agents/skills/`.
2. **Upstream Problem-Framing Gap**:
   - There is no `reframe` skill to inspect relevant repository files and upgrade vague feature descriptions into precise engineering and domain terminology before planning.
3. **Adversarial Spec Alignment Gap**:
   - [`.agents/skills/spec-authoring/SKILL.md`](../.agents/skills/spec-authoring/SKILL.md) jumps straight from reading `spec/README.md` to writing a spec file without an explicit design-tree interrogation step (`/grill-me`). In repo history, this allowed speculative surface area such as the unused `patchVersion` / patch filter that later had to be removed in PR `#55`.
4. **Inverse Trust Pyramid Gap**:
   - Several deterministic checks still live in prose or manual habit rather than automated gates:
     - `.git/hooks/` contains only `.sample` files, so [`check-public-safety.sh`](../.agents/skills/git-pr-workflow/scripts/check-public-safety.sh) is not enforced by a versioned pre-commit hook or by [`.github/workflows/ci.yml`](../.github/workflows/ci.yml).
     - `pr-review` LLM reviewers are asked to manually catch `node:*` / `bun:*` imports inside `packages/worker/src/**/*.ts`, cross-package import violations, and banned lockfiles or dependencies (`npm`, `pnpm`, `yarn`, `better-sqlite3`, `express`).
     - No fast linter runs in root `package.json` or `.github/workflows/ci.yml`.
     - `packages/web/src` currently contains **13 `useEffect(...)` calls** (5 in [`App.tsx`](../packages/web/src/App.tsx) coordinating fetches, debouncing, URL sync, and scroll; plus 3 in `EChart.tsx`, 3 in `SyncHeader.tsx`, and 2 in `GameHistory.tsx`).

### Measurable Goals

- **Guardrails**: Every commit and CI run deterministically enforces public-repo safety, `workerd` runtime import hygiene, pure Bun stack invariants, and fast linting (native `bun lint` in Bun 1.5.0).
- **Upstream Alignment**: Every new feature spec can flow through `reframe` -> `/grill-me` -> `spec-authoring` with recorded `## Decisions & Non-Goals`.
- **Self-Verification**: Agents can bootstrap a seeded, zero-PII local `wrangler dev --local` + D1 stack in one command sequence and capture real `workerd` HTTP + Chrome DevTools browser proof before requesting review.
- **Reviewer Focus**: Trim mechanical checks out of `review-rubric.md` once enforced in CI, freeing `pr-review` tokens for subtle SF6 domain logic, D1 performance, UX regressions, and spec adherence.

---

## 2. Architecture & End-to-End Workflow Pipeline

Every non-trivial feature moves through a single pipeline ordered from intent alignment at the left to deterministic and runtime proof before human merge:

```mermaid
flowchart LR
  Idea["Rough Idea"] --> Reframe["reframe (domain terms)"]
  Reframe --> Grill["/grill-me (design tree)"]
  Grill --> Spec["spec-authoring (Decisions & Non-Goals)"]
  Spec --> Build["Worktree Build + Trust Pyramid Guardrails"]
  Build --> Verify["verify-sf6-stats (wrangler dev + seeded D1 + Chrome DevTools)"]
  Verify --> Review["pr-review + CI"]
  Review --> Merge["Human Merge"]
```

### Inverse Trust Pyramid Layering

1. **Bottom (Widest, Deterministic)**: Git pre-commit hook (`.githooks/pre-commit`), CI safety scan (`check-public-safety.sh --ci`), zero-dependency Bun invariant tests (`workerd-invariants.test.ts`, `stack-invariants.test.ts`), `EXPLAIN QUERY PLAN` tests, `bundle-csp.test.ts`, native `bun lint`, `bun run typecheck`, and `check-spec-status.sh --ci`.
2. **Middle (Runtime Proof)**: `verify-sf6-stats` skill backed by `seed-local.ts` (zero-PII local D1 fixtures), `wrangler dev --local` (`workerd` + Static Assets), HTTP/auth/cache assertions, Chrome DevTools MCP DOM/canvas/console checks, and feature maps.
3. **Top (Narrowest, Human Judgment)**: Concise `AGENTS.md`, `spec-authoring` Step 0 (`/grill-me`), `reframe`, and `pr-review` rubric focused strictly on correctness, domain semantics, UX, and architecture.

---

## 3. Decisions & Non-Goals

### Decisions

- **Versioned `.githooks/pre-commit` with `core.hooksPath`**: Wire `git config --local core.hooksPath .githooks` inside [`ensure-git-identity.sh`](../.agents/skills/git-pr-workflow/scripts/ensure-git-identity.sh) instead of adding `husky` or `lefthook`.
- **Zero-dependency Bun invariant tests + native `bun lint` (Bun 1.5.0)**: Encode `workerd` import rules, banned lockfiles/dependencies, and cross-package boundaries as native `bun test` suites; upgrade to Bun `1.5.0` and configure native `bun lint` via `bunfig.toml` with zero external linter dependencies so existing `useEffect` calls do not block PR A while preventing new lint regressions.
- **Deterministic zero-PII local D1 seeder**: Add `packages/worker/src/scripts/seed-local.ts` using synthetic matches and rating snapshots rather than real `data/` match archives.
- **Chrome DevTools MCP against `wrangler dev --local`**: Reuse the already-available `chrome-devtools` skill against the real local Worker serving `packages/web/dist` via `ASSETS`, avoiding heavy Playwright/Chromium binaries in CI.

### Non-Goals

- No production D1 schema migrations or Buckler capture protocol changes.
- No headless Buckler login scraping or anti-bot/CAPTCHA bypasses.
- No auto-merging PRs (always stop before merge for final human review).
- No wholesale rewrite of the 13 existing `useEffect(...)` calls in PR A (keep PR A focused on guardrails; any `App.tsx` effect refactor belongs in a separate scoped PR).

---

## 4. Detailed Technical Specification

### PR A — Trust Pyramid Guardrails

**Title**: `chore(guardrails): enforce pre-commit safety, CI privacy scan, linter, and architecture invariant tests`

1. **`.githooks/pre-commit`**:
   - Resolve the active checkout root with `git rev-parse --show-toplevel` so the hook works inside both the main checkout and `.worktrees/<branch>`.
   - Invoke `"$REPO_ROOT/.agents/skills/git-pr-workflow/scripts/check-public-safety.sh"`.
2. **`.agents/skills/git-pr-workflow/scripts/ensure-git-identity.sh`**:
   - Add `git config --local core.hooksPath .githooks` so every local setup and `create-worktree.sh` invocation activates the versioned pre-commit hook automatically.
3. **`.agents/skills/git-pr-workflow/scripts/check-public-safety.sh` (`--ci` mode)**:
   - Support an optional `--ci` flag that skips the local git identity check (CI checkouts do not set local `user.name` / `user.email`) and scans tracked files plus `git diff` against the base ref (falling back cleanly to scanning tracked files on `push` to `main`) for forbidden paths and secret/work-email patterns.
   - Add a `Verify public-repo safety` step in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml).
4. **Architecture & Stack Invariant Tests**:
   - **`packages/worker/test/workerd-invariants.test.ts`**: Scan `packages/worker/src/**/*.ts` (excluding `packages/worker/src/scripts/**`) and fail if any file imports `node:*` or `bun:*` modules.
   - **`packages/cli/test/stack-invariants.test.ts`**:
     - Assert none of `package-lock.json`, `pnpm-lock.yaml`, or `yarn.lock` exist in the repository root or workspaces.
     - Assert no workspace `package.json` depends on `better-sqlite3` or `express`.
     - Assert `packages/web/src` and `packages/extension/src` never import `@sf6-stats/cli` or `@sf6-stats/worker`.
5. **Fast Native Linter (`bun lint`, Bun 1.5.0)**:
   - Upgrade Bun to `1.5.0` (`@types/bun` and `bun-version` in CI/deploy workflows), configure minimal `ignorePatterns` in root `bunfig.toml`, add `"lint": "bun lint --no-script"` to root `package.json`, and run `bun run lint` in `.github/workflows/ci.yml`.
6. **Rubric Tightening**:
   - Update [`.agents/skills/pr-review/references/review-rubric.md`](../.agents/skills/pr-review/references/review-rubric.md) to mark which mechanical checks are now CI-enforced by `check-public-safety.sh --ci`, invariant tests, and `bun lint`, keeping reviewer attention on subtle domain logic, D1 efficiency, and security semantics.

### PR B — Upstream Alignment Skills (`reframe` + `grill-me`)

**Title**: `docs(skills): add reframe skill and wire grill-me into spec-authoring`

1. **`.agents/skills/reframe/SKILL.md`**:
   - Instructs the agent to read relevant `packages/` and `spec/` files first (never frame purely in the abstract).
   - Surfaces **8–12 ranked domain and systems terms** (drawing from adjacent fields relevant to `sf6-stats`: e.g., Elo / Wilson intervals / Empirical Bayes shrinkage, SQLite/D1 covering indexes and keyset pagination, Cloudflare surrogate-key caching, React URL-as-source-of-truth and abortable query state).
   - Explains in one line per term **how that concept changes what gets built** in `sf6-stats`.
   - Outputs a rewritten, high-density prompt ready to pass straight into `/grill-me` or `spec-authoring`.
2. **`.agents/skills/spec-authoring/SKILL.md`**:
   - Insert **Step 0 — Design-Tree Grill (`/grill-me`)** before creating any new spec (unless explicitly waived by the user).
   - Include an `sf6-stats`-specific interrogation checklist:
     - Is every proposed field, filter, or API parameter needed now (or speculative YAGNI)?
     - What is the D1 free-tier read/write budget and `Cache-Tag` invalidation impact?
     - How does the design behave across `phase_id` resets, LP vs. MR mixed scopes, and browser-local vs. UTC day boundaries?
     - What is the concrete runtime verification proof, and which feature map file gets added or updated?
3. **`.agents/skills/spec-authoring/resources/spec-template.md`**:
   - Add `## Decisions & Non-Goals` and `### Runtime Verification Plan` sections so resolved grilling decisions persist cleanly for execution and review agents.

### PR C — Runtime Self-Verification Skill, Synthetic Local D1 Seeder & Feature Maps

**Title**: `feat(verify): add local D1 fixture seeder, verify-sf6-stats skill, and feature maps`

1. **Deterministic Local D1 Fixture Seeder**:
   - Create `packages/worker/src/scripts/seed-local.ts` and `"seed:local"` in `packages/worker/package.json`.
   - Deterministically seeds zero-PII synthetic matches and rating snapshots into local D1 (`--local`) covering:
     - A **Phase 13 -> Phase 14** reset boundary (so `mr_delta` never leaks across `phase_id`).
     - Both **MR** and **LP** matches (to verify mixed-scope guards).
     - Recurring rivals (including alias snapshot history for H2H badges and rival pinning).
     - A tail `rating_snapshots` entry settling the newest match's MR.
     - Matches on the current/recent local calendar day (so Daily Performance and the Today KPI card render non-empty data).
   - Strictly idempotent on repeated runs via `replay_id` `PRIMARY KEY` (`INSERT OR IGNORE`).
   - Covered by `packages/worker/test/seed-local.test.ts` validating idempotency, zero PII, phase/MR/LP coverage, and compatibility with `0001_init.sql` + `0002_read_stats.sql` triggers.
2. **`.agents/skills/verify-sf6-stats/SKILL.md`**:
   - **Doctor / Bootstrap**: `bun run --cwd packages/worker migrate:local`, `bun run --cwd packages/worker seed:local`, `bun run build:web`, provision a synthetic `INGEST_TOKEN` in an uncommitted local `packages/worker/.dev.vars` file (never committed or reused from production), and start `wrangler dev --local` (serving both `/api/*` and built `packages/web/dist` via `ASSETS`).
   - **Live `workerd` API Matrix**: Verify `/api/health`, `/api/trajectory`, `/api/history`, `/api/ingest` Bearer auth rejection & success, CORS `Origin` handling, idempotent duplicate `replay_id` ingest, and `Cache-Tag` / `CDN-Cache-Control` / `Vary: Origin` response headers.
   - **Chrome DevTools MCP Browser Flow**: Verify zero console/page/network errors, ECharts canvas rendering (`MrTrajectory`, `DailyPerformance`), click-to-filter day drill-down, rival pin + `?rival=&day=` URL round-trip, and responsive viewport layout (no horizontal overflow).
   - **Cleanup & Proof Block**: Clean shutdown of temporary `wrangler dev` daemon and a copy-ready `Verification Evidence` Markdown block for PR descriptions / review reports.
3. **Feature Maps (`.agents/skills/verify-sf6-stats/features/`)**:
   - `README.md` — Index of surfaces, entry points, and shared gotchas.
   - `dashboard-filters.md` — Character, phase, control-type, and local-timezone date-range filters.
   - `daily-performance.md` — Today KPI card, ECharts bar/rolling-average render, and click-to-filter day drill-down.
   - `game-history-rivals.md` — Pagination, debounced search, rival pin banner, Buckler profile links, and `?rival=&day=` URL restore.
   - `worker-api-cache.md` — Real `workerd` headers, `/api/ingest` Bearer auth, CORS, idempotent duplicate `replay_id`, and cache-tag purge behavior.
4. **Integration with `pr-review` & `AGENTS.md`**:
   - Update `.agents/skills/pr-review/SKILL.md`, `.agents/skills/pr-review/references/review-rubric.md`, and [`AGENTS.md`](../AGENTS.md) to reference `reframe`, `/grill-me`, and `verify-sf6-stats`.
   - Add `- [x] Runtime verification evidence captured (for web/worker PRs)` to the review checklist in `review-rubric.md`.

---

## 5. Domain, Privacy & Stack Invariants

- **Public-Repo Privacy**: Zero secrets, cookies, `INGEST_TOKEN`, `.env*`, `.dev.vars*`, `.wrangler/`, `data/`, or local `.db*` files committed or logged. The PR C seeder uses strictly synthetic, zero-PII records.
- **Pure Bun & `workerd` Stack**: Uses Bun 1.5.0 built-ins exclusively (`bun:sqlite`, `bun test`, `bun build`, `bun check`, `bun lint`, `bun.lock`); no `npm`, `pnpm`, `yarn`, `better-sqlite3`, `express`, `husky`, `lefthook`, or external linter packages. `packages/worker/src/**` (excluding `src/scripts/**`) remains strictly Web Standard `workerd` APIs.
- **SF6 Domain Rules**: `replay_id` `PRIMARY KEY` idempotency, intra-`phase_id` `mr_delta` isolation, LP vs. MR separation, and user-authenticated Buckler capture remain untouched and are explicitly covered by PR C's synthetic fixture scenarios.

---

## 6. Package-by-Package File Changes

- **`.githooks/`**: `pre-commit` (PR A).
- **`.github/workflows/`**: `ci.yml` — add `check-public-safety.sh --ci` and `bun run lint` steps (PR A).
- **Root**: `package.json`, `bun.lock`, `bunfig.toml` (PR A); `AGENTS.md` (PR C).
- **`packages/worker/`**: `test/workerd-invariants.test.ts` (PR A); `src/scripts/seed-local.ts`, `test/seed-local.test.ts`, `package.json` (PR C).
- **`packages/cli/`**: `test/stack-invariants.test.ts` (PR A).
- **`.agents/skills/git-pr-workflow/scripts/`**: `ensure-git-identity.sh`, `check-public-safety.sh`, `check-public-safety.ts` (PR A).
- **`.agents/skills/reframe/`**: `SKILL.md` (PR B).
- **`.agents/skills/spec-authoring/`**: `SKILL.md`, `resources/spec-template.md` (PR B).
- **`.agents/skills/verify-sf6-stats/`**: `SKILL.md`, `features/{README,dashboard-filters,daily-performance,game-history-rivals,worker-api-cache}.md` (PR C).
- **`.agents/skills/pr-review/`**: `references/review-rubric.md` (PR A & PR C); `SKILL.md` (PR C).
- **`spec/`**: `AI_WORKFLOW_VERIFICATION_PLAN.md`, `README.md`.

---

## 7. Phased PR Breakdown & Verification Plan

### Implementation Progress Tracker

| PR | Scope | Title | Status | Branch / PR | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| PR A | Guardrails + CI + Tests | `chore(guardrails): enforce pre-commit safety, CI privacy scan, linter, and architecture invariant tests` | ✅ Done | `pr-a-trust-pyramid-guardrails` | Upgraded to Bun 1.5.0 with native `bun lint` (`bunfig.toml`), added `.githooks/pre-commit`, `check-public-safety.sh` → `check-public-safety.ts` (`--ci`), `workerd`/stack invariant tests (plus removed unused `BucklerAuthError` import in `worker-core.ts`), and tightened `review-rubric.md`. |
| PR B | Skills (`reframe` + `spec-authoring`) | `docs(skills): add reframe skill and wire grill-me into spec-authoring` | ✅ Done | `pr-b-upstream-alignment-skills` | Added `.agents/skills/reframe/SKILL.md`, wired Step 0 (`/grill-me`) into `spec-authoring/SKILL.md`, and added `Decisions & Non-Goals` + `Runtime Verification Plan` sections to `spec-template.md`. |
| PR C | Worker Seed + `verify-sf6-stats` + Feature Maps | `feat(verify): add local D1 fixture seeder, verify-sf6-stats skill, and feature maps` | ✅ Done | `pr-c-runtime-self-verification` | Added zero-PII idempotent `seed-local.ts` (`seed:local` script + `seed-local.test.ts`), `.agents/skills/verify-sf6-stats/SKILL.md` with 5 feature maps, and integrated `reframe` / `/grill-me` / `verify-sf6-stats` into `pr-review` and `AGENTS.md`. |

### PR Scope Breakdown

1. **PR A — `chore(guardrails): enforce pre-commit safety, CI privacy scan, linter, and architecture invariant tests`**
   - Acceptance criteria:
     - `.githooks/pre-commit` executes cleanly inside both the main checkout and git worktrees, and `ensure-git-identity.sh` configures `core.hooksPath .githooks`.
     - `check-public-safety.sh --ci` passes in GitHub Actions without needing local git identity config.
     - `workerd-invariants.test.ts` and `stack-invariants.test.ts` fail on deliberate boundary violations and pass on `main`.
     - `bun run lint` (native `bun lint` in Bun 1.5.0) passes cleanly in CI without requiring a refactor of existing `useEffect` calls.
     - `review-rubric.md` reflects which mechanical checks are now CI-enforced.
2. **PR B — `docs(skills): add reframe skill and wire grill-me into spec-authoring`**
   - Acceptance criteria:
     - `.agents/skills/reframe/SKILL.md` provides a repo-grounded prompt-upgrading protocol returning 8–12 ranked terms, design implications, and a rewritten prompt.
     - `.agents/skills/spec-authoring/SKILL.md` includes Step 0 (`/grill-me` design-tree interrogation with `sf6-stats`-specific checks).
     - `spec-template.md` includes `## Decisions & Non-Goals` and `### Runtime Verification Plan`.
3. **PR C — `feat(verify): add local D1 fixture seeder, verify-sf6-stats skill, and feature maps`**
   - Acceptance criteria:
     - `seed-local.ts` seeds deterministic, zero-PII synthetic data into local D1 covering Phase 13 -> 14 reset, MR + LP matches, recurring rivals, tail rating snapshot, and recent/today matches; running it twice is idempotent.
     - `verify-sf6-stats` skill documents exact bootstrap, `workerd` API checks, Chrome DevTools MCP browser checks, cleanup, and `Verification Evidence` output.
     - All 4 feature map docs + index exist under `.agents/skills/verify-sf6-stats/features/`.
     - `pr-review` rubric/skill and `AGENTS.md` integrate `reframe`, `/grill-me`, and `verify-sf6-stats`.

### Verification Commands

```bash
bun run typecheck
bun test
./.agents/skills/spec-status/scripts/check-spec-status.sh --ci
./.agents/skills/git-pr-workflow/scripts/check-public-safety.sh
```
