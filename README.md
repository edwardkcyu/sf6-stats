# sf6-stats

Automated, `$0/month` **Street Fighter 6** Ranked match tracker and **Ryu** competitive analytics stack (CFN `1155748759`). Built on a pure **TypeScript + Bun** monorepo with a **Chrome MV3 Extension -> Cloudflare Worker (API + Static Assets) + D1 (SQLite)** pipeline, zero per-sync GitHub pushes, and a focused **Match History + MR/LP Score Chart** dashboard.

> The complete v1 local-first DuckDB-WASM stack (`v1.0.0`) is preserved at the [`v1.0.0`](https://github.com/edwardkcyu/sf6-stats/tree/v1.0.0) git tag.

## Quick Start

```bash
bun install
bun run typecheck
bun test
bun run build:extension
bun run build:web
```

## Architecture (v2)

1. **Chrome MV3 Extension (`packages/extension`)**: Uses Chrome's authenticated Buckler's Boot Camp session (`credentials: "include"` + `host_permissions`, no open Buckler tab required) with a 60-minute `chrome.alarms` heartbeat for daily catch-up syncs, an `AUTH` icon badge overlay on session expiry, `Alt+Shift+S` shortcut, and `externally_connectable` support for the dashboard's **Sync Now** button.
2. **Cloudflare Worker + D1 (`packages/worker`)**: Same-origin deployment via `packages/worker/wrangler.jsonc` serving `packages/web/dist` at `/` (Workers Static Assets) and `/api/*` (`health`, `known-replays`, `ingest`, `trajectory`, `history`, `export.jsonl`) backed by Cloudflare D1 (`$0/month` free tier, no credit card required).
3. **Web Dashboard (`packages/web`)**: Lean React + ECharts SPA displaying **Match History** (paginated, search/rival filter, H2H stats) and the **MR/LP Score Chart** with a header **Sync Now** button and relative sync status.
4. **Built-in D1 Backups**: Cloudflare D1 Time Travel provides automatic point-in-time recovery (7 days on Workers Free, 30 days on Paid). For portable offline backups outside Cloudflare, use `bunx wrangler@4 d1 export` (or query `/api/export.jsonl` for raw NDJSON).

## Cloudflare Worker & Extension Setup (v2)

1. **Create D1 Database & Configure `wrangler.jsonc`**:
   ```bash
   bunx wrangler@4 d1 create sf6-stats
   ```
   Replace the placeholder `database_id` (`00000000-0000-0000-0000-000000000000`) in [`packages/worker/wrangler.jsonc`](./packages/worker/wrangler.jsonc) with the returned UUID, then apply remote migrations, set the ingest secret, and deploy the Worker:
   ```bash
   bun run --cwd packages/worker migrate:remote
   bunx wrangler@4 secret put INGEST_TOKEN --config packages/worker/wrangler.jsonc
   bun run build:web && bun run --cwd packages/worker deploy
   ```
2. **Backfill Existing Archives (Optional)**:
   ```bash
   SF6_INGEST_TOKEN="<token>" bun run --cwd packages/worker backfill --mode http --url https://sf6-stats.<subdomain>.workers.dev
   ```
   *(Or generate idempotent SQL with `bun run --cwd packages/worker backfill --mode sql --out /tmp/backfill.sql`.)*
3. **Build & Load the Chrome Extension**:
   ```bash
   SF6_WORKER_ORIGIN="https://sf6-stats.<subdomain>.workers.dev" bun run build:extension
   ```
   Load `packages/extension/dist` via `chrome://extensions` (**Developer mode -> Load unpacked**), enter your Worker URL and `INGEST_TOKEN` in the popup, and optionally set `ALLOWED_EXTENSION_IDS` in `packages/worker/wrangler.jsonc` to lock CORS to your extension ID.
4. **Automated Code-Only Deploys (`.github/workflows/deploy-worker.yml`)**:
   Configure GitHub repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` (plus optional repository variable `VITE_EXTENSION_ID` so the dashboard's **Sync Now** button auto-connects). Pushes to `main` touching `packages/shared/**`, `packages/web/**`, or `packages/worker/**` automatically apply D1 migrations and deploy via `wrangler`.

## Database Backups (D1 Time Travel & SQL Export)

Cloudflare D1 automatically tracks point-in-time recovery bookmarks with **Time Travel** (7-day retention on Workers Free, 30 days on Paid):

```bash
bunx wrangler@4 d1 time-travel info sf6-stats
bunx wrangler@4 d1 time-travel restore sf6-stats --timestamp=<ISO-8601-timestamp>
```

For portable offline backups beyond the Time Travel retention window, export the remote database to a gitignored SQL dump under `data/`:

```bash
bunx wrangler@4 d1 export sf6-stats --remote --output=./data/backup.sql
```

*(Authenticated raw NDJSON export also remains available at `GET /api/export.jsonl?type=matches|snapshots`.)*

## Documentation

- [Spec Index & Status Registry](./spec/README.md) — overview and live status of all architectural and feature specs
- [Automated Sync Architecture Research & Plan (v2)](./spec/AUTOMATED_SYNC_PLAN.md) — Chrome MV3 background sync -> Cloudflare Worker + D1 + Static Assets architecture
- [Daily Performance Analytics Plan](./spec/DAILY_PERFORMANCE_PLAN.md) — browser-local daily Net MR/LP, Elo-adjusted edge, implied Performance Rating, and day drill-down
- [Worker Edge Caching & D1 Read Optimization Plan](./spec/WORKER_CACHE_AND_D1_OPTIMIZATION_PLAN.md) — zoneless Workers Caching with `Cache-Tag` purge on ingest, D1 metadata counters, and single-pass trajectory KPIs
- [AI Workflow, Alignment & Self-Verification Plan](./spec/AI_WORKFLOW_VERIFICATION_PLAN.md) — Trust Pyramid guardrails, `reframe` + `/grill-me` upstream alignment skills, and `verify-sf6-stats` local `workerd`/D1/browser runtime verification
- [Corner Pressure Tracking Plan (`/play` Battle Stats)](./spec/CORNER_PRESSURE_TRACKING_PLAN.md) — piggybacked rolling 100-match Corner Pressure (`corner_time` vs. `cornered_time`), mode play-count watermarks, cached `GET /api/play-stats`, and ECharts trend tracking
- [Architecture & 12-PR Implementation Plan](./spec/PLAN.md) — foundational v1 system design, SQLite schema, 100k-match scale targets, and PR history
- [Buckler `/play` Stats Page — Latest MR Settlement Plan](./spec/PLAY_STATS_MR_PLAN.md) — using `/profile/{cfnId}/play` per-character ratings to settle the newest match's MR safely
- [Full Game History View (First Page) — Design, Spec & Implementation Plan](./spec/GAME_HISTORY_PLAN.md) — chronological match-by-match history tracking rivals and MR transitions
- [Workspace Rules & Privacy Invariants](./AGENTS.md) — public-repo safety guardrails, pure Bun stack constraints, and SF6 domain rules
