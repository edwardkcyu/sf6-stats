# Worker Edge Caching & D1 Read Optimization — Design, Spec & Implementation Plan

> **Spec Status**: ✅ Done  
> **Spec Progress**: 2 / 2 PRs merged (PR A & PR B done) · Last updated: 2026-12-19  
> **Spec Index**: [spec/README.md](./README.md) · **Related Specs**: [AUTOMATED_SYNC_PLAN.md](./AUTOMATED_SYNC_PLAN.md), [DAILY_PERFORMANCE_PLAN.md](./DAILY_PERFORMANCE_PLAN.md)

> **Target Profile**: CFN `1155748759` · Primary Character: `ryu` (`character_id: 1`)

---

## 1. Problem Statement, Baseline D1 Audit & Goals

Cloudflare D1's Free tier meters **5,000,000 rows read per day** (resetting at `00:00 UTC`), counting **rows scanned** rather than rows returned. Even though [`handleTrajectory`](../packages/worker/src/queries.ts#L345-L614) defaults to the latest `phase_id`, an `EXPLAIN QUERY PLAN` audit against [`0001_init.sql`](../packages/worker/migrations/0001_init.sql) shows that every dashboard load (`/api/health` + `/api/trajectory` + `/api/history`) currently scans **`~4N + 3P`** rows (where **`N`** = total lifetime matches and **`P`** = matches in the selected phase):

1. **`loadFilterOptions()` runs 3 full index scans (`3N`) on every `GET /api/trajectory` call**:
   - `SELECT DISTINCT ... FROM matches m JOIN phases p ...` scans `idx_matches_char_phase_time` across all `N` rows.
   - `SELECT my_char_id, COUNT(*) FROM matches GROUP BY my_char_id` scans `idx_matches_char_phase_time` across all `N` rows.
   - `SELECT MIN(played_at), MAX(played_at) FROM matches` scans `idx_matches_opp_cfn` across all `N` rows because SQLite only performs a 1-row index seek for a single `MIN(...)` or single `MAX(...)`, not both in the same `SELECT`.
2. **`handleTrajectory()` scans the filtered slice twice (`2P` + `latestRow`)**:
   - `aggRow` scans all `P` matching rows to compute KPIs (`wins`, `losses`, `draws`, `peak_mr`, `low_mr`, `net_mr`, `lp_matches`).
   - `latestRow` reads the newest row for `my_rank_code`.
   - `matchesRes` scans the exact same `P` rows again to return `points[]` and `lpPoints[]`, even though `matchesRes` already contains every column needed to compute those KPIs and `currentRankCode` in a single pass.
3. **`handleHealth()` runs a full table scan (`1N`)**:
   - `SELECT COUNT(*) AS c, MAX(ingested_at) AS max_ingested_at FROM matches` scans the entire `matches` table because `ingested_at` is unindexed.
   - `SELECT MAX(captured_at) AS max_captured_at FROM rating_snapshots` scans `rating_snapshots` because `captured_at` is not the leading column of `idx_rating_snapshots_lookup`.
4. **`handleKnownReplays()` and `ingestIntoD1()` run `SELECT COUNT(*) AS c FROM matches` (`1N`)**:
   - Every extension sync check and ingest response scans all `N` rows just to return the total match count.
5. **No edge caching on public GET endpoints**:
   - [`index.ts`](../packages/worker/src/index.ts#L42) emits `Cache-Control: no-store` on every `/api/*` response, so page reloads, filter toggling, public visitors, and crawlers/bots hit D1 directly every time.

### Measured Row-Read Impact

| Scenario (`N` total / `P` current phase) | Current (`4N + 3P`) | After PR A (D1 Optimization, Cold Miss) | After PR B (Edge Cache Hit) |
| :--- | :--- | :--- | :--- |
| **5,000 / 1,000** | ~23,000 rows | ~2,135 rows (~10.8× reduction) | **0 rows** (0 Worker invocations) |
| **20,000 / 2,000** | ~86,000 rows | ~4,135 rows (~20.8× reduction) | **0 rows** (0 Worker invocations) |
| **50,000 / 3,000** | ~209,000 rows | ~6,135 rows (~34.1× reduction) | **0 rows** (0 Worker invocations) |

*(Note: `handleHistory` still scans `P` rows for its summary query, plus `~2N` when `q=` search or `recurring=true` triggers the opponent lifetime CTE; PR B caches default and repeated `/api/history` queries at the edge as well.)*

### Goals
1. **Eliminate `O(N)` full-table/index scans** from `handleHealth`, `loadFilterOptions`, `handleKnownReplays`, and `ingestIntoD1` using trigger-maintained metadata counters and targeted `MIN`/`MAX` indexes (**PR A / Fix 2**).
2. **Eliminate duplicate `O(P)` scans** in `handleTrajectory` by computing KPIs and `currentRankCode` in a single JS pass over `matchesRes.results` (**PR A / Fix 2**).
3. **Eliminate repeat D1 reads** on public read endpoints (`/api/health`, `/api/trajectory`, `/api/history`) via zoneless Cloudflare **Workers Caching** (`cache.enabled: true`) with automatic `Cache-Tag` purging on `POST /api/ingest` (**PR B / Fix 1**).

---

## 2. Architecture & Data Flow

```mermaid
flowchart LR
  Client["Browser / Extension"] -->|"GET /api/health, /api/trajectory, /api/history"| EdgeCache["Cloudflare Workers Cache (cache.enabled: true)"]
  EdgeCache -->|"Cache HIT (0 D1 reads, 0 Worker CPU)"| Client
  EdgeCache -->|"Cache MISS"| Worker["Worker GET Handler"]
  Worker -->|"Indexed MIN/MAX + match_char_stats + match_phase_stats + single-pass KPIs"| D1["Cloudflare D1"]
  D1 --> Worker
  Worker -->|"200 + Cache-Tag: sf6-read, sf6-<ep> + CDN-Cache-Control: public, max-age=3600 + Vary: Origin"| EdgeCache

  Ext["Chrome Extension / Backfill"] -->|"POST /api/ingest (Bearer INGEST_TOKEN)"| Ingest["Worker Ingest Handler"]
  Ingest -->|"Atomic db.batch() + SQLite AFTER triggers update stats"| D1
  Ingest -->|"if insertedCount > 0 or snapshotsInserted > 0: ctx.cache.purge({ tags: ['sf6-read'] })"| EdgeCache
```

### Why Cloudflare Workers Caching (`cache.enabled: true`) Instead of `caches.default`
- **`caches.default` is a no-op on `*.workers.dev`**: Cloudflare's legacy Cache API (`caches.default`) requires a custom domain on a Cloudflare DNS zone and does not store or serve responses on `*.workers.dev` subdomains, where `sf6-stats` deploys (`sf6-stats.<subdomain>.workers.dev`).
- **Workers Caching (`cache.enabled: true`) is zoneless**: Available on all Cloudflare plans (including Free tier, requiring Wrangler `>= 4.69.0`), it sits in front of the Worker on both `*.workers.dev` and custom domains, short-circuits cache hits before invoking Worker code, supports `Vary` content negotiation, and provides programmatic Free-tier tag purging via `ctx.cache.purge({ tags: [...] })`.

### Browser vs. Edge Cache Separation
- **Browser cache (`Cache-Control: public, max-age=0, must-revalidate`)**: Forces browsers to revalidate with Cloudflare's edge on every request so clicking **Sync Now** in [`SyncHeader.tsx`](../packages/web/src/components/SyncHeader.tsx) immediately sees fresh data after an ingest purge rather than stale browser-cached JSON.
- **Edge cache (`CDN-Cache-Control: public, max-age=3600`)**: Caches public GET responses at Cloudflare's edge for 1 hour (with `Cache-Tag` invalidation clearing stale entries immediately whenever new matches or snapshots are ingested).

### CORS & `Vary: Origin` Safety
- Public GET `200` responses (`/api/health`, `/api/trajectory`, `/api/history`) **always** include `Vary: Origin` alongside `Cache-Tag` and `CDN-Cache-Control`.
- Same-origin browser requests (no `Access-Control-Allow-Origin`) and allowed `chrome-extension://<id>` requests (`Access-Control-Allow-Origin: <origin>`) are cached as separate variants under the same URL key, preventing CORS header leakage or missing CORS headers across callers.
- Purging by `Cache-Tag` invalidates all `Vary` variants for the tagged URLs.

---

## 3. Detailed Technical Specification

### Part A (Fix 2): D1 Schema, Triggers & Query Optimization

#### 1. Migration `packages/worker/migrations/0002_read_stats.sql`
- **Covering timestamp indexes**:
  ```sql
  CREATE INDEX IF NOT EXISTS idx_matches_ingested_at
    ON matches(ingested_at DESC);

  CREATE INDEX IF NOT EXISTS idx_rating_snapshots_captured_at
    ON rating_snapshots(captured_at DESC);
  ```
- **Counter tables + idempotent backfill**:
  ```sql
  CREATE TABLE IF NOT EXISTS match_char_stats (
    my_char_id TEXT PRIMARY KEY,
    games      INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS match_phase_stats (
    phase_id INTEGER PRIMARY KEY REFERENCES phases(phase_id),
    games    INTEGER NOT NULL DEFAULT 0
  );

  INSERT INTO match_char_stats (my_char_id, games)
  SELECT my_char_id, COUNT(*)
  FROM matches
  GROUP BY my_char_id
  ON CONFLICT(my_char_id) DO UPDATE SET games = excluded.games;

  INSERT INTO match_phase_stats (phase_id, games)
  SELECT phase_id, COUNT(*)
  FROM matches
  GROUP BY phase_id
  ON CONFLICT(phase_id) DO UPDATE SET games = excluded.games;
  ```
- **Triggers** (`trg_matches_after_insert`, `trg_matches_after_delete`, `trg_matches_after_update_dims`):
  - `AFTER INSERT ON matches`: increment `match_char_stats` (`NEW.my_char_id`) and `match_phase_stats` (`NEW.phase_id`) via `ON CONFLICT DO UPDATE SET games = games + 1`. *(Note: SQLite `INSERT OR IGNORE` skips firing `AFTER INSERT` when a `replay_id` duplicate is ignored.)*
  - `AFTER DELETE ON matches`: decrement counters (`MAX(games - 1, 0)`) and prune rows where `games <= 0`.
  - `AFTER UPDATE OF my_char_id, phase_id ON matches WHEN OLD.my_char_id != NEW.my_char_id OR OLD.phase_id != NEW.phase_id`: decrement old dimension counters and increment new dimension counters.
  - **Write-quota trade-off**: Adds ~2 tiny counter writes per newly inserted match (~20–100/day vs. D1's 100,000 rows written/day Free limit) in exchange for eliminating `4N` full scans on every uncached read, while keeping counters exact across `POST /api/ingest`, `backfill --mode sql`, `wrangler d1 execute`, and unit tests.

#### 2. Query Optimizations in `packages/worker/src/queries.ts` & `packages/worker/src/ingest.ts`
- **`loadFilterOptions()`**:
  - Phases: `SELECT p.phase_id, p.name AS phase_name, p.season, p.patch_version FROM match_phase_stats mps JOIN phases p ON p.phase_id = mps.phase_id WHERE mps.games > 0 ORDER BY p.phase_id DESC` (scans only active phase count rows, e.g. `<= 15`).
  - Characters: `SELECT my_char_id, games FROM match_char_stats WHERE games > 0 ORDER BY games DESC, my_char_id ASC` (scans only distinct character rows).
  - Timestamp bounds: split into two separate 1-row index seeks on `idx_matches_time`:
    - `SELECT MIN(played_at) AS min_played_at FROM matches`
    - `SELECT MAX(played_at) AS max_played_at FROM matches`
- **`handleTrajectory()`**:
  - Remove `aggRow` and `latestRow` queries from `Promise.all`.
  - Compute `matches`, `wins`, `losses`, `draws`, `winRatePct`, `peakMr`, `lowMr`, `netMr`, `lpMatches`, and `currentRankCode` (from the last row of chronologically ascending `matchesRes.results`) in a single pass over `matchesRes.results`.
  - Preserve exact SQL `NULL` semantics:
    - `netMr`: `null` when no `rating_type === "MR"` row has a non-null `mr_delta`; otherwise the integer sum of non-null `mr_delta` values.
    - `peakMr` / `lowMr`: computed across both `my_mr_before` and `my_mr_after` (ignoring `null`) for rows with `rating_type === "MR"`, returning `null` if none exist.
  - Retain `newestMatchForSnap` as a separate indexed `LIMIT 1` query because it intentionally evaluates the unfiltered `(my_cfn_id, my_char_id, phase_id)` stream rather than the date/patch/control-filtered slice.
- **`handleHealth()`**:
  - Replace `SELECT COUNT(*) AS c, MAX(ingested_at) ...` with:
    - `SELECT COALESCE(SUM(games), 0) AS c FROM match_char_stats`
    - `SELECT MAX(ingested_at) AS max_ingested_at FROM matches` (uses `idx_matches_ingested_at`)
    - `SELECT MAX(captured_at) AS max_captured_at FROM rating_snapshots` (uses `idx_rating_snapshots_captured_at`)
- **`handleKnownReplays()` & `ingestIntoD1()`**:
  - Replace `SELECT COUNT(*) AS c FROM matches` with `SELECT COALESCE(SUM(games), 0) AS c FROM match_char_stats`.
- **`packages/worker/test/d1-adapter.ts`**:
  - Update `createMigratedTestDb()` to discover and apply all sorted `packages/worker/migrations/*.sql` files sequentially.

---

### Part B (Fix 1): Cloudflare Workers Caching & Tag Purge on Ingest

#### 1. Wrangler Configuration (`packages/worker/wrangler.jsonc`)
- Add `"cache": { "enabled": true }` (requires Wrangler `>= 4.69.0`; CI deploys via `bunx wrangler@4` in [`.github/workflows/deploy-worker.yml`](../.github/workflows/deploy-worker.yml)).

#### 2. Execution Context Types (`packages/worker/src/env.ts`)
- Extend `ExecutionContextLike` with optional Workers Cache interface:
  ```ts
  export type WorkerCachePurgeOptions =
    | {
        tags?: string[];
        pathPrefixes?: string[];
        purgeEverything?: never;
      }
    | {
        purgeEverything: true;
        tags?: never;
        pathPrefixes?: never;
      };

  export interface WorkerCachePurgeError {
    code: number;
    message: string;
  }

  export interface WorkerCachePurgeResult {
    success: boolean;
    errors: WorkerCachePurgeError[];
  }

  export interface WorkerCacheLike {
    purge(options: WorkerCachePurgeOptions): Promise<WorkerCachePurgeResult>;
  }
  ```
  and add `cache?: WorkerCacheLike;` to `ExecutionContextLike`.

#### 3. Route Cache Policy & Purge (`packages/worker/src/index.ts`)
| Route / Response Type | `Cache-Control` | `CDN-Cache-Control` | `Cache-Tag` | `Vary` |
| :--- | :--- | :--- | :--- | :--- |
| `GET /api/health` (`200`) | `public, max-age=0, must-revalidate` | `public, max-age=3600` | `sf6-read, sf6-health` | `Origin` |
| `GET /api/trajectory` (`200`) | `public, max-age=0, must-revalidate` | `public, max-age=3600` | `sf6-read, sf6-trajectory` | `Origin` |
| `GET /api/history` (`200`) | `public, max-age=0, must-revalidate` | `public, max-age=3600` | `sf6-read, sf6-history` | `Origin` |
| Auth routes (`/api/known-replays`, `/api/ingest`, `/api/export.jsonl`) | `no-store` | *(none)* | *(none)* | *(CORS default)* |
| `OPTIONS` & all `4xx`/`5xx` errors | `no-store` | *(none)* | *(none)* | *(CORS default)* |

- **Purge on `POST /api/ingest`**:
  - Only when `result.insertedCount > 0 || result.snapshotsInserted > 0`, call `const purgeResult = await ctx?.cache?.purge({ tags: ["sf6-read"] })` inside a `try/catch` block.
  - Inspect `purgeResult.success`: treat `purgeResult.success === false` (such as Free-tier purge rate limits) as a failed purge — emit structured `warn` log `api.cache_purge_failed` with `errors: purgeResult.errors` and set `cachePurged: false` in the `api.ingest` `info` log. If `purge()` throws, also log `api.cache_purge_failed` and set `cachePurged: false` without failing the already-committed `200` ingest response.
  - Skip purging on duplicate/no-op ingests (e.g., hourly `chrome.alarms` heartbeats with 0 new rows) to conserve Free-tier purge rate limits.
  - **Backfill & direct SQL staleness**:
    - For multi-chunk `backfill --mode http` runs, `POST /api/ingest` supports an optional `?purge=false` query param (or `backfill.ts` only purges on the final chunk) so bulk backfills consume at most 1 purge instead of hitting Free-tier purge rate limits per chunk; any failed purge falls back cleanly to the bounded 1-hour `CDN-Cache-Control` TTL.
    - Direct SQL backfills (`backfill --mode sql` via `wrangler d1 execute`) bypass Worker execution and do **not** trigger `ctx.cache.purge()`; cached dashboard reads can remain stale for up to the 1-hour `CDN-Cache-Control` TTL unless followed by an HTTP ingest or Worker redeploy.

---

## 4. Domain, Privacy & Stack Invariants

- **Public-Repo Privacy**: No secrets, Capcom ID cookies, `INGEST_TOKEN`, `.env*`, `.dev.vars*`, `.wrangler/`, or `data/` files are committed. Authenticated endpoints (`/api/known-replays`, `/api/ingest`, `/api/export.jsonl`) remain strictly `Cache-Control: no-store`.
- **Pure Bun & `workerd` Stack**: All Worker runtime code uses Web Standard APIs + Cloudflare D1 (`env.DB`) + `ctx.cache`; tests use `bun test` and `bun:sqlite`. No `npm`, `pnpm`, `yarn`, `better-sqlite3`, or `express` is introduced.
- **SF6 Domain Rules**: `replay_id` `PRIMARY KEY` idempotency, intra-`phase_id` `mr_delta` isolation, and browser-authenticated Buckler capture remain unchanged.

---

## 5. Package-by-Package File Changes

- **`packages/worker`**:
  - `migrations/0002_read_stats.sql` *(new)* — timestamp indexes, `match_char_stats`, `match_phase_stats`, backfill, and maintenance triggers.
  - `src/queries.ts` — single-pass KPI calculation in `handleTrajectory`, split `MIN`/`MAX` and counter-table lookups in `loadFilterOptions`, `handleHealth`, and `handleKnownReplays`.
  - `src/ingest.ts` — use `match_char_stats` for `totalMatches` count.
  - `src/env.ts` — optional `WorkerCacheLike` on `ExecutionContextLike`.
  - `src/index.ts` — public GET cache headers (`CDN-Cache-Control`, `Cache-Tag`, `Vary: Origin`, `Cache-Control`) and tag purge on `POST /api/ingest`.
  - `src/scripts/backfill.ts` — send `?purge=false` on non-final chunks and `?purge=force` on the final chunk when prior chunks mutated D1 so multi-chunk HTTP backfills trigger at most 1 cache purge.
  - `wrangler.jsonc` — enable `"cache": { "enabled": true }`.
  - `test/d1-adapter.ts`, `test/queries.test.ts`, `test/worker.test.ts`, `test/backfill.test.ts` — apply all migrations, assert `EXPLAIN QUERY PLAN` uses indexes/counter tables without full scans, verify KPI parity (including `null` `netMr` / `peakMr` / `lowMr`), and verify cache headers + purge behavior.
- **`packages/shared`**, **`packages/web`**, **`packages/extension`**, **`packages/cli`**: No changes required.

---

## 6. Phased PR Breakdown & Verification Plan

### Implementation Progress Tracker

| PR | Scope | Title | Status | Branch / PR | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| PR A | Worker (D1 + Queries) | `perf(worker): eliminate D1 full-table and double-slice scans via metadata counters, indexes, and single-pass trajectory KPIs` | ✅ Done | `pr-a-worker-d1-read-optimization` | Migration `0002_read_stats.sql`, trigger-maintained counters, indexed `MIN`/`MAX`, `match_phase_stats` for `char=all` phase lookup, and single-pass trajectory KPIs. |
| PR B | Worker (Edge Cache) | `perf(worker): enable Workers Caching for public read endpoints with tag purge on ingest` | ✅ Done | `pr-b-worker-edge-caching` | Enabled Workers Caching in `wrangler.jsonc`, public GET cache headers with `Vary: Origin`, conditional `sf6-read` tag purge on `POST /api/ingest` (`?purge=false\|force` + single-purge backfill), and aligned `WorkerCachePurgeOptions` with Cloudflare's `pathPrefixes`/`purgeEverything` API. |

### PR Scope Breakdown

1. **PR A — `perf(worker): eliminate D1 full-table and double-slice scans via metadata counters, indexes, and single-pass trajectory KPIs`**
   - Add `packages/worker/migrations/0002_read_stats.sql` with `idx_matches_ingested_at`, `idx_rating_snapshots_captured_at`, `match_char_stats`, `match_phase_stats`, idempotent backfill, and `INSERT`/`DELETE`/`UPDATE` triggers.
   - Refactor `loadFilterOptions`, `handleTrajectory`, `handleHealth`, `handleKnownReplays`, and `ingestIntoD1` to eliminate full-table/index scans and duplicate `P`-row trajectory scans while preserving identical JSON responses and `NULL` semantics.
   - Update `createMigratedTestDb()` to apply all sorted migrations and add regression tests for query plans, trigger consistency (`INSERT OR IGNORE`, `DELETE`, dimension `UPDATE`), and trajectory KPI parity.

2. **PR B — `perf(worker): enable Workers Caching for public read endpoints with tag purge on ingest`**
   - Enable `"cache": { "enabled": true }` in `packages/worker/wrangler.jsonc`.
   - Extend `ExecutionContextLike` in `packages/worker/src/env.ts` with optional `cache?.purge(...)`.
   - Emit `Cache-Control: public, max-age=0, must-revalidate`, `CDN-Cache-Control: public, max-age=3600`, `Cache-Tag`, and `Vary: Origin` on `200` responses for `/api/health`, `/api/trajectory`, and `/api/history`, while keeping auth/error/non-GET responses strictly `Cache-Control: no-store`.
   - Purge `tags: ["sf6-read"]` on `POST /api/ingest` when `insertedCount > 0 || snapshotsInserted > 0` with non-fatal error logging, and add unit tests covering cache headers, CORS `Vary: Origin`, conditional purge, and purge-failure resilience.

### Verification Commands

```bash
bun run typecheck
bun test
./.agents/skills/spec-status/scripts/check-spec-status.sh --ci
```
