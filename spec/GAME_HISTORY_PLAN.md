# Full Game History View (First Page) — Design, Spec & Implementation Plan

> **Spec Status**: 👀 In Review  
> **Spec Progress**: 2 / 3 PRs merged (PR C in review) · Last updated: 2026-12-08  
> **Spec Index**: [spec/README.md](./README.md) · **Related Specs**: [PLAN.md](./PLAN.md), [PLAY_STATS_MR_PLAN.md](./PLAY_STATS_MR_PLAN.md) · **Target Profile**: CFN `1155748759` (`ryu`)

---

## 1. Problem Statement & Product Goals

In [`packages/web/src/App.tsx`](../packages/web/src/App.tsx), the web dashboard currently opens on the `Overview` tab (`MR Trajectory` + `Matchup Matrix`), and all eight existing views aggregate matches into charts or grouped tables. There is no chronological, match-by-match log in the web UI where a player can inspect every individual ranked game, see who they fought, and trace exact MR gains and losses per game.

### Core Product Goals

1. **Full Game History Tracking (100k-Scale)**:
   - Provide a chronological (newest-first) match-by-match table covering 100% of archived games up to 100,000 rows using DuckDB-WASM SQL pagination (`LIMIT` / `OFFSET`), never rendering unbounded DOM rows.
2. **Rival Visibility & Cross-Drilldown**:
   - Clearly identify every opponent/rival per match: `opp_latest_name`, alias badge when `opp_name_snapshot !== opp_latest_name`, immutable `opp_cfn_id`, `opp_char_id` + `opp_control_type`, `opp_mr`, and a lifetime H2H badge for recurring opponents (`lifeGames >= 2`).
   - Support 1-click drill-down to filter all games against a specific rival both within `Game History` and from [`RivalsTable.tsx`](../packages/web/src/views/RivalsTable.tsx).
3. **Clear MR Change Tracking**:
   - Display per-game MR transitions (`my_mr_before → my_mr_after`), signed `mr_delta` (`+9`, `-8`, `0`), opponent MR & Elo expectation tooltip (`estimatedMrDelta` from [`elo.ts`](../packages/shared/src/elo.ts)), honest handling of unsettled tail matches (`my_mr_after === null` → `pending`), and graceful fallback to `LP` transitions (`my_lp_before → my_lp_after`, `lp_delta`) when `rating_type === "LP"`.
   - Never compute or blend MR deltas across SF6 3-month Phase resets (`phase_id` boundaries).
4. **First Page Default & Instant Paint**:
   - Make `Game History` the first tab in `TAB_ITEMS` and the default landing page (`activeTab = "history"`).
   - Back initial page paint with a lightweight public `recentMatches` slice in `data/export/summary.json` so the latest 25 games render immediately while DuckDB-WASM initializes `matches.parquet` in the background.

---

## 2. Architecture & Data Flow (Zero Parquet Schema Migration)

```mermaid
flowchart LR
    SQLite[("data/sf6_stats.db (SQLite 3 WAL)")] --> Export["sf6 export (packages/cli/src/commands/export.ts)"]
    Export --> Summary["data/export/summary.json (+ recentMatches[0..24] + H2H counts)"]
    Export --> Parquet["data/export/matches.parquet (existing 36-column schema)"]

    Summary -->|"1. Instant First Paint (< 50 ms)"| Shell["App.tsx (activeTab = 'history')"]
    Parquet -->|"2. Background Init (DuckDB-WASM)"| DuckDB["createDashboardDb()"]
    DuckDB -->|"3. Seamless Upgrade (Paginated 100k SQL)"| Shell
```

### Zero Parquet Schema Migration

All match, rating, set, session, and rival columns required by `Game History` **already exist** in `EXPORT_PARQUET_COLUMNS` ([`packages/cli/src/commands/export.ts`](../packages/cli/src/commands/export.ts)):

- **Match & Timing**: `replay_id`, `played_at`, `phase_id`, `season`, `phase_name`, `patch_version`, `session_id`, `set_id`, `game_in_set`, `set_outcome`
- **Player & Outcome**: `my_char_id`, `my_side`, `result`, `rounds_won`, `rounds_lost`, `round_finishes`
- **Rating Transitions**: `rating_type`, `my_mr_before`, `my_mr_after`, `mr_delta`, `my_lp_before`, `my_lp_after`, `lp_delta`
- **Opponent / Rival**: `opp_cfn_id`, `opp_name_snapshot`, `opp_latest_name`, `opp_char_id`, `opp_control_type`, `opp_mr`, `opp_lp`

No changes to `EXPORT_PARQUET_COLUMNS` or `matches.parquet` are needed.

### Public Repository Privacy Invariants

Per `AGENTS.md`, `edwardkcyu/sf6-stats` is a **public GitHub repository**:
- `data/private/notes.json` (`players.is_rival`, `players.notes`, `matches.notes`, `matches.tags`, `sessions.notes`, `sessions.focus_goal`) **must never** enter `summary.json` or `matches.parquet`.
- Public "Rival" identity in the web UI is derived strictly from objective public CFN telemetry (`opp_cfn_id`, `opp_latest_name`, `opp_name_snapshot`, and objective lifetime H2H counts computed from `matches.parquet`).

---

## 3. Data Contracts & Query Specification

### 3.1 `summary.json` Addition (`ExportRecentMatch` & `SummaryRecentMatch`)

Extend `ExportSummary` in [`packages/cli/src/commands/export.ts`](../packages/cli/src/commands/export.ts) and `SummaryJson` in [`packages/web/src/types.ts`](../packages/web/src/types.ts) with an optional `recentMatches` array (latest 25 matches in `activePhaseScope`, ordered newest-first) and optional `recentMatchSessions` / per-match H2H metadata so initial paint is rich and accurate before DuckDB-WASM finishes loading:

```ts
/** Public recent match entry in `data/export/summary.json` for instant first-page paint. */
export interface ExportRecentMatch {
  replayId: string;
  playedAt: number;
  phaseId: number;
  phaseName: string;
  patchVersion: string;
  sessionId: string;
  setId: string;
  gameInSet: number;
  setOutcome: SetOutcome;
  myCharId: string;
  mySide: number | null;
  result: MatchResult;
  roundsWon: number;
  roundsLost: number;
  roundFinishes: string | null;
  ratingType: "MR" | "LP";
  myMrBefore: number | null;
  myMrAfter: number | null;
  mrDelta: number | null;
  myLpBefore: number | null;
  myLpAfter: number | null;
  lpDelta: number | null;
  oppCfnId: number;
  oppNameSnapshot: string;
  oppLatestName: string;
  oppCharId: string;
  oppControlType: ControlType;
  oppMr: number | null;
  oppLp: number | null;
  oppLifeGames: number;
  oppLifeWins: number;
  oppLifeLosses: number;
  oppLifeDraws: number;
  oppLifeNetMr: number;
  oppAliasCount: number;
  sessionStartedAt: number;
  sessionEndedAt: number;
  sessionGames: number;
  sessionWins: number;
  sessionLosses: number;
  sessionDraws: number;
  sessionNetMr: number;
}
```

- **Payload Budget**: ~6–8 KB uncompressed (~1.5 KB gzipped) for 25 matches.
- **Backward Compatibility**: `recentMatches?: SummaryRecentMatch[]` is optional on `SummaryJson` so older `summary.json` snapshots remain valid and fall back cleanly to the loading state until DuckDB-WASM is ready.

### 3.2 Web Types (`packages/web/src/types.ts`)

```ts
export type GameHistoryResultFilter = "all" | "win" | "loss" | "draw";

export type GameHistorySortKey = "playedAt" | "mrDelta" | "myMrAfter" | "oppMr";

export interface GameHistoryQueryOptions {
  searchQuery: string;
  resultFilter: GameHistoryResultFilter;
  rivalCfnId: number | null;
  recurringOnly: boolean;
  sortKey: GameHistorySortKey;
  sortDirection: SortDirection;
  page: number;
  pageSize: 25 | 50 | 100;
}

export interface GameHistoryRow {
  replayId: string;
  playedAt: number;
  phaseId: number;
  phaseName: string;
  patchVersion: string;
  sessionId: string;
  setId: string;
  gameInSet: number;
  setOutcome: SetOutcome;
  myCharId: string;
  mySide: number | null;
  result: MatchResult;
  roundsWon: number;
  roundsLost: number;
  roundFinishes: string | null;
  ratingType: "MR" | "LP";
  myMrBefore: number | null;
  myMrAfter: number | null;
  mrDelta: number | null;
  myLpBefore: number | null;
  myLpAfter: number | null;
  lpDelta: number | null;
  oppCfnId: number;
  oppNameSnapshot: string;
  oppLatestName: string;
  oppCharId: string;
  oppControlType: ControlType;
  oppMr: number | null;
  oppLp: number | null;
  oppLifeGames: number;
  oppLifeWins: number;
  oppLifeLosses: number;
  oppLifeDraws: number;
  oppLifeNetMr: number;
  oppAliasCount: number;
}

export interface GameHistorySessionMeta {
  sessionId: string;
  startedAt: number;
  endedAt: number;
  games: number;
  wins: number;
  losses: number;
  draws: number;
  netMr: number;
}

export interface GameHistorySummary {
  totalMatches: number;
  wins: number;
  losses: number;
  draws: number;
  netMr: number;
  pinnedRival: {
    cfnId: number;
    latestName: string;
    primaryCharId: string;
    primaryControlType: ControlType;
    lifeGames: number;
    lifeWins: number;
    lifeLosses: number;
    lifeDraws: number;
    lifeNetMr: number;
  } | null;
}

export interface GameHistoryPage {
  rows: GameHistoryRow[];
  sessions: Record<string, GameHistorySessionMeta>;
}
```

### 3.3 DuckDB-WASM Parameterized SQL Queries (`packages/web/src/db/queries.ts`)

Add two parameterized query builders and mappers to [`packages/web/src/db/queries.ts`](../packages/web/src/db/queries.ts) and expose them on `DashboardDb` in [`packages/web/src/db/duckdb.ts`](../packages/web/src/db/duckdb.ts):

1. **`buildGameHistorySummaryQuery(filters, options)`**:
   - Returns `total_matches`, `wins`, `losses`, `draws`, `net_mr`.
   - When `options.rivalCfnId !== null`, also runs or includes a single-row lifetime summary for `opp_cfn_id = ?` (scoped by `filters.charId` when `filters.charId !== "all"`, matching `buildRivalsQuery`) to populate the Pinned Rival Context Banner.
2. **`buildGameHistoryPageQuery(filters, options)`**:
   - Reuses `buildFilterWhereClause(filters)` with positional `?` parameters.
   - Appends history-specific `WHERE` predicates safely:
     - `resultFilter`: `result = 1` (`"win"`), `result = 0` (`"loss"`), or `result = 2` (`"draw"`).
     - `rivalCfnId`: `opp_cfn_id = ?`.
     - `searchQuery`: case-insensitive substring match (`CONTAINS(LOWER(...), ?)`) across `opp_latest_name`, `opp_name_snapshot`, `CAST(opp_cfn_id AS VARCHAR)`, `opp_char_id`, `replay_id`, plus `CHARACTER_DISPLAY_NAMES` slug expansion (same pattern as `buildRivalsQuery`).
   - Strict `ORDER BY` allowlist (never interpolating raw user strings):
     - `"playedAt"` → `played_at ${dir}, replay_id ${dir}`
     - `"mrDelta"` → `mr_delta ${dir} NULLS LAST, played_at DESC, replay_id DESC`
     - `"myMrAfter"` → `COALESCE(my_mr_after, my_mr_before) ${dir} NULLS LAST, played_at DESC, replay_id DESC`
     - `"oppMr"` → `opp_mr ${dir} NULLS LAST, played_at DESC, replay_id DESC`
   - **Pagination & Scoped Joins**:
     - When `recurringOnly === false`, paginate `filtered_matches` first (`LIMIT ? OFFSET ?`), then compute `opp_lifetime` only for `SELECT DISTINCT opp_cfn_id FROM paged_matches` and `session_rollups` only for `SELECT DISTINCT session_id FROM paged_matches`.
     - When `recurringOnly === true`, compute `recurring_opps` (`HAVING COUNT(*) >= 2`, scoped by `filters.charId` when active) before `LIMIT ? OFFSET ?`, then join `session_rollups` for the paged `session_id`s.
   - **BigInt & Type Safety**:
     - Cast `INT64` columns (`played_at`, `opp_cfn_id`) as `DOUBLE` and counts/sums as `INTEGER`, matching `mapMrTrajectoryRows` and `mapRivalRows`.
   - **100k-Row Performance Target**: `< 15 ms` per page query in DuckDB-WASM.

```sql
-- Representative structure of buildGameHistoryPageQuery (recurringOnly = false)
WITH filtered_matches AS (
  SELECT *
  FROM matches
  /* buildFilterWhereClause(filters) + resultFilter + rivalCfnId + searchQuery */
),
paged_matches AS (
  SELECT *
  FROM filtered_matches
  ORDER BY /* strict allowlisted column */
  LIMIT ? OFFSET ?
),
opp_lifetime AS (
  SELECT
    CAST(m.opp_cfn_id AS DOUBLE) AS opp_cfn_id,
    CAST(COUNT(*) AS INTEGER) AS opp_life_games,
    CAST(COALESCE(SUM(CASE WHEN m.result = 1 THEN 1 ELSE 0 END), 0) AS INTEGER) AS opp_life_wins,
    CAST(COALESCE(SUM(CASE WHEN m.result = 0 THEN 1 ELSE 0 END), 0) AS INTEGER) AS opp_life_losses,
    CAST(COALESCE(SUM(CASE WHEN m.result = 2 THEN 1 ELSE 0 END), 0) AS INTEGER) AS opp_life_draws,
    CAST(COALESCE(SUM(m.mr_delta), 0) AS INTEGER) AS opp_life_net_mr,
    CAST(COUNT(DISTINCT m.opp_name_snapshot) AS INTEGER) AS opp_alias_count
  FROM matches m
  WHERE m.opp_cfn_id IN (SELECT DISTINCT opp_cfn_id FROM paged_matches)
    /* + AND m.my_char_id = ? when filters.charId !== 'all' */
  GROUP BY m.opp_cfn_id
),
session_rollups AS (
  SELECT
    session_id,
    CAST(MIN(played_at) AS DOUBLE) AS session_started_at,
    CAST(MAX(played_at) AS DOUBLE) AS session_ended_at,
    CAST(COUNT(*) AS INTEGER) AS session_games,
    CAST(COALESCE(SUM(CASE WHEN result = 1 THEN 1 ELSE 0 END), 0) AS INTEGER) AS session_wins,
    CAST(COALESCE(SUM(CASE WHEN result = 0 THEN 1 ELSE 0 END), 0) AS INTEGER) AS session_losses,
    CAST(COALESCE(SUM(CASE WHEN result = 2 THEN 1 ELSE 0 END), 0) AS INTEGER) AS session_draws,
    CAST(COALESCE(SUM(mr_delta), 0) AS INTEGER) AS session_net_mr
  FROM matches
  WHERE session_id IN (SELECT DISTINCT session_id FROM paged_matches)
  GROUP BY session_id
)
SELECT
  pm.replay_id,
  CAST(pm.played_at AS DOUBLE) AS played_at,
  CAST(pm.phase_id AS INTEGER) AS phase_id,
  pm.phase_name,
  pm.patch_version,
  pm.session_id,
  pm.set_id,
  CAST(pm.game_in_set AS INTEGER) AS game_in_set,
  pm.set_outcome,
  pm.my_char_id,
  CAST(pm.my_side AS INTEGER) AS my_side,
  CAST(pm.result AS INTEGER) AS result,
  CAST(pm.rounds_won AS INTEGER) AS rounds_won,
  CAST(pm.rounds_lost AS INTEGER) AS rounds_lost,
  pm.round_finishes,
  pm.rating_type,
  CAST(pm.my_mr_before AS INTEGER) AS my_mr_before,
  CAST(pm.my_mr_after AS INTEGER) AS my_mr_after,
  CAST(pm.mr_delta AS INTEGER) AS mr_delta,
  CAST(pm.my_lp_before AS INTEGER) AS my_lp_before,
  CAST(pm.my_lp_after AS INTEGER) AS my_lp_after,
  CAST(pm.lp_delta AS INTEGER) AS lp_delta,
  CAST(pm.opp_cfn_id AS DOUBLE) AS opp_cfn_id,
  pm.opp_name_snapshot,
  pm.opp_latest_name,
  pm.opp_char_id,
  pm.opp_control_type,
  CAST(pm.opp_mr AS INTEGER) AS opp_mr,
  CAST(pm.opp_lp AS INTEGER) AS opp_lp,
  ol.opp_life_games,
  ol.opp_life_wins,
  ol.opp_life_losses,
  ol.opp_life_draws,
  ol.opp_life_net_mr,
  ol.opp_alias_count,
  sr.session_started_at,
  sr.session_ended_at,
  sr.session_games,
  sr.session_wins,
  sr.session_losses,
  sr.session_draws,
  sr.session_net_mr
FROM paged_matches pm
JOIN opp_lifetime ol ON ol.opp_cfn_id = CAST(pm.opp_cfn_id AS DOUBLE)
JOIN session_rollups sr ON sr.session_id = pm.session_id
ORDER BY /* same allowlisted ORDER BY */
```

---

## 4. UI / UX & First-Page Navigation Specification

### 4.1 Navigation & URL State (`packages/web/src/App.tsx`)

1. Add `"history"` to `ActiveTab` and place `Game History` as the **first tab** in `TAB_ITEMS`:
   1. `Game History` (`"history"`, **default first page**)
   2. `Overview` (`"overview"`)
   3. `MR Trajectory` (`"trajectory"`)
   4. `Matchup Matrix` (`"matchups"`)
   5. `FT2 Adaptation` (`"adaptation"`)
   6. `1P vs 2P` (`"sides"`)
   7. `Round Finishes` (`"finishes"`)
   8. `Session Stamina` (`"stamina"`)
   9. `Regional Rivals` (`"rivals"`)
2. **URL Query Param Sync**:
   - Read initial `tab` (`?tab=history`, falling back to `"history"` when missing or invalid) and `rival` (`?rival=<cfnId>`, positive integer) from `window.location.search`.
   - Sync tab switches and rival drill-downs via `window.history.pushState` / `replaceState` and listen to `popstate` so browser Back/Forward works naturally.
3. **Global Shell**:
   - Keep [`FilterBar`](../packages/web/src/components/FilterBar.tsx) and [`KpiStrip`](../packages/web/src/components/KpiStrip.tsx) above `GameHistory` so global character, phase, patch, control-type, and date filters apply consistently across all tabs.

### 4.2 Game History Panel Anatomy (`packages/web/src/views/GameHistory.tsx` — *new*)

- **Toolbar Controls**:
  - Search input (`150 ms` debounced) matching rival name, alias, CFN ID, character, or `replay_id`.
  - Result filter segmented pills (`All` / `Wins` / `Losses`).
  - `Recurring rivals (2+)` checkbox toggle.
  - Page size selector (`25` / `50` / `100`).
- **Pinned Rival Context Banner** (rendered when `rivalCfnId !== null`):
  - Displays rival `latestName`, `CFN <id>`, primary character + control type, lifetime H2H (`W–L`, `Win%`, `Net MR`), current-filter H2H, and a `Clear rival` button.
- **Table Columns Specification**:

| Column | Content & Formatting | Align | Sortable | Notes / Edge Cases |
| :--- | :--- | :--- | :--- | :--- |
| **Played** | `formatUnixDateTime(playedAt)` | Left | `playedAt` | Primary chronological sort (`DESC` default) |
| **Result & Rounds** | `WIN` / `LOSS` / `DRAW` pill + `roundsWon–roundsLost` + side (`1P`/`2P`) | Left | No | Uses `tone-win` / `tone-loss` / `tone-muted` |
| **Rival** | Clickable `oppLatestName` button + `CFN <id>` + alias badge + H2H badge (`3W–1L` when `oppLifeGames >= 2`) | Left | No | Sticky left column (`opp-cell`); clicking pins `rivalCfnId` |
| **Matchup** | `myCharId` vs `oppCharId` + `oppControlType` pill | Left | No | `formatCharacterName` + `.control-pill` |
| **Rival MR** | `oppMr` (or `oppLp` if `LP`) | Right | `oppMr` | `—` when null |
| **MR Transition** | `myMrBefore → myMrAfter` | Right | `myMrAfter` | `1244 → pending` if tail unsettled; `LP` fallback if `ratingType === "LP"` |
| **Δ MR** | Signed `mrDelta` (`+9`, `-8`, `0`) | Right | `mrDelta` | Tooltip shows Elo expected delta (`estimatedMrDelta`); `pending` if null |
| **FT2 Set** | `G1`/`G2`/`G3` + `setOutcome` badge (`FT2 W`, `FT2 L`, `1&D W`, `1&D L`, `DRAW`) | Left | No | Connected by vertical set-bracket rail when sorted by `playedAt` |
| **Replay** | Monospace `replayId` copy button | Right | No | Copies ID to clipboard and announces via `role="status"` |

- **Visual Grouping**:
  - **Session Divider Rows (`session-divider-row`)**: Rendered between distinct `sessionId` groups when `sortKey === "playedAt"`, showing session start timestamp, total games, W–L record, and session net MR from `sessions[sessionId]`.
  - **FT2 Set Bracket Rail**: Consecutive rows sharing `setId` (when `sortKey === "playedAt"`) receive `set-group-start`, `set-group-mid`, or `set-group-end` classes for a subtle left accent rail.
- **MR / LP / Pending Rendering Rules**:

| Match State | MR Transition Cell | Δ MR Cell | Tooltip / Detail |
| :--- | :--- | :--- | :--- |
| Settled MR Win/Loss/Draw | `1244 → 1253` | `+9` (`tone-win`) / `-8` (`tone-loss`) | `Expected: +9 MR` via `estimatedMrDelta(myMrBefore, oppMr, result)` |
| Unsettled Tail Match (`myMrAfter === null`) | `1244 → pending` | `pending` (`tone-muted`) | `Awaiting next match or Buckler /play capture` |
| Non-Master `LP` Match (`ratingType === "LP"`) | `24,500 → 24,550 LP` | `+50 LP` | Clearly labeled `LP` so it is never confused with `MR` |

- **Pagination Footer**:
  - `First`, `Prev`, `Next`, `Last` buttons + `Showing X–Y of N matches` (`tabular-nums`).
  - Disabled during active DuckDB queries; scrolls smoothly to the top of the `Game History` panel on page change (respecting `prefers-reduced-motion`).

### 4.3 Cross-View Drill-Down (`RivalsTable.tsx` → `GameHistory.tsx`)

- In [`packages/web/src/views/RivalsTable.tsx`](../packages/web/src/views/RivalsTable.tsx), add an optional `onSelectRival?: (cfnId: number) => void` prop.
- Clicking a rival's name (or a compact `History` button in the row) switches `activeTab` to `"history"` and sets `rivalCfnId = row.cfnId`, immediately showing every game and MR swing against that rival.

### 4.4 Accessibility & Responsive Design (`packages/web/src/styles.css`)

- Reuse existing CSS tokens (`--surface`, `--surface-alt`, `--border`, `--accent`, `--win`, `--loss`, `--muted`), `.tabular-nums`, sticky `<thead>`, `aria-sort`, keyboard-focusable `.table-wrapper`, and `focus-visible` outlines.
- Announce sort changes, page transitions, rival pinning, and replay ID copies via a polite `role="status"` live region.
- Maintain responsive horizontal scrolling inside `.table-wrapper` with sticky opponent column on narrow/mobile viewports.

---

## 5. Edge-Case Matrix

| Edge Case | Risk Without Handling | Guardrail |
| :--- | :--- | :--- |
| **Unsettled Tail Match** | `my_mr_after === null` displays `1244 → null` or `+0`. | Render `pending` in Transition and Δ MR cells; sort `NULLS LAST`. |
| **Non-Master `LP` Matches** | Mixing `24,500 LP` with `1,500 MR` misleads users. | Check `ratingType === "LP"` and render `LP` suffix on transition & delta. |
| **Phase Reset Boundaries** | Diffing MR across phases invents fake `±200 MR` swings. | Rely strictly on intra-phase `mr_delta` computed by `computeMatchRatings()`. |
| **Opponent Name Changes** | Fighter renames split H2H history or hide past aliases. | Key on `opp_cfn_id`; show `oppLatestName` + `oppAliasCount` badge + `oppNameSnapshot` tooltip when different. |
| **Session / Set Spanning Page Boundary** | Page 1 ends mid-session or mid-FT2 set, skewing divider totals. | `session_rollups` CTE queries full session totals from `matches`; set rail renders gracefully on partial edges. |
| **Pre-DuckDB Hydration Interaction** | User changes page/search before `matches.parquet` finishes loading. | Disable interactive query controls (matching `FilterBar` `disabled={!dbReady}`) while showing instant `summary.json` rows. |
| **Empty Dataset / Zero Search Results** | Blank table with no recovery path. | Render `.empty-state` with a 1-click `Reset filters` / `Clear search` button. |
| **100,000-Row Scale** | Rendering 100k `<tr>` elements freezes browser tab. | Enforce SQL `LIMIT` / `OFFSET` (`25`/`50`/`100`) and page-scoped `opp_lifetime` / `session_rollups` CTEs. |
| **Private Notes / `is_rival` Isolation** | Personal notes or private rival flags leak to public GitHub Pages. | Never export `notes`, `tags`, `is_rival`, or `focus_goal` to `summary.json` or `matches.parquet`. |

---

## 6. Package-by-Package File Changes

- **`packages/cli`**:
  - [`src/commands/export.ts`](../packages/cli/src/commands/export.ts): Add `ExportRecentMatch` and populate `recentMatches` (latest 25 in `activePhaseScope` with public H2H and session rollups) in `buildExportSummary()`.
  - [`test/export.test.ts`](../packages/cli/test/export.test.ts): Assert `recentMatches` ordering, H2H counts, LP/MR fields, and absence of all private `notes`/`is_rival`/`tags` fields.
- **`packages/web`**:
  - [`src/types.ts`](../packages/web/src/types.ts): Add `SummaryRecentMatch`, `GameHistoryRow`, `GameHistorySessionMeta`, `GameHistorySummary`, `GameHistoryPage`, `GameHistoryQueryOptions`, `GameHistoryResultFilter`, and `GameHistorySortKey`.
  - [`src/db/queries.ts`](../packages/web/src/db/queries.ts): Add `buildGameHistorySummaryQuery`, `buildGameHistoryPageQuery`, `mapGameHistorySummaryRow`, and `mapGameHistoryPageRows`.
  - [`src/db/duckdb.ts`](../packages/web/src/db/duckdb.ts): Expose `queryGameHistorySummary` and `queryGameHistoryPage` on `DashboardDb`.
  - [`src/analytics/math.ts`](../packages/web/src/analytics/math.ts): Add `formatRoundFinishesSummary` / Elo expectation tooltip helper and `gameHistoryFromSummary` mapper.
  - `packages/web/src/views/GameHistory.tsx` *(new)*: Implement paginated Game History table, toolbar, pinned rival banner, session dividers, FT2 set rail, and MR/LP/pending cells.
  - [`src/views/RivalsTable.tsx`](../packages/web/src/views/RivalsTable.tsx): Add `onSelectRival` drill-down trigger to open a rival's full match history.
  - [`src/App.tsx`](../packages/web/src/App.tsx): Add `"history"` as the first/default tab, wire URL query params (`?tab=&rival=`), and hydrate initial 25 rows from `summary.recentMatches`.
  - [`src/styles.css`](../packages/web/src/styles.css): Add styles for `.history-toolbar`, `.rival-banner`, `.session-divider-row`, `.set-group-*` rail, `.mr-transition`, `.pagination-bar`, and `.result-pill`.
  - [`test/queries.test.ts`](../packages/web/test/queries.test.ts), [`test/duckdb-integration.test.ts`](../packages/web/test/duckdb-integration.test.ts), and [`test/analytics.test.ts`](../packages/web/test/analytics.test.ts): Cover SQL generation, DuckDB-WASM execution, pagination, recurring-rival filtering, and `summary.json` hydration.

---

## 7. Phased PR Breakdown & Verification Plan

### Implementation Progress Tracker

| PR | Scope | Title | Status | Branch / PR | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| PR A | CLI Export | `feat(cli): export recentMatches with rival H2H in summary.json` | ✅ Done | [#25](https://github.com/edwardkcyu/sf6-stats/pull/25) (`aec5275`) | `recentMatches` (25 newest in `activePhaseScope`) with char-scoped lifetime H2H and full session rollups (including `sessionStartedAt`, `sessionEndedAt`, `sessionDraws`). |
| PR B | Web Queries + Tests | `feat(web): add DuckDB-WASM game history queries, mappers, and helpers` | ✅ Done | [#26](https://github.com/edwardkcyu/sf6-stats/pull/26) (`10f1afb`) | DuckDB-WASM game history summary/page queries, mappers, DashboardDb methods, analytics helpers, and integration tests. |
| PR C | Web UI + Routing | `feat(web): add Game History first-page view and rival cross-drilldown` | 👀 In Review | [#27](https://github.com/edwardkcyu/sf6-stats/pull/27) | Game History first-page view (with `MrTrajectory` chart above the match table), URL query sync, and Regional Rivals cross-drilldown. |

### PR Scope Breakdown

1. **PR A — `feat(cli): export recentMatches with rival H2H in summary.json`**
   - Scope: `packages/cli/src/commands/export.ts` + `packages/cli/test/export.test.ts`.
2. **PR B — `feat(web): add DuckDB-WASM game history queries, mappers, and helpers`**
   - Scope: `packages/web/src/types.ts`, `queries.ts`, `duckdb.ts`, `math.ts`, and unit/DuckDB-WASM integration tests.
3. **PR C — `feat(web): add Game History first-page view and rival cross-drilldown`**
   - Scope: `packages/web/src/views/GameHistory.tsx` *(new)*, `RivalsTable.tsx`, `App.tsx`, and `styles.css`.

*Optional Future Enhancement*: Add a local `sf6 history` CLI command reading `data/sf6_stats.db` (which can include local-only `is_rival` stars and private `notes`) and an optional collapsible FT2-set accordion view.

### Verification Commands

```bash
bun run typecheck
bun test
bun run --cwd packages/web build
bun run sf6 export
./.agents/skills/spec-status/scripts/check-spec-status.sh --ci
```

- **Manual Browser & Mobile Checklist**:
  1. Open the dashboard with no query params and confirm `Game History` is the active first page with instant `summary.json` rows before DuckDB-WASM finishes loading.
  2. Verify MR transitions (`before → after`, signed `Δ MR`, Elo tooltip, and `pending` on unsettled tail matches).
  3. Click a rival in `Game History` and in `Regional Rivals` to confirm 1-click rival filtering and `?tab=history&rival=<cfnId>` URL state.
  4. Test pagination, search, `Recurring rivals (2+)`, and narrow mobile viewport scrolling.
