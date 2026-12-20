# `sf6-stats` Verification Feature Maps

Feature maps document the exact components, routes, fixture expectations, and verification steps for `verify-sf6-stats`. All examples assume the zero-PII synthetic dataset seeded by `bun run --cwd packages/worker seed:local`.

## Surface Index

| Feature Map | Primary Files | Entry Point / Routes | Fixture Highlights |
| :--- | :--- | :--- | :--- |
| [dashboard-filters.md](./dashboard-filters.md) | `packages/web/src/components/FilterBar.tsx`, `packages/web/src/api/client.ts`, `packages/worker/src/queries.ts` | Global filter bar (`/`), `GET /api/trajectory`, `GET /api/history` | Characters `ryu` + `ken`, Phases `14` & `13`, `classic` + `modern` opponents |
| [daily-performance.md](./daily-performance.md) | `packages/web/src/components/KpiStrip.tsx`, `packages/web/src/views/DailyPerformance.tsx`, `packages/shared/src/daily.ts` | `Today` KPI card + `Daily Performance` panel (`/`), `GET /api/trajectory` | 5 consecutive local days ending `today` (3W-2L green, red day, `(n<5)` sample, `ken` LP-only) |
| [corner-pressure.md](./corner-pressure.md) | `packages/web/src/views/CornerPressure.tsx`, `packages/web/src/components/KpiStrip.tsx`, `packages/worker/src/queries.ts` | `Corner Pressure` KPI card + `#corner-pressure` panel (`/`), `GET /api/play-stats`, `GET /api/export.jsonl?type=play_stats` | 6 synthetic `battle_stats_snapshots` (1 Phase 13 + 5 Phase 14 ending `-7.7s` / `27.7%` share) |
| [game-history-rivals.md](./game-history-rivals.md) | `packages/web/src/views/GameHistory.tsx`, `packages/web/src/analytics/urlState.ts`, `packages/worker/src/queries.ts` | `Game History` panel (`/`), `/?rival=900000001&day=YYYY-MM-DD`, `GET /api/history` | 26 Phase 14 Ryu matches (`totalPages === 2`), rival `900000001` alias history (`BOT_KEN_ALPHA` -> `BOT_KEN_PRIME`) |
| [worker-api-cache.md](./worker-api-cache.md) | `packages/worker/src/index.ts`, `auth.ts`, `ingest.ts`, `queries.ts`, `wrangler.jsonc` | `/api/health`, `/api/trajectory`, `/api/history`, `/api/known-replays`, `/api/ingest`, `/api/export.jsonl` | Phase 13->14 reset, settled tail snapshot, synthetic Bearer token in local `.dev.vars` |

## Shared Gotchas

- **Local vs. UTC day boundaries**: `FilterBar` dates (`dateFrom`/`dateTo`) and `Daily Performance` buckets use the **browser's local timezone** converted to Unix epoch bounds (`fromTs`/`toTs`). Never pass both `from` and `fromTs` (or `to` and `toTs`) in the same request — the Worker returns `400`.
- **Static Assets routing**: `wrangler.jsonc` sets `"run_worker_first": ["/api/*"]` and `"not_found_handling": "single-page-application"`. Non-`/api/*` paths serve `packages/web/dist` via `ASSETS.fetch`.
- **Abortable fetches**: `App.tsx` aborts superseded `/api/trajectory` and `/api/history` requests via `AbortController` when filters change rapidly. Expect aborted network entries only if you trigger overlapping clicks; steady-state load should have `0` failed requests.
- **CSP-safe bundling**: `packages/web/test/bundle-csp.test.ts` forbids `eval` / `new Function` / Zod JIT probes in `packages/web/dist`. Always run `bun run build:web` before live browser verification.
- **Zero-PII local `.dev.vars` hygiene**: Use a throwaway synthetic `INGEST_TOKEN` in uncommitted `packages/worker/.dev.vars`, never commit it, and delete it during cleanup.
