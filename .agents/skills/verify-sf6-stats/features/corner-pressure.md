# Feature Map: Corner Pressure (Profile-Wide `/play` Battle Stats)

## Owned Files & Entry Points

- UI: `packages/web/src/components/KpiStrip.tsx`, `packages/web/src/views/CornerPressure.tsx`, `packages/web/src/analytics/cornerPressureView.ts`
- Client & Types: `packages/web/src/api/client.ts` (`buildPlayStatsUrl`, `fetchPlayStats`), `packages/web/src/types.ts`
- Worker & D1: `packages/worker/migrations/0003_battle_stats_snapshots.sql`, `packages/worker/src/ingest.ts`, `packages/worker/src/queries.ts` (`handlePlayStats`, `handleExportJsonl?type=play_stats`), `packages/worker/src/index.ts`

## Fixture Expectations (`seed:local`)

- **6** deterministic zero-PII `battle_stats_snapshots` rows:
  - **1** Phase 13 snapshot (`corner_time_sec: 4.1`, `cornered_time_sec: 13.4`, `rank: 3320`, `casual: 3260`, `hub: 105`, `custom: 42`).
  - **5** Phase 14 snapshots spanning `today - 4d` through `today`, ending at `corner_time_sec: 4.8`, `cornered_time_sec: 12.5` (`cornerDiffSec: -7.7`, `cornerSharePct: 27.7`), `rank: 3350`, `casual: 3294`, `hub: 111`, `custom: 46`.
- `GET /api/play-stats` (auto-resolving Phase 14) returns `scope.profileWide: true`, `5` snapshots, `latest.cornerDiffSec: -7.7`, `latest.cornerSharePct: 27.7`, and positive prior-boundary deltas on `snapshots[0]` (referencing the Phase 13 row).
- `GET /api/play-stats?phase=13` returns `1` snapshot.

## Verification Steps

1. **API & Cache Headers (`workerd`)**:
   - `GET /api/play-stats` -> `200`, `Cache-Tag: sf6-read, sf6-play-stats`, `CDN-Cache-Control: public, max-age=3600`, `Vary: Origin`, `X-Content-Type-Options: nosniff`.
   - `GET /api/play-stats?phase=13` -> `200`, `1` snapshot.
   - `GET /api/export.jsonl?type=play_stats` -> `401` unauthenticated, `200` NDJSON (`6` lines) with Bearer `INGEST_TOKEN`.
   - `POST /api/ingest` dedup: identical `battleStats` payload returns `battleStatsSnapshotsInserted: 0`; incremented play count returns `battleStatsSnapshotsInserted: 1`.
2. **D1 Query Plan**:
   - Confirm `EXPLAIN QUERY PLAN` for `handlePlayStats()` uses `idx_battle_stats_cfn_phase_time` (numeric `phase`) and `idx_battle_stats_cfn_time` (`phase=all` and boundary row seek).
3. **UI (`KpiStrip` + `CornerPressure`)**:
   - `KpiStrip` renders the 6th **Corner Pressure** card showing `-7.7s` and `4.8s cornering · 12.5s cornered · 27.7% share`.
   - Clicking the **Corner Pressure** card link smoothly scrolls to `#corner-pressure` and moves focus to the section heading.
   - `CornerPressure` renders between `DailyPerformance` and `GameHistory` with the **`Profile-wide · Last 100 matches (all modes)`** badge, 5 summary pills, and a non-zero ECharts `<canvas>`.
   - Hover tooltip shows Cornering, Cornered, Net Diff, Corner Share %, and mode-mix delta (`+N Ranked · +M Casual · +K Hub · +J Custom`).
4. **FilterBar Scope Isolation**:
   - Changing `Character` (`ryu` -> `ken`) or `Opponent Control` (`all` -> `modern`) does **not** trigger a `/api/play-stats` network request.
   - Changing `Phase` (`14` -> `13`) or `From`/`To` dates **does** refetch `/api/play-stats`.
5. **Graceful 1-Snapshot & 0-Snapshot States**:
   - Phase `13` renders KPIs + single marker + *"1 snapshot captured — trend line appears after your next played session."*
   - A date range with no snapshots renders *"Sync Buckler once to start tracking Corner Pressure."*
