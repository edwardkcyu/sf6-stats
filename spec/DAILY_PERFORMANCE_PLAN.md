# Daily Performance Analytics — Design, Spec & Implementation Plan

> **Spec Status**: ✅ Done  
> **Spec Progress**: 3 / 3 PRs merged (PR A, PR B, PR C complete) · Last updated: 2026-12-13  
> **Spec Index**: [spec/README.md](./README.md) · **Related Specs**: [AUTOMATED_SYNC_PLAN.md](./AUTOMATED_SYNC_PLAN.md), [PLAY_STATS_MR_PLAN.md](./PLAY_STATS_MR_PLAN.md), [GAME_HISTORY_PLAN.md](./GAME_HISTORY_PLAN.md)

> **Target Profile**: CFN `1155748759` · Primary Character: `ryu` (`character_id: 1`)

---

## 1. Problem Statement & Goals

The v2 dashboard ([`KpiStrip.tsx`](../packages/web/src/components/KpiStrip.tsx), [`MrTrajectory.tsx`](../packages/web/src/views/MrTrajectory.tsx), and [`GameHistory.tsx`](../packages/web/src/views/GameHistory.tsx)) shows aggregate phase KPIs, a match-by-match MR/LP curve, and paginated match rows, but it does not directly answer *"How well did I play today or on each individual day?"*

Relying only on raw Net MR or Win % per day has two blind spots:
1. **Opponent strength is hidden**: Going 5W–5L against +100 MR stronger opponents is a strong performance day, whereas going 5W–5L against -100 MR opponents loses rating and underperforms Elo expectation.
2. **UTC date boundaries split local gaming sessions**: Queries using UTC `YYYY-MM-DD` bounds split daytime/evening sessions in `Pacific/Auckland` (UTC+12/+13) across two calendar days.

### Goals
1. **Pure TypeScript Daily Performance Engine (`@sf6-stats/shared`)**: Aggregate matches into browser-local IANA timezone calendar days (DST-safe) with deterministic, testable formulas.
2. **Multi-Signal Daily Metrics**: Compute daily **Net MR** (and **Net LP** fallback), **W-L-D / Win % & Games Played**, **Net MR / Game**, **Elo-Adjusted Win Edge** (`actualScoreRate - expectedAvgWinRate`, in percentage points), and **Implied Daily Elo Performance Rating (PR)** with average opponent MR and small-sample (`n < 5`) flagging.
3. **Zero Extra D1 Reads on Dashboard Load**: Reuse the `points` and `lpPoints` arrays already returned by `GET /api/trajectory`, while adding lightweight `fromTs`/`toTs` epoch-second bounds to `packages/worker` queries for accurate local-day drill-down and `FilterBar` date alignment.
4. **Dedicated Dashboard Surface & Drill-Down**: Add a **Today / Latest Day** highlight card in `KpiStrip`, a dedicated **Daily Performance** section (`MrTrajectory` -> `DailyPerformance` -> `GameHistory`) with an interactive ECharts bar/line chart and sortable day-by-day breakdown table, and click-to-pin day filtering (`?day=YYYY-MM-DD`) into `GameHistory`.

---

## 2. Architecture & Data Flow

```mermaid
flowchart LR
  D1["Cloudflare D1 (matches + phases)"] -->|"GET /api/trajectory"| Worker["Cloudflare Worker"]
  Worker -->|"points[] + lpPoints[]"| Engine["@sf6-stats/shared computeDailyPerformance() (local IANA timezone)"]
  Engine -->|"latestDay + todayDate"| KPI["KpiStrip (Today / Latest Day card)"]
  Engine -->|"days[] + summary"| Daily["DailyPerformance (ECharts chart + breakdown table)"]
  Daily -->|"click bar or row (?day=YYYY-MM-DD)"| Pin["App selectedDay state"]
  KPI -->|"click Today card"| Pin
  Pin -->|"localDayEpochBounds(day) -> fromTs & toTs"| HistoryAPI["GET /api/history?fromTs=...&toTs=..."]
  HistoryAPI --> History["GameHistory (pinned-day banner + filtered matches)"]
```

### Why Daily Bucketing Runs in `@sf6-stats/shared` (Client-Side over `/api/trajectory`)
- **Exact DST-aware local days**: Cloudflare Workers execute in UTC, and SQLite `date(..., 'localtime')` cannot apply browser IANA DST rules (such as `Pacific/Auckland` switching between NZDT `+13:00` and NZST `+12:00`) across multi-month historical phases.
- **Zero extra D1/Worker quota**: `GET /api/trajectory` already returns all MR `points` and LP `lpPoints` for the active filter scope. Pure TypeScript aggregation over 10,000 matches completes in `< 5 ms`.
- **Single source of truth**: Exporting `computeDailyPerformance()` from `@sf6-stats/shared` ensures web, unit tests, and any future CLI daily report share identical formulas.

---

## 3. Metric Definitions, Formulas & Edge Cases

### A. Local Day Bucketing (`formatLocalDateKey` & `localDayEpochBounds`)
- **`formatLocalDateKey(playedAtSec: number, timeZone?: string): string`**:
  Uses a cached `Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })` and `.formatToParts(new Date(playedAtSec * 1000))` to deterministically produce `"YYYY-MM-DD"` independent of engine locale punctuation.
- **`localDayEpochBounds(dateStr: string): { fromTs: number; toTs: number }`**:
  Computes midnight-to-midnight Unix epoch seconds in the browser's local timezone:
  - `startSec = Math.floor(new Date(y, m - 1, d, 0, 0, 0, 0).getTime() / 1000)`
  - `endSec = Math.floor(new Date(y, m - 1, d + 1, 0, 0, 0, 0).getTime() / 1000) - 1`
  This handles 23-hour spring-forward and 25-hour fall-back DST days accurately.

### B. Volume & Win Rate
- `matches = mrMatches + lpMatches`, broken down into `wins`, `losses`, `draws`.
- `winRatePct = matches > 0 ? Math.round((wins / matches) * 1000) / 10 : null` (matching `OverviewKpis` in `packages/worker/src/queries.ts`).

### C. Daily Net MR & Range (Phase-Reset & Multi-Char Safe)
- **`netMr`**: Sum of `mrDelta` across all settled MR matches (`mrDelta !== null`) on that day; `null` if `settledMrMatches === 0`. Never computed as `endMr - startMr`, preventing corrupted deltas across 3-month `phase_id` resets or `char=all` multi-character days.
- **`unsettledMrMatches`**: Count of MR matches on that day where `mrDelta === null` (newest tail match awaiting next game or `/play` snapshot). Never fabricates a client-side delta from unlinked `latestProfileMr`.
- **`netMrPerGame`**: `settledMrMatches > 0 ? Math.round((netMr / settledMrMatches) * 10) / 10 : null`.
- **`startMr`, `endMr`, `peakMr`, `lowMr`**: Populated when all MR matches on that day belong to a single `(myCharId, phaseId)` stream; set to `null` with `hasPhaseBoundary` / `hasMultiChar` flags when a day spans a phase reset or multiple characters.
- **Parallel LP fields**: `netLp` (sum of settled `lpDelta`), `startLp`, `endLp` (populated when single-character).

### D. Daily Elo-Adjusted Win Edge (`eloEdgePct`)
- **Eligible matches (`eloEligibleMatches`)**: MR matches with `mrBefore !== null && mrBefore > 0 && oppMr !== null && oppMr > 0`.
- When `eloEligibleMatches === 0` (e.g., LP-only days or days missing opponent MR), both `expectedWinRatePct` and `eloEdgePct` are `null` (retaining all LP metrics for that day) and `eloAdjustedEdge()` is not called.
- Otherwise, reuses `expectedWinRate(mrBefore, oppMr)` and `eloAdjustedEdge(actualScoreRate, expectedAvgWinRate)` from [`packages/shared/src/elo.ts`](../packages/shared/src/elo.ts):
  - Match score counts draws as `0.5` (`WIN = 1`, `DRAW = 0.5`, `LOSS = 0`), matching `estimatedMrDelta()`.
  - `expectedWinRatePct = Math.round(expectedAvgWinRate * 1000) / 10`
  - `eloEdgePct = Math.round(eloAdjustedEdge(actualScoreRate, expectedAvgWinRate) * 1000) / 10` (percentage points, e.g., `+8.4` or `-6.2`).

### E. Implied Daily Elo Performance Rating (`performanceRating`)
- When `eloEligibleMatches === 0`, both `avgOppMr` and `performanceRating` are `null`.
- Otherwise, linear Elo TPR over eligible MR matches:
  - `avgOppMr = Math.round(sum(oppMr) / eloEligibleMatches)`
  - `performanceRating = Math.round(avgOppMr + SF6_MR_ELO_SCALE * ((eloWins - eloLosses) / eloEligibleMatches))`
  (equivalent to `avgOppMr + 400 * (2 * actualScoreRate - 1)` with `SF6_MR_ELO_SCALE = 400`).
- When defined, `performanceRating` is always finite and bounded within `[avgOppMr - 400, avgOppMr + 400]`, avoiding `+Infinity`/`-Infinity` divergence on 100% or 0% days.
- `isLowSample = eloEligibleMatches > 0 && eloEligibleMatches < 5`: surfaces a subtle `(n<5)` indicator in the breakdown table and tooltip so 1–4 game days are not over-interpreted.

### F. Aggregate Daily Summary (`DailyPerformanceSummary`)
- `days`: chronological ascending `DailyPerformanceRow[]` (active days with `>= 1` match).
- `latestDay`: most recent active day (`days[days.length - 1] ?? null`), plus `todayDate` (`YYYY-MM-DD` in active timezone) and `latestDayIsToday: boolean`.
- `activeDays`, `greenDays`, `redDays`, `flatDays` (classified by `netMr`, or `netLp` when a day has no MR matches), `avgGamesPerDay`, `avgNetMrPerDay`, `bestDay`, `worstDay`, `currentGreenStreak`, and `bestGreenStreak`.

---

## 4. Worker API & Dashboard UX Specification

### A. Worker Query Extension (`packages/worker/src/queries.ts`)
- Add optional `fromTs` and `toTs` (non-negative integer Unix epoch seconds) to `parseCommonFilters` for `GET /api/trajectory` and `GET /api/history`.
- **Validation rules** (throw `QueryParamError` -> HTTP `400`):
  - Both `fromTs` and `toTs` must be non-negative safe integers.
  - Reject conflicting pairs (`from` + `fromTs`, or `to` + `toTs`).
  - Reject `fromTs > toTs` (and when both bounds resolve, `fromSec > toSec`).
- Preserves full backwards compatibility for existing `from=YYYY-MM-DD` and `to=YYYY-MM-DD` callers.
- Requires **no D1 schema migrations** (reuses existing `played_at` indexes).

### B. `KpiStrip` — Today / Latest Day Highlight Card
- Responsive 5-card grid (5 columns on wide desktop, 2–3 columns on tablet, 1–2 on mobile).
- Header reads `"Today"` when `latestDayIsToday` is `true`, otherwise `"Latest Day · MMM D"`.
- Headline shows signed `Net MR` (or `Net LP` for an LP-only day, or `Pending` if all today's MR games are unsettled).
- Subtext shows `W–L (Win%) · Edge +/-X.X% · NNNN PR` (or LP summary).
- Clicking the card pins/scrolls to that day in `GameHistory`.

### C. Dedicated `DailyPerformance` View (`packages/web/src/views/DailyPerformance.tsx`)
- Placed between `MrTrajectory` and `GameHistory` in [`App.tsx`](../packages/web/src/App.tsx).
- Header displays active IANA timezone label, active days / green-vs-red split, avg games/day, and best green streak.
- ECharts chart (register `BarChart` in [`EChart.tsx`](../packages/web/src/components/EChart.tsx) + optional `onClick` callback) with a segmented metric toggle:
  - **Net MR** (default; auto-switches to **Net LP** when scope is LP-only): diverging bar chart (`> 0` win green, `< 0` loss red, `0` neutral) + zero `markLine` + optional 7-day moving average line.
  - **Performance Rating**: Daily PR series vs Avg Opponent MR reference line (low-sample `< 5` days visually distinguished).
  - **Elo Edge (%)**: diverging bar chart of `eloEdgePct` around `0%`.
- Interactive tooltip displaying full day breakdown (date, games, W-L-D, Net MR, Start->End MR, Elo Edge vs Expected %, PR vs Avg Opp MR, and low-sample/unsettled/phase-reset notes).
- Sortable Day-by-Day Breakdown Table (default newest first, expandable/paginated beyond 14 rows):
  - Columns: `Date`, `Games`, `Record` (W-L / Win%), `Net MR` (with Start->End subtext), `MR/Game`, `Elo Edge`, `Perf Rating` (with Avg Opp MR subtext).
  - Clicking any chart bar or table row pins/unpins that local day (`selectedDay`).

### D. Interactive Day Drill-Down & `FilterBar` Local-Timezone Alignment
- Extend [`urlState.ts`](../packages/web/src/analytics/urlState.ts) to sync `?day=YYYY-MM-DD` alongside `?rival=<cfnId>` (validating strict calendar dates).
- Selecting a day pins `selectedDay` in `App.tsx` (without shrinking the `DailyPerformance` chart/table), passes local `[fromTs, toTs]` to `GET /api/history`, resets history page to `1`, and shows a pinned-day context banner in `GameHistory` with a `"Clear day"` action.
- Update [`client.ts`](../packages/web/src/api/client.ts) so `FilterBar` `dateFrom`/`dateTo` send local `fromTs`/`toTs` (using `localDayEpochBounds`), ensuring global date filtering matches browser local calendar days consistently across the app (and intersecting gracefully when both `FilterBar` date range and `selectedDay` are active).

---

## 5. Domain, Privacy & Stack Invariants

Compliance with [`AGENTS.md`](../AGENTS.md):
- **Public-Repo Privacy**: No secrets, cookies, `INGEST_TOKEN`, `.env*`, `.dev.vars*`, `.wrangler/`, or `data/` files committed; no personal notes exported.
- **Pure Bun & `workerd` Stack**: Pure TypeScript in `@sf6-stats/shared`, Web Standard APIs + D1 in `packages/worker`, verified with `bun test`, `bun run typecheck`, and `bun run build:web`.
- **SF6 Domain Rules**: `replay_id` idempotency unchanged; `netMr` strictly sums intra-`phase_id` `mr_delta` (never crosses Phase resets); unsettled tail matches never fabricate synthetic MR deltas; browser-authenticated Buckler capture flow untouched.

---

## 6. Package-by-Package File Changes

- **`packages/shared`**:
  - Create `src/daily.ts` (`formatLocalDateKey`, `localDayEpochBounds`, `computeDailyPerformance`, and exported types `DailyMatchInput`, `DailyLpMatchInput`, `DailyPerformanceRow`, `DailyPerformanceSummary`).
  - Export `./daily` from `src/index.ts`.
  - Add unit tests in `test/daily.test.ts` (DST transitions, `Pacific/Auckland`, phase resets, multi-char days, unsettled tail matches, draws, LP-only days, low-sample TPR).
- **`packages/worker`**:
  - Update `src/queries.ts` (`parseCommonFilters` support and validation for `fromTs`/`toTs`).
  - Add query validation and epoch-bound tests in `test/queries.test.ts`.
- **`packages/web`**:
  - Update `src/types.ts` (day filter/UI types).
  - Update `src/components/EChart.tsx` (register `BarChart`, add optional click handler).
  - Update `src/components/KpiStrip.tsx` (add Today / Latest Day highlight card).
  - Create `src/views/DailyPerformance.tsx` (ECharts daily chart + sortable breakdown table).
  - Update `src/views/GameHistory.tsx` (pinned-day context banner + Clear day action).
  - Update `src/analytics/urlState.ts` (`?day=YYYY-MM-DD` parsing & serialization).
  - Update `src/api/client.ts` (`fromTs`/`toTs` support for local `FilterBar` bounds and pinned-day history queries).
  - Update `src/App.tsx` & `src/styles.css` (wire `computeDailyPerformance`, `selectedDay` drill-down, 5-card KPI grid, Daily Performance layout).
  - Add web unit tests under `packages/web/test/`.
- **`packages/cli` & `packages/extension`**:
  - No changes required; any future CLI daily report can import `computeDailyPerformance` directly from `@sf6-stats/shared`.

---

## 7. Phased PR Breakdown & Verification Plan

### Implementation Progress Tracker

| PR | Scope | Title | Status | Branch / PR | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| PR A | Shared + Worker | `feat(shared,worker): add daily performance engine and epoch-bounded date filtering` | ✅ Done | pr-a-daily-performance-engine | Pure TS `computeDailyPerformance()` + DST-safe local day helpers in `@sf6-stats/shared`, plus validated `fromTs`/`toTs` query params in `packages/worker`. |
| PR B | Web | `feat(web): add Daily Performance chart, breakdown table, and Today KPI card` | ✅ Done | pr-b-daily-performance-ui | Registers `BarChart` in `EChart`, adds `DailyPerformance` view (`Net MR` / `Performance Rating` / `Elo Edge` chart + sortable daily table), and adds Today/Latest Day card to `KpiStrip`. |
| PR C | Web | `feat(web): wire local-day drill-down and local-timezone FilterBar bounds` | ✅ Done | pr-c-daily-performance-drilldown | Adds `?day=YYYY-MM-DD` URL sync, click-to-pin day filtering in `GameHistory` with pinned-day banner, and local `fromTs`/`toTs` conversion for `FilterBar` date inputs. |

### PR Scope Breakdown

1. **PR A — `feat(shared,worker): add daily performance engine and epoch-bounded date filtering`**
   - Implement `computeDailyPerformance()`, `formatLocalDateKey()`, and `localDayEpochBounds()` in `packages/shared/src/daily.ts` and export from `packages/shared/src/index.ts`.
   - Add `fromTs`/`toTs` query param parsing and `QueryParamError` validation in `packages/worker/src/queries.ts`.
   - Acceptance criteria: `bun test` covers DST boundaries (`Pacific/Auckland`), phase resets, multi-char days, unsettled tail matches, Elo edge/TPR math, and Worker `fromTs`/`toTs` validation.

2. **PR B — `feat(web): add Daily Performance chart, breakdown table, and Today KPI card`**
   - Register `BarChart` and optional click callback in `packages/web/src/components/EChart.tsx`.
   - Add `DailyPerformance` view (`packages/web/src/views/DailyPerformance.tsx`) with `Net MR` (or `Net LP`), `Performance Rating`, and `Elo Edge (%)` chart modes plus sortable day-by-day breakdown table.
   - Add the Today / Latest Day card to `packages/web/src/components/KpiStrip.tsx` and wire into `packages/web/src/App.tsx`.
   - Acceptance criteria: Dashboard renders 5-card KPI strip and Daily Performance section with zero extra API requests on load; `bun run build:web` and `bun run typecheck` pass.

3. **PR C — `feat(web): wire local-day drill-down and local-timezone FilterBar bounds`**
   - Extend `packages/web/src/analytics/urlState.ts` with `?day=YYYY-MM-DD` and update `packages/web/src/api/client.ts` to send local `fromTs`/`toTs` bounds.
   - Wire `selectedDay` click-to-pin drill-down from `DailyPerformance` / `KpiStrip` into `GameHistory` with a pinned-day banner and clear action.
   - Acceptance criteria: Clicking any day filters `GameHistory` to that exact local calendar day without shrinking the `DailyPerformance` chart/table; URL state round-trips cleanly.

### Verification Commands

```bash
bun run typecheck
bun test
bun run build:web
./.agents/skills/spec-status/scripts/check-spec-status.sh --ci
```
