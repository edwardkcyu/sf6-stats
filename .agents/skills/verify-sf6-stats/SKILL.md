---
name: verify-sf6-stats
description: >-
  Use this skill to run end-to-end local runtime verification of sf6-stats
  against a seeded zero-PII local D1 database, real workerd (wrangler dev
  --local), HTTP/auth/cache assertions, and Chrome DevTools MCP browser checks
  before opening or approving worker/web PRs.
---

# Runtime Self-Verification (`sf6-stats`)

Verify `packages/worker` and `packages/web` changes against a real local `workerd` runtime (`wrangler dev --local`), migrated and seeded local D1, Workers Static Assets (`packages/web/dist`), and a live browser via the `chrome-devtools` skill before requesting review.

Feature-specific flows and assertions live under [features/README.md](./features/README.md).

## 1. Doctor & Local Stack Bootstrap

> **One-command non-interactive D1 check**: To apply migrations, run `seed:local` twice for idempotency, inspect row counts, and clean up temporary `.wrangler/` state in a single fixed-prefix call, run:
> ```bash
> ./.agents/skills/verify-sf6-stats/scripts/verify-local-d1.sh [branch] [--keep-state]
> ```

1. **Apply local D1 migrations**:
   ```bash
   bun run --cwd packages/worker migrate:local
   ```
2. **Seed deterministic zero-PII synthetic data** (idempotent; safe to re-run):
   ```bash
   bun run --cwd packages/worker seed:local
   ```
   *(To inspect or validate without executing Wrangler: `bun run --cwd packages/worker seed:local -- --dry-run` or `-- --sql-only`.)*
3. **Build the web SPA served via `ASSETS`**:
   ```bash
   bun run build:web
   ```
4. **Provision a synthetic local-only `INGEST_TOKEN`**:
   Create an uncommitted `packages/worker/.dev.vars` containing a throwaway local value:
   ```dotenv
   INGEST_TOKEN=local-verify-only-token
   ```
   > **Privacy invariant**: Never commit `.dev.vars`, and never copy or reuse production `INGEST_TOKEN` values or Capcom ID cookies/sessions.
5. **Check port & start `wrangler dev --local` daemon**:
   - Check for existing listeners: `lsof -ti :8787` (stop stale local instances before starting).
   - Start `bun run --cwd packages/worker dev -- --local --port 8787` as a background daemon (`IsDaemon: true`). Wait until `GET http://127.0.0.1:8787/api/health` responds `200`.
   - *Sandbox note*: Try running `wrangler` sandboxed first. Only if it fails with sandbox permission errors (`EPERM`), re-run just the `wrangler` command with `BypassSandbox: true`.

## 2. Live `workerd` API Matrix

Follow [features/worker-api-cache.md](./features/worker-api-cache.md) to verify the real `workerd` HTTP contract:

- **Public reads (`200`)**: `GET /api/health`, `GET /api/trajectory`, `GET /api/history` return non-empty JSON with:
  - `Cache-Control: public, max-age=0, must-revalidate`
  - `CDN-Cache-Control: public, max-age=3600`
  - `Cache-Tag: sf6-read, sf6-<endpoint>`
  - `Vary: Origin`
  - `X-Content-Type-Options: nosniff`
- **SPA asset fallback (`200`)**: `GET /` and `GET /?rival=900000001` return `text/html` served via `ASSETS` (`wrangler.jsonc` `run_worker_first: ["/api/*"]`).
- **Auth & CORS guards on `POST /api/ingest`**:
  - Missing `Authorization` header -> `401`.
  - Wrong Bearer token -> `401`.
  - Untrusted `Origin: https://evil.example` -> `403`.
- **Idempotent ingest (`200`)**:
  - `POST /api/ingest` with `Authorization: Bearer local-verify-only-token` and a synthetic `SEED_VERIFY_PROBE_1` replay -> `insertedCount: 1, duplicateCount: 0`.
  - Retry the exact same payload -> `insertedCount: 0, duplicateCount: 1`.
- *Edge cache note*: `wrangler dev --local` does not invoke production zone edge `ctx.cache.purge`. Pair live header verification with the purge unit tests in `packages/worker/test/worker.test.ts` and `packages/worker/test/backfill.test.ts`.

## 3. Chrome DevTools MCP Browser Flow

Use the `chrome-devtools` skill against `http://127.0.0.1:8787/`:

1. **Baseline health**: Confirm `0` console errors, `0` uncaught exceptions, `0` failed network requests (`>= 400`), and `0` CSP violations.
2. **ECharts canvas render**: Confirm non-zero `<canvas>` bounding boxes in both `MR / LP Score Trajectory` and `Daily Performance`.
3. **Exercise affected feature maps**:
   - [dashboard-filters.md](./features/dashboard-filters.md) — Character (`ryu`/`ken`/`all`), Phase (`14`/`13`/`all`), Opponent Control (`all`/`classic`/`modern`), local `From`/`To` dates, and `Reset Filters`.
   - [daily-performance.md](./features/daily-performance.md) — `Today` KPI card, metric toggles (`Net MR`, `Perf Rating`, `Elo Edge`), `7-day avg`, click-to-filter day drill-down, and LP-only view (`char=ken`).
   - [corner-pressure.md](./features/corner-pressure.md) — `Corner Pressure` KPI card + click-to-scroll, `Profile-wide · Last 100 matches (all modes)` badge, 5 summary pills, dual-line ECharts trend, FilterBar `char`/`control` isolation, and 0/1-snapshot states.
   - [game-history-rivals.md](./features/game-history-rivals.md) — Debounced search, result filter, `Recurring rivals (2+)`, `Rows`, sort headers, pagination (`totalPages >= 2`), rival pin banner + alias badge (`BOT_KEN_ALPHA` -> `BOT_KEN_PRIME`), Buckler profile links, replay copy button, and `?rival=&day=` URL round-trip on reload.
4. **Responsive viewports**: Check both mobile (`390x844`) and desktop (`1280x800`) viewports for zero horizontal overflow (`document.documentElement.scrollWidth <= window.innerWidth`).

## 4. Cleanup

1. Stop the temporary `wrangler dev` daemon (`manage_task` `kill`).
2. Remove temporary `packages/worker/.dev.vars` (or confirm it remains untracked and gitignored).
3. Run `git status` and confirm zero untracked runtime files (`.dev.vars`, `.wrangler/`, `*.db*`) are staged or modified.

## 5. Verification Evidence Block (Copy-Ready)

Paste this block into the PR description or `pr-review` comment after running checks:

```markdown
### Verification Evidence
- **Seed & Migrate**: `migrate:local` + `seed:local` (idempotent on re-run) — <pass/fail/skipped>
- **Live `workerd` API**: `/api/health`, `/api/trajectory`, `/api/history` headers + `/api/ingest` auth/CORS/idempotency — <pass/fail/skipped>
- **Browser (Chrome DevTools MCP)**: `0` console/network/CSP errors, ECharts canvases rendered, <feature maps exercised> — <pass/fail/skipped>
- **Responsive Overflow**: `390x844` & `1280x800` `scrollWidth <= innerWidth` — <pass/fail/skipped>
- **Cleanup**: `wrangler dev` stopped, temp `.dev.vars` removed — <pass/fail/skipped>
```
