# Corner Pressure Tracking (Buckler `/play` Battle Stats) — Design, Spec & Implementation Plan

> **Spec Status**: ✅ Done  
> **Spec Progress**: 3 / 3 PRs merged (PR A, PR B, PR C complete) · Last updated: 2026-12-20  
> **Spec Index**: [spec/README.md](./README.md) · **Related Specs**: [PLAY_STATS_MR_PLAN.md](./PLAY_STATS_MR_PLAN.md), [AUTOMATED_SYNC_PLAN.md](./AUTOMATED_SYNC_PLAN.md), [DAILY_PERFORMANCE_PLAN.md](./DAILY_PERFORMANCE_PLAN.md), [WORKER_CACHE_AND_D1_OPTIMIZATION_PLAN.md](./WORKER_CACHE_AND_D1_OPTIMIZATION_PLAN.md)

> **Target Profile**: CFN `1155748759` · Primary Character: `ryu` (`character_id: 1`)

---

## 1. Problem Statement & Goals

Buckler's Boot Camp displays **Corner Pressure (Average Over Last 100 Matches)** on `/profile/{cfnId}/play`:
- **Time Spent Cornering Opponents** (`corner_time`)
- **Time Spent Being Cornered** (`cornered_time`)

Because Buckler exposes Corner Pressure strictly as a **rolling 100-match average** (and never per-match inside `battlelog/rank.json`), there is currently no historical record of how corner control changes across sessions or phases. Currently, `parsePlayPagePayload()` in [`packages/extension/src/parser.ts`](../packages/extension/src/parser.ts) already fetches `/play.json` on every sync to populate `rating_snapshots`, extracts `pageProps.play.character_league_infos`, and discards `pageProps.play.battle_stats`.

### Verified Live Calibration (`1155748759`)

Confirmed directly against `window.__NEXT_DATA__.props.pageProps.play.battle_stats` on `/6/buckler/profile/1155748759/play`:

- **Core Corner Pressure Fields (seconds, `0.1s` resolution)**:
  - `corner_time`: `4.8` (`"Time Spent Cornering Opponents"`)
  - `cornered_time`: `12.5` (`"Time Spent Being Cornered"`)
  - Derived snapshot summary: Net Diff `-7.7s`, Corner Share `27.7%` (`4.8 / (4.8 + 12.5)`).
- **Cumulative Mode Play Counts (same `battle_stats` object)**:
  - `rank_match_play_count`: `3358`
  - `casual_match_play_count`: `3294`
  - `battle_hub_match_play_count`: `111`
  - `custom_room_match_play_count`: `46`
  - **Key domain finding**: Because Casual volume nearly equals Ranked volume, these counters prove Buckler's rolling 100-match window is **account-wide across all characters and modes** — not Ranked-only or Ryu-only. Persisting all 4 mode counters enables exact match-volume deltas between snapshots and reveals mode-mix dilution.
- **Sibling Numeric Telemetry in `battle_stats`** (captured into strict-validated `extra_stats_json`):
  - `drive_impact`, `drive_impact_to_drive_impact`, `drive_parry`, `drive_reversal`, `just_parry`, `punish_counter`, `stun`
  - `received_drive_impact`, `received_drive_impact_to_drive_impact`, `received_punish_counter`, `received_stun`
  - `throw_count`, `received_throw_count`, `throw_drive_parry`, `received_throw_drive_parry`, `throw_tech`
  - `gauge_rate_ca`, `gauge_rate_drive_arts`, `gauge_rate_drive_guard`, `gauge_rate_drive_impact`, `gauge_rate_drive_other`, `gauge_rate_drive_reversal`, `gauge_rate_drive_rush_from_cancel`, `gauge_rate_drive_rush_from_parry`, `gauge_rate_sa_lv1`, `gauge_rate_sa_lv2`, `gauge_rate_sa_lv3`
  - Cosmetic/AI/UI-text fields (e.g., `rival_ai_highest_league_rank_txt`, `rival_ai_achieved_challenge_count`, `rival_ai_highest_league_rank`, `target_clear_count`, `total_all_character_play_point`) are excluded by `.strict()` validation.

### Statistical Caveat (Rounding Noise Floor)

Because Buckler rounds `corner_time` and `cornered_time` to `0.1s` over a **100-match rolling window**, quantization noise for a single match is `±5s` (`±0.05s × 100`). Single-match corner times **cannot** be reliably deconvolved from adjacent snapshots; this feature strictly tracks **multi-session / rolling-window trends** (clearest every ~20–50 matches).

### Goals

1. **Zero Extra Buckler Requests**: Piggyback `pageProps.play.battle_stats` extraction onto the existing MV3 extension `/play.json` fetch (`>= 2.5s` pacing unchanged).
2. **Lean, Extensible D1 Persistence**: Store core Corner Pressure fields and the 4 mode play counts as typed columns alongside a strict-validated `extra_stats_json` column, gated by change-only deduplication.
3. **Cached, Scope-Honest API & Export Parity**: Serve snapshots via a dedicated `GET /api/play-stats` endpoint with `Cache-Tag` invalidation and add `GET /api/export.jsonl?type=play_stats` backup parity.
4. **Focused Dashboard UX**: Add a compact **Corner Pressure** card to `KpiStrip` and a dedicated **Corner Pressure** ECharts trend section (between `DailyPerformance` and `GameHistory`) clearly labeled as profile-wide across modes.

---

## 2. Architecture & Data Flow

```mermaid
flowchart LR
  Buckler["Buckler /play.json (pageProps.play.battle_stats)"] -->|"piggybacked fetch (0 extra reqs)"| Ext["MV3 Extension (parser.ts + sync.ts)"]
  Ext -->|"POST /api/ingest (playSnapshot.battleStats)"| Worker["Cloudflare Worker (ingest.ts)"]
  Shared["@sf6-stats/shared (schemas.ts + playStats.ts)"] -.->|"strict Zod + derived math"| Ext
  Shared -.-> Worker
  Shared -.-> Web
  Worker -->|"change-gated INSERT + Cache-Tag purge (sf6-read)"| D1["Cloudflare D1 (battle_stats_snapshots)"]
  D1 -->|"GET /api/play-stats (phase + fromTs/toTs)"| Worker
  Worker -->|"Cache-Tag: sf6-read, sf6-play-stats"| Web["Web Dashboard (KpiStrip + CornerPressure)"]
  D1 -->|"GET /api/export.jsonl?type=play_stats"| Backup["NDJSON Backup Export"]
```

### A. Shared Validation & Derived Math (`packages/shared`)

- **`packages/shared/src/schemas.ts`**:
  - `BattleStatsExtraSchema`: `.strict()` Zod schema covering the 27 finite non-negative numeric sibling fields listed in Section 1 (`gauge_rate_*`, `drive_*`, `just_parry`, `punish_counter`, `stun`, `received_*`, `throw_*`).
  - `BattleStatsPayloadSchema`: `.strict()` Zod schema validating the normalized payload attached to `PlaySnapshotPayloadSchema`:
    - `corner_time_sec`: finite non-negative number
    - `cornered_time_sec`: finite non-negative number
    - `rank_match_play_count`: non-negative integer
    - `casual_match_play_count`: non-negative integer
    - `battle_hub_match_play_count`: non-negative integer
    - `custom_room_match_play_count`: non-negative integer
    - `extra`: `BattleStatsExtraSchema`
  - Extend `PlaySnapshotPayloadSchema` with optional `battleStats: BattleStatsPayloadSchema.optional()`.
  - `BattleStatsSnapshotSchema`: `.strict()` Zod schema for canonical exported/archived rows (`v: 1`, `captured_at`, `phase_id`, `my_cfn_id`, `season_id`, typed core columns, `extra`, `raw_source`).
- **`packages/shared/src/playStats.ts`** (re-exported from `packages/shared/src/index.ts`):
  - `computeCornerMetrics(cornerTimeSec: number, corneredTimeSec: number)`:
    - `cornerDiffSec`: `round1(cornerTimeSec - corneredTimeSec)` (e.g., `4.8 - 12.5 = -7.7`)
    - `cornerSharePct`: `sum > 0 ? round1((cornerTimeSec / sum) * 100) : null` (e.g., `27.7`)
  - `computeSnapshotModeDeltas(curr, prev)`:
    - Returns `{ totalDelta, rankDelta, casualDelta, battleHubDelta, customRoomDelta, cornerTimeDelta, corneredTimeDelta, cornerDiffDelta }`.
    - Returns all `null` when `prev` is `null`; clamps unexpected negative mode-count deltas to `null` (avoiding bogus negative match counts).
  - `canonicalizeBattleStatsExtra(extra)`: produces a deterministic key-sorted JSON string for change-detection deduplication and `extra_stats_json` storage.

### B. Piggybacked Extension Capture (`packages/extension`)

- **`packages/extension/src/parser.ts`**:
  - Extend `PlaySnapshotPayloadLike` with optional `battleStats`.
  - In `parsePlayPagePayload()`, parse `pageProps.play.battle_stats` when present into the strict numeric shape (missing or malformed `battle_stats` degrades non-fatally so MR tail settlement keeps working).
  - Exclude all non-modeled/text fields (e.g., `rival_ai_highest_league_rank_txt`, AI challenge fields, target clear counts).
- **`packages/extension/src/sync.ts`**:
  - Update `hasDeliverableCaptureData(batch)` to return `true` when `batch.playSnapshot?.battleStats` is present even if `batch.matches.length === 0` and `batch.playSnapshot.characters.length === 0`, so Casual-only sessions still deliver updated Corner Pressure snapshots.

### C. D1 Schema (`packages/worker/migrations/0003_battle_stats_snapshots.sql`)

```sql
CREATE TABLE IF NOT EXISTS battle_stats_snapshots (
  snapshot_id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  captured_at                  INTEGER NOT NULL,
  phase_id                     INTEGER NOT NULL REFERENCES phases(phase_id),
  my_cfn_id                    INTEGER NOT NULL DEFAULT 1155748759,
  season_id                    INTEGER,
  corner_time_sec              REAL NOT NULL,
  cornered_time_sec            REAL NOT NULL,
  rank_match_play_count        INTEGER NOT NULL,
  casual_match_play_count      INTEGER NOT NULL,
  battle_hub_match_play_count  INTEGER NOT NULL,
  custom_room_match_play_count INTEGER NOT NULL,
  extra_stats_json             TEXT NOT NULL,
  raw_source                   TEXT NOT NULL DEFAULT 'buckler-play'
);

CREATE INDEX IF NOT EXISTS idx_battle_stats_cfn_phase_time
  ON battle_stats_snapshots(my_cfn_id, phase_id, captured_at DESC, snapshot_id DESC);

CREATE INDEX IF NOT EXISTS idx_battle_stats_cfn_time
  ON battle_stats_snapshots(my_cfn_id, captured_at DESC, snapshot_id DESC);
```

### D. Worker Ingest, Deduplication, API & Export (`packages/worker/src/`)

- **`ingest.ts`**:
  - Extract and validate `playSnapshot.battleStats` using `BattleStatsPayloadSchema`.
  - Resolve `phase_id` from `captured_at` against `phases` (matching `rating_snapshots` behavior).
  - Query the single latest row for `my_cfn_id` ordered by `captured_at DESC, snapshot_id DESC` (index seek via `idx_battle_stats_cfn_time`, 1 row read).
  - Insert **only** when no prior row exists OR any of the following changed: `phase_id`, `corner_time_sec`, `cornered_time_sec`, any of the 4 mode play counts, or canonical `extra_stats_json`. Skip idle identical syncs.
  - Extend `IngestD1Result` with `battleStatsSnapshotsReceived: number` and `battleStatsSnapshotsInserted: number`.
- **`index.ts`**:
  - Update `hasMutations` to `result.insertedCount > 0 || result.snapshotsInserted > 0 || result.battleStatsSnapshotsInserted > 0` so `ctx.cache.purge({ tags: [READ_CACHE_TAG] })` fires even on Casual-only sessions where Ranked `matches` did not change.
  - Add `GET /api/play-stats` returning `publicReadHeaders("sf6-play-stats", cors.headers)` (`Cache-Tag: sf6-read, sf6-play-stats`, `CDN-Cache-Control: public, max-age=3600`).
- **`queries.ts`**:
  - `handlePlayStats(db, url, config)`:
    - Accepts `phase` (`all` or non-negative integer; defaults to latest active phase via `match_phase_stats` with fallback to `battle_stats_snapshots`), `from`/`fromTs`, and `to`/`toTs` (mutually exclusive, reusing `parseCommonFilters`-style validation).
    - Explicitly ignores `char` and `control` (profile-wide scope).
    - Uses `idx_battle_stats_cfn_phase_time` (when `phase` is numeric) or `idx_battle_stats_cfn_time` (when `phase=all`) for index-backed reads.
    - Fetches up to 1 boundary row immediately prior to the first returned row so the earliest snapshot in the filtered window can compute accurate deltas against the previous capture (`null` if none exists).
    - Response shape:
      ```json
      {
        "scope": { "cfnId": 1155748759, "phaseId": 14, "profileWide": true },
        "latest": { "...snapshot + cornerDiffSec + cornerSharePct + deltas" },
        "snapshots": [ "...ascending chronological snapshots with derived metrics & deltas" ]
      }
      ```
  - `handleExportJsonl(db, url)`:
    - Extend `type` enum from `matches|snapshots` to `matches|snapshots|play_stats`.
    - Stream `battle_stats_snapshots` rows with keyset pagination on `(captured_at, snapshot_id)`.

### E. Web Dashboard (`packages/web/src/`)

- **`types.ts` & `api/client.ts`**:
  - Add `PlayStatsPoint`, `PlayStatsResponse`, and `fetchPlayStats(filterQuery, { signal })` calling `GET /api/play-stats` with only `phase`, `fromTs`, and `toTs` (omitting `char` and `control`).
- **`App.tsx`**:
  - Fetch `/api/play-stats` inside a dedicated abortable `useEffect` keyed strictly on `[filterQuery.phaseId, filterQuery.dateFrom, filterQuery.dateTo, refreshNonce]` so changing Character or Opponent Control never triggers an unnecessary refetch.
  - Pass `latestPlayStats` to `KpiStrip` and `playStatsData` to `CornerPressure`.
- **`components/KpiStrip.tsx`**:
  - Add a 6th compact KPI card: **Corner Pressure** showing latest Net Corner Diff (e.g., `-7.7s`), sub-line (`4.8s cornering · 12.5s cornered · 27.7% share`), and click-to-scroll to `#corner-pressure`.
- **`views/CornerPressure.tsx`** (rendered immediately below `DailyPerformance` and above `GameHistory`):
  - Header badge: **`Profile-wide · Last 100 matches (all modes)`** so users never confuse it with Ryu-only Ranked telemetry.
  - Summary pills: **Cornering Opponents** (`4.8s`), **Being Cornered** (`12.5s`), **Net Diff** (`-7.7s`), **Corner Share** (`27.7%`), and delta vs. previous snapshot.
  - Dual-line Apache ECharts chart (`Cornering Opponents` vs. `Being Cornered`, seconds) over snapshot timestamps.
  - Rich hover tooltip showing Cornering, Cornered, Net Diff, Corner Share %, and mode-mix match delta (`+N Ranked · +M Casual · +K Hub · +J Custom` since prior snapshot).
  - Graceful states:
    - **0 snapshots**: Empty-state prompt (*"Sync Buckler once to start tracking Corner Pressure"*).
    - **1 snapshot**: Renders KPIs + single plotted marker + note (*"1 snapshot captured — trend line appears after your next played session"*).

---

## 3. Decisions & Non-Goals

### Decisions

- **Data Capture & Storage Scope**: Store core Corner Pressure fields (`corner_time_sec`, `cornered_time_sec`) and the 4 mode play counts (`rank`, `casual`, `battle_hub`, `custom_room`) as typed D1 columns, plus a strict-validated `extra_stats_json` column holding the remaining 27 numeric `battle_stats` fields for future analytics without re-capturing history.
- **Dashboard Placement**: Add a compact **Corner Pressure** card in `KpiStrip` (click-to-scroll) AND a dedicated `CornerPressure` trend section right below `DailyPerformance` (above `GameHistory`).
- **v1 Visualization**: Strictly focused on Corner Pressure — dual-line EChart (`Cornering Opponents` vs. `Being Cornered` in seconds), summary pills (Net Diff, Corner Share %, delta vs. previous snapshot), and tooltip mode-mix match deltas (`+N Ranked / +M Casual / +K Hub / +J Custom`).
- **FilterBar & Scope Semantics**: Scope `GET /api/play-stats` by `phase` and browser-local date range (`fromTs`/`toTs`), ignore `char` and `control`, and always display an explicit **`Profile-wide · Last 100 matches (all modes)`** badge.
- **Worker API Design**: Dedicated `GET /api/play-stats` endpoint cached with `Cache-Tag: sf6-read, sf6-play-stats` (refetches only on `phase`/date changes, keeping `GET /api/trajectory` lean), plus `GET /api/export.jsonl?type=play_stats` backup parity.
- **Delivery Slicing**: 3 focused implementation PRs (PR A: Shared + Extension, PR B: D1 migration + Worker ingest/API/export, PR C: Web UI + `seed-local.ts` + `verify-sf6-stats` feature map).

### Non-Goals

- **No v1 UI charts for non-corner `battle_stats` fields** (Drive Reversal, Gauge shares, Stun, Throw, DI are persisted only in `extra_stats_json` for potential future specs).
- **No single-match corner deconvolution** from rolling 100-match averages (`±5s` quantization noise makes per-match math invalid).
- **No extra Buckler HTTP endpoints** for per-character or per-mode stats (piggyback strictly on the existing `/play.json` fetch).
- **No cosmetic/AI/UI-text fields** persisted from `battle_stats` (`rival_ai_*`, `target_clear_count`, `total_all_character_play_point`).
- **No `packages/cli` changes** (deprecated `packages/cli` workspace has been removed).

---

## 4. Domain, Privacy & Stack Invariants

- **Public-Repo Privacy**: All `battle_stats` fields are public CFN gameplay aggregates. `.strict()` Zod schemas strip unmodeled/text Buckler fields before storage; zero cookies, tokens, `INGEST_TOKEN`, `.env*`, `.dev.vars*`, `.wrangler/`, or `data/` files are committed or logged.
- **Pure Bun & `workerd` Stack**: `packages/shared` and `packages/extension` use pure TypeScript/Bun tooling with no new runtime dependencies. `packages/worker/src/**` (excluding `src/scripts/**`) uses strictly Web Standard APIs (`workerd`) and Cloudflare D1 (`env.DB`).
- **D1 Free-Tier Read/Write Budget**:
  - **Writes**: Change-gated deduplication writes ~1 row per played session (skipped on idle syncs).
  - **Reads**: `ingest.ts` reads 1 latest row via `idx_battle_stats_cfn_time`. `handlePlayStats()` scans only matching snapshots via `idx_battle_stats_cfn_phase_time` or `idx_battle_stats_cfn_time` plus at most 1 boundary row for prior-delta computation.
- **Edge Caching & Invalidation**: `GET /api/play-stats` sets `CDN-Cache-Control: public, max-age=3600` and `Cache-Tag: sf6-read, sf6-play-stats`. `POST /api/ingest` purges `sf6-read` whenever `battleStatsSnapshotsInserted > 0` (even if `insertedCount === 0` during Casual-only sessions).
- **SF6 Domain & Time Boundaries**: `replay_id` `PRIMARY KEY` idempotency and intra-`phase_id` `mr_delta` isolation remain untouched. Snapshot queries reuse browser-local `fromTs`/`toTs` epoch bounds matching `DAILY_PERFORMANCE_PLAN.md`, and `phase_id` is resolved strictly from `captured_at`.
- **Browser-Authenticated Capture Only**: Zero headless scraping or anti-bot bypass; extraction runs inside the existing authenticated `/play.json` extension fetch with `>= 2.5s` pacing.

---

## 5. Package-by-Package File Changes

- **`packages/shared`**:
  - `packages/shared/src/schemas.ts` — add `BattleStatsExtraSchema`, `BattleStatsPayloadSchema`, `BattleStatsSnapshotSchema`, and optional `battleStats` on `PlaySnapshotPayloadSchema`.
  - `packages/shared/src/playStats.ts` — pure helpers: `computeCornerMetrics()`, `computeSnapshotModeDeltas()`, `canonicalizeBattleStatsExtra()`.
  - `packages/shared/src/index.ts` — export `playStats` helpers and types.
  - `packages/shared/test/playStats.test.ts` (or existing shared test suite) — unit tests for schemas, rounding, zero-sum share, negative delta clamping, and canonical JSON ordering.
- **`packages/extension`**:
  - `packages/extension/src/parser.ts` — extract & sanitize `pageProps.play.battle_stats` inside `parsePlayPagePayload()`.
  - `packages/extension/src/sync.ts` — include `battleStats` in `hasDeliverableCaptureData()`.
  - `packages/extension/test/parser.test.ts` & `packages/extension/test/background.test.ts` — fixture tests using the live `1155748759` `battle_stats` shape, verifying text/AI field stripping and Casual-only deliverability.
- **`packages/worker`**:
  - `packages/worker/migrations/0003_battle_stats_snapshots.sql` — table + 2 covering indexes.
  - `packages/worker/src/ingest.ts` — validate `battleStats`, change-gated insert dedup, return `battleStatsSnapshotsReceived` / `battleStatsSnapshotsInserted`.
  - `packages/worker/src/index.ts` — wire `GET /api/play-stats` with `Cache-Tag` and include `battleStatsSnapshotsInserted > 0` in `hasMutations` purge logic.
  - `packages/worker/src/queries.ts` — add `handlePlayStats()` and extend `handleExportJsonl()` with `type=play_stats`.
  - `packages/worker/src/scripts/seed-local.ts` — seed synthetic zero-PII `battle_stats_snapshots` rows spanning multiple dates/modes for local runtime verification (in PR C).
  - `packages/worker/test/` — ingest dedup, cache purge, `GET /api/play-stats` filtering/boundary-delta, and `type=play_stats` NDJSON export tests.
- **`packages/web`**:
  - `packages/web/src/types.ts` & `packages/web/src/api/client.ts` — add `PlayStatsResponse` types and `fetchPlayStats()`.
  - `packages/web/src/App.tsx` — abortable `/api/play-stats` fetch keyed on `[filterQuery.phaseId, filterQuery.dateFrom, filterQuery.dateTo, refreshNonce]`.
  - `packages/web/src/components/KpiStrip.tsx` — add 6th compact **Corner Pressure** card with click-to-scroll to `#corner-pressure`.
  - `packages/web/src/views/CornerPressure.tsx` — dedicated dual-line ECharts view, summary pills, profile-wide badge, mode-mix delta tooltip, and 0/1-snapshot states.
  - `packages/web/src/styles.css` — styling aligned with existing dashboard cards and badges.
- **Verification Maps**:
  - `.agents/skills/verify-sf6-stats/features/corner-pressure.md` — new feature map (PR C).
  - `.agents/skills/verify-sf6-stats/features/README.md` — register `corner-pressure.md` (PR C).

---

## 6. Phased PR Breakdown & Verification Plan

### Implementation Progress Tracker

| PR | Scope | Title | Status | Branch / PR | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| PR A | Shared + Extension | `feat(shared,extension): parse & validate Buckler /play battle_stats snapshots` | ✅ Done | `pr-a-corner-pressure-capture` | Typed corner metrics + strict Zod schemas + piggybacked `/play.json` extraction. |
| PR B | Worker + D1 | `feat(worker): persist battle_stats snapshots & serve GET /api/play-stats` | ✅ Done | `pr-b-corner-pressure-worker` | Migration 0003, change-gated ingest dedup, `Cache-Tag` purge, `/api/play-stats`, and `/api/export.jsonl?type=play_stats`. |
| PR C | Web + Verification | `feat(web): add Corner Pressure KPI card, trend chart & runtime verification map` | ✅ Done | `pr-c-corner-pressure-web` | `KpiStrip` card, `CornerPressure` ECharts section, `seed-local.ts` synthetic snapshots, and `verify-sf6-stats` feature map. |

### PR Scope Breakdown

1. **PR A — `feat(shared,extension): parse & validate Buckler /play battle_stats snapshots`**
   - Add `BattleStatsExtraSchema`, `BattleStatsPayloadSchema`, `BattleStatsSnapshotSchema`, and `packages/shared/src/playStats.ts`.
   - Extend `parsePlayPagePayload()` and `hasDeliverableCaptureData()` without adding any extra Buckler HTTP fetch.
   - Unit tests verifying live `battle_stats` shape, strict stripping of unknown/text fields, derived metrics (`-7.7s`, `27.7%`), negative delta clamping, and non-fatal handling when `battle_stats` is missing.
2. **PR B — `feat(worker): persist battle_stats snapshots & serve GET /api/play-stats`**
   - Add `0003_battle_stats_snapshots.sql` with both `(my_cfn_id, phase_id, captured_at DESC, snapshot_id DESC)` and `(my_cfn_id, captured_at DESC, snapshot_id DESC)` indexes.
   - Implement change-gated dedup in `ingest.ts`, `Cache-Tag` purge on `battleStatsSnapshotsInserted > 0` in `index.ts`, `handlePlayStats()`, and `handleExportJsonl?type=play_stats` in `queries.ts`.
   - Unit tests covering identical-snapshot skip, Casual-only cache purge trigger, `phase`/`fromTs`/`toTs` filtering, prior-boundary delta calculation, and export pagination.
3. **PR C — `feat(web): add Corner Pressure KPI card, trend chart & runtime verification map`**
   - Add `fetchPlayStats()`, `KpiStrip` Corner Pressure card (click-to-scroll to `#corner-pressure`), and `CornerPressure` dual-line ECharts view with summary pills, `Profile-wide · Last 100 matches (all modes)` badge, mode-mix delta tooltip, and 0/1-snapshot states.
   - Update `seed-local.ts` with synthetic zero-PII `battle_stats_snapshots` spanning multiple dates/modes.
   - Add `.agents/skills/verify-sf6-stats/features/corner-pressure.md` and register it in `features/README.md`.

### Runtime Verification Plan

- **Local `workerd` / D1 checks** (PR B & PR C via `verify-sf6-stats`):
  - Run `migrate:local` + `seed:local` + `wrangler dev --local` against seeded local D1.
  - Assert `GET /api/play-stats` returns HTTP `200`, `Cache-Tag: sf6-read, sf6-play-stats`, `CDN-Cache-Control: public, max-age=3600`, `profileWide: true`, and valid derived metrics & deltas.
  - Verify `EXPLAIN QUERY PLAN` for `handlePlayStats()` uses `idx_battle_stats_cfn_phase_time` / `idx_battle_stats_cfn_time`.
  - Assert `POST /api/ingest` dedup: identical payload returns `battleStatsSnapshotsInserted: 0`; incremented play count inserts `1` row and triggers cache purge.
  - Assert `GET /api/export.jsonl?type=play_stats` enforces Bearer auth (`401` unauthenticated) and streams valid NDJSON rows authenticated.
- **Browser / DOM / console checks** (PR C via Chrome DevTools MCP):
  - `KpiStrip` Corner Pressure card renders expected Net Diff + sub-line and scrolls smoothly to `#corner-pressure`.
  - `CornerPressure` section displays the **`Profile-wide · Last 100 matches (all modes)`** badge, summary pills, and dual-line ECharts canvas with mode-mix tooltip.
  - Switching `char` or `oppControl` in `FilterBar` does **not** fire a `/api/play-stats` network request; switching `phase` or date range updates `/api/play-stats`.
  - Zero console errors and zero failed network requests.
- **Feature map updates**:
  - Add `.agents/skills/verify-sf6-stats/features/corner-pressure.md` and link it in `.agents/skills/verify-sf6-stats/features/README.md`.

### Verification Commands

```bash
bun run typecheck
bun run lint
bun run fmt:check
bun test
./.agents/skills/spec-status/scripts/check-spec-status.sh --ci
./.agents/skills/git-pr-workflow/scripts/check-public-safety.sh
```
