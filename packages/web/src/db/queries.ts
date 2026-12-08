import {
  CHARACTER_DISPLAY_NAMES,
  type ControlType,
  type MatchResult,
  type SetOutcome,
} from "@sf6-stats/shared";
import type {
  DashboardFilters,
  FilterOptions,
  Ft2AdaptationData,
  Ft2StageBucket,
  GameHistoryFilterOptions,
  GameHistoryPage,
  GameHistoryPinnedRival,
  GameHistoryQueryOptions,
  GameHistoryRow,
  GameHistorySessionMeta,
  GameHistorySortKey,
  GameHistorySummary,
  MatchupRow,
  MrTrajectoryPoint,
  OverviewKpis,
  PhaseOption,
  RivalRow,
  RoundFinishCategory,
  RoundFinishesData,
  SessionStaminaData,
  SideAuditData,
  SideAuditStats,
  SortDirection,
  StaminaBucket,
  StaminaBucketKey,
  TiltSplit,
} from "../types";

export interface ParameterizedQuery {
  sql: string;
  params: Array<string | number>;
}

const DATE_YYYY_MM_DD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function toFiniteNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : fallback;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  return fallback;
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  return null;
}

function calcPct(numerator: number, denominator: number): number | null {
  if (denominator <= 0) {
    return null;
  }
  return Math.round((numerator / denominator) * 1000) / 10;
}

/**
 * Parses `YYYY-MM-DD` date inputs into inclusive UTC epoch-second bounds:
 * `fromSec` at `00:00:00Z` and `toSec` at `23:59:59Z`.
 */
export function parseDateRangeToEpochSeconds(
  dateFrom: string,
  dateTo: string,
): { fromSec: number | null; toSec: number | null } {
  const parseBound = (raw: string, endOfDay: boolean): number | null => {
    const trimmed = raw.trim();
    const match = DATE_YYYY_MM_DD_RE.exec(trimmed);
    if (!match) {
      return null;
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) {
      return null;
    }
    const ms = endOfDay
      ? Date.UTC(year, month - 1, day, 23, 59, 59)
      : Date.UTC(year, month - 1, day, 0, 0, 0);
    const candidate = new Date(ms);
    if (
      candidate.getUTCFullYear() !== year ||
      candidate.getUTCMonth() !== month - 1 ||
      candidate.getUTCDate() !== day
    ) {
      return null;
    }
    return Math.floor(ms / 1000);
  };

  return {
    fromSec: parseBound(dateFrom, false),
    toSec: parseBound(dateTo, true),
  };
}

const ROUND_FINISH_TOKEN_RE = /^[WLD]:[A-Z0-9]+$/;

function tokenCountExpr(token: string): string {
  if (!ROUND_FINISH_TOKEN_RE.test(token)) {
    throw new Error(`Invalid round finish token: ${token}`);
  }
  const quoted = `"${token}"`;
  return `CAST(COALESCE(SUM(CASE WHEN round_finishes IS NULL OR NOT CONTAINS(round_finishes, '${quoted}') THEN 0 ELSE (LENGTH(round_finishes) - LENGTH(REPLACE(round_finishes, '${quoted}', ''))) / ${quoted.length} END), 0) AS INTEGER)`;
}

function buildFilterConditionsInternal(
  filters: DashboardFilters,
  includeControlType: boolean,
  includeDateRange = true,
): {
  clauses: string[];
  params: Array<string | number>;
} {
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (filters.charId && filters.charId !== "all") {
    clauses.push("my_char_id = ?");
    params.push(filters.charId);
  }
  if (filters.phaseId !== "all") {
    clauses.push("phase_id = ?");
    params.push(filters.phaseId);
  }
  if (filters.patchVersion !== "all" && filters.patchVersion.trim().length > 0) {
    clauses.push("patch_version = ?");
    params.push(filters.patchVersion);
  }
  if (
    includeControlType &&
    (filters.oppControlType === "classic" || filters.oppControlType === "modern")
  ) {
    clauses.push("opp_control_type = ?");
    params.push(filters.oppControlType);
  }

  if (includeDateRange) {
    const { fromSec, toSec } = parseDateRangeToEpochSeconds(filters.dateFrom, filters.dateTo);
    if (fromSec !== null) {
      clauses.push("played_at >= ?");
      params.push(fromSec);
    }
    if (toSec !== null) {
      clauses.push("played_at <= ?");
      params.push(toSec);
    }
  }

  return { clauses, params };
}

function buildFilterWhereClauseInternal(
  filters: DashboardFilters,
  includeControlType: boolean,
  includeDateRange = true,
): {
  whereSql: string;
  params: Array<string | number>;
} {
  const { clauses, params } = buildFilterConditionsInternal(
    filters,
    includeControlType,
    includeDateRange,
  );

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}

/** Builds a positional-parameterized SQL `WHERE` clause from global `DashboardFilters`. */
export function buildFilterWhereClause(filters: DashboardFilters): {
  whereSql: string;
  params: Array<string | number>;
} {
  return buildFilterWhereClauseInternal(filters, true, true);
}

/** Builds a positional-parameterized SQL `WHERE` clause excluding `oppControlType`. */
export function buildFilterWhereClauseWithoutControl(filters: DashboardFilters): {
  whereSql: string;
  params: Array<string | number>;
} {
  return buildFilterWhereClauseInternal(filters, false, true);
}

/** Builds a session-invariant SQL `WHERE` clause excluding `oppControlType` and date range. */
export function buildSessionScopeWhereClause(filters: DashboardFilters): {
  whereSql: string;
  params: Array<string | number>;
} {
  return buildFilterWhereClauseInternal(filters, false, false);
}

/** Queries distinct phases, patches, characters, and date bounds from `matches`. */
export function buildFilterOptionsQueries(): {
  phasesSql: string;
  charactersSql: string;
  boundsSql: string;
} {
  return {
    phasesSql: `
      SELECT DISTINCT
        CAST(phase_id AS INTEGER) AS phase_id,
        phase_name,
        CAST(season AS INTEGER) AS season,
        patch_version
      FROM matches
      ORDER BY phase_id DESC
    `,
    charactersSql: `
      SELECT
        my_char_id,
        CAST(COUNT(*) AS INTEGER) AS games
      FROM matches
      GROUP BY my_char_id
      ORDER BY games DESC, my_char_id ASC
    `,
    boundsSql: `
      SELECT
        CAST(MIN(played_at) AS DOUBLE) AS min_played_at,
        CAST(MAX(played_at) AS DOUBLE) AS max_played_at
      FROM matches
    `,
  };
}

/** Parameterized DuckDB SQL query for the top KPI strip. */
export function buildOverviewKpisQuery(filters: DashboardFilters): ParameterizedQuery {
  const { whereSql, params } = buildFilterWhereClause(filters);
  const sql = `
    SELECT
      CAST(COUNT(*) AS INTEGER) AS matches,
      CAST(COALESCE(SUM(CASE WHEN result = 1 THEN 1 ELSE 0 END), 0) AS INTEGER) AS wins,
      CAST(COALESCE(SUM(CASE WHEN result = 0 THEN 1 ELSE 0 END), 0) AS INTEGER) AS losses,
      CAST(COALESCE(SUM(CASE WHEN result = 2 THEN 1 ELSE 0 END), 0) AS INTEGER) AS draws,
      CAST(COUNT(DISTINCT CASE WHEN set_outcome IN ('WIN', 'LOSS') THEN set_id END) AS INTEGER) AS completed_sets,
      CAST(COUNT(DISTINCT CASE WHEN set_outcome = 'WIN' THEN set_id END) AS INTEGER) AS sets_won,
      CAST(
        ARG_MAX(COALESCE(my_mr_after, my_mr_before), STRUCT_PACK(played_at, replay_id))
          FILTER (WHERE rating_type = 'MR' AND COALESCE(my_mr_after, my_mr_before) IS NOT NULL)
        AS INTEGER
      ) AS current_mr,
      CAST(
        ARG_MAX(my_rank_code, STRUCT_PACK(played_at, replay_id))
        AS INTEGER
      ) AS current_rank_code,
      CAST(
        MAX(GREATEST(COALESCE(my_mr_before, -1), COALESCE(my_mr_after, -1)))
          FILTER (WHERE rating_type = 'MR' AND (my_mr_before IS NOT NULL OR my_mr_after IS NOT NULL))
        AS INTEGER
      ) AS peak_mr,
      CAST(
        MIN(LEAST(COALESCE(my_mr_before, 999999), COALESCE(my_mr_after, 999999)))
          FILTER (WHERE rating_type = 'MR' AND (my_mr_before IS NOT NULL OR my_mr_after IS NOT NULL))
        AS INTEGER
      ) AS low_mr,
      CAST(
        SUM(mr_delta) FILTER (WHERE rating_type = 'MR' AND mr_delta IS NOT NULL)
        AS INTEGER
      ) AS net_mr,
      CAST(COALESCE(SUM(CASE WHEN rating_type = 'LP' THEN 1 ELSE 0 END), 0) AS INTEGER) AS lp_matches
    FROM matches
    ${whereSql}
  `;
  return { sql, params };
}

/** Parameterized DuckDB SQL query for View 1 (MR Trajectory). */
export function buildMrTrajectoryQuery(filters: DashboardFilters): ParameterizedQuery {
  const { whereSql, params } = buildFilterWhereClause(filters);
  const mrCondition = "rating_type = 'MR' AND COALESCE(my_mr_after, my_mr_before) IS NOT NULL";
  const combinedWhere = whereSql ? `${whereSql} AND ${mrCondition}` : `WHERE ${mrCondition}`;

  const sql = `
    SELECT
      replay_id,
      CAST(played_at AS DOUBLE) AS played_at,
      CAST(phase_id AS INTEGER) AS phase_id,
      phase_name,
      patch_version,
      my_char_id,
      CAST(COALESCE(my_mr_after, my_mr_before) AS INTEGER) AS mr,
      CAST(my_mr_before AS INTEGER) AS mr_before,
      CAST(mr_delta AS INTEGER) AS mr_delta,
      CAST(result AS INTEGER) AS result,
      opp_char_id,
      opp_control_type,
      CAST(opp_mr AS INTEGER) AS opp_mr,
      set_outcome
    FROM matches
    ${combinedWhere}
    ORDER BY played_at ASC, replay_id ASC
  `;
  return { sql, params };
}

/** Parameterized DuckDB SQL query for View 2 (Matchup Matrix + Elo-Adjusted Edge). */
export function buildMatchupMatrixQuery(filters: DashboardFilters): ParameterizedQuery {
  const { whereSql, params } = buildFilterWhereClause(filters);
  const eloSampleCond =
    "rating_type = 'MR' AND COALESCE(my_mr_before, my_mr_after) IS NOT NULL AND opp_mr IS NOT NULL AND opp_mr > 0";

  const sql = `
    SELECT
      opp_char_id,
      opp_control_type,
      CAST(COUNT(*) AS INTEGER) AS games,
      CAST(COALESCE(SUM(CASE WHEN result = 1 THEN 1 ELSE 0 END), 0) AS INTEGER) AS wins,
      CAST(COALESCE(SUM(CASE WHEN result = 0 THEN 1 ELSE 0 END), 0) AS INTEGER) AS losses,
      CAST(COALESCE(SUM(CASE WHEN result = 2 THEN 1 ELSE 0 END), 0) AS INTEGER) AS draws,
      CAST(COUNT(DISTINCT CASE WHEN set_outcome IN ('WIN', 'LOSS') THEN set_id END) AS INTEGER) AS completed_sets,
      CAST(COUNT(DISTINCT CASE WHEN set_outcome = 'WIN' THEN set_id END) AS INTEGER) AS sets_won,
      CAST(COALESCE(SUM(mr_delta), 0) AS INTEGER) AS net_mr,
      CAST(COUNT(*) FILTER (WHERE ${eloSampleCond}) AS INTEGER) AS elo_samples,
      CAST(
        AVG(
          (CASE WHEN result = 1 THEN 1.0 WHEN result = 0 THEN 0.0 ELSE 0.5 END)
          - (1.0 / (1.0 + POW(10.0, (opp_mr - COALESCE(my_mr_before, my_mr_after)) / 400.0)))
        ) FILTER (WHERE ${eloSampleCond})
        AS DOUBLE
      ) AS elo_edge
    FROM matches
    ${whereSql}
    GROUP BY opp_char_id, opp_control_type
    ORDER BY games DESC, opp_char_id ASC, opp_control_type ASC
  `;
  return { sql, params };
}

export function mapFilterOptionsRows(params: {
  phaseRows: ReadonlyArray<Record<string, unknown>>;
  characterRows: ReadonlyArray<Record<string, unknown>>;
  boundsRow: Record<string, unknown> | undefined;
}): FilterOptions {
  const phases: PhaseOption[] = params.phaseRows.map((row) => ({
    phaseId: toFiniteNumber(row.phase_id),
    phaseName: String(row.phase_name ?? `Phase ${toFiniteNumber(row.phase_id)}`),
    season: toFiniteNumber(row.season),
    patchVersion: String(row.patch_version ?? ""),
  }));

  const patchSet = new Set<string>();
  for (const ph of phases) {
    if (ph.patchVersion.length > 0) {
      patchSet.add(ph.patchVersion);
    }
  }

  const characters = params.characterRows
    .map((row) => String(row.my_char_id ?? ""))
    .filter((id) => id.length > 0);

  return {
    phases,
    patches: Array.from(patchSet).sort((a, b) => b.localeCompare(a)),
    characters,
    minPlayedAt: toNullableNumber(params.boundsRow?.min_played_at),
    maxPlayedAt: toNullableNumber(params.boundsRow?.max_played_at),
  };
}

export function mapOverviewKpisRow(row: Record<string, unknown> | undefined): OverviewKpis {
  const matches = toFiniteNumber(row?.matches);
  const wins = toFiniteNumber(row?.wins);
  const losses = toFiniteNumber(row?.losses);
  const draws = toFiniteNumber(row?.draws);
  const completedSets = toFiniteNumber(row?.completed_sets);
  const setsWon = toFiniteNumber(row?.sets_won);

  return {
    matches,
    wins,
    losses,
    draws,
    winRatePct: calcPct(wins, matches),
    completedSets,
    setsWon,
    setWinRatePct: calcPct(setsWon, completedSets),
    currentMr: toNullableNumber(row?.current_mr),
    currentRankCode: toNullableNumber(row?.current_rank_code),
    peakMr: toNullableNumber(row?.peak_mr),
    lowMr: toNullableNumber(row?.low_mr),
    netMr: toNullableNumber(row?.net_mr),
    lpMatches: toFiniteNumber(row?.lp_matches),
  };
}

export function mapMrTrajectoryRows(
  rows: ReadonlyArray<Record<string, unknown>>,
): MrTrajectoryPoint[] {
  return rows.map((row) => ({
    replayId: String(row.replay_id ?? ""),
    playedAt: toFiniteNumber(row.played_at),
    phaseId: toFiniteNumber(row.phase_id),
    phaseName: String(row.phase_name ?? ""),
    patchVersion: String(row.patch_version ?? ""),
    myCharId: String(row.my_char_id ?? "ryu"),
    mr: toFiniteNumber(row.mr),
    mrBefore: toNullableNumber(row.mr_before),
    mrDelta: toNullableNumber(row.mr_delta),
    result: toFiniteNumber(row.result) as MatchResult,
    oppCharId: String(row.opp_char_id ?? ""),
    oppControlType: String(row.opp_control_type ?? "classic") as ControlType,
    oppMr: toNullableNumber(row.opp_mr),
    setOutcome: String(row.set_outcome ?? "ONE_AND_DONE_LOSS") as SetOutcome,
  }));
}

export function mapMatchupRows(rows: ReadonlyArray<Record<string, unknown>>): MatchupRow[] {
  return rows.map((row) => {
    const games = toFiniteNumber(row.games);
    const wins = toFiniteNumber(row.wins);
    const losses = toFiniteNumber(row.losses);
    const draws = toFiniteNumber(row.draws);
    const completedSets = toFiniteNumber(row.completed_sets);
    const setsWon = toFiniteNumber(row.sets_won);
    const eloEdgeRaw = toNullableNumber(row.elo_edge);

    return {
      oppCharId: String(row.opp_char_id ?? ""),
      oppControlType: String(row.opp_control_type ?? "classic") as ControlType,
      games,
      wins,
      losses,
      draws,
      winRatePct: calcPct(wins, games),
      completedSets,
      setsWon,
      setsLost: Math.max(0, completedSets - setsWon),
      setWinRatePct: calcPct(setsWon, completedSets),
      netMr: toFiniteNumber(row.net_mr),
      eloEdgePct: eloEdgeRaw === null ? null : Math.round(eloEdgeRaw * 1000) / 10,
      eloSamples: toFiniteNumber(row.elo_samples),
    };
  });
}

/** Parameterized DuckDB SQL query for View 3 (FT2 Best-of-3 Adaptation Curve). */
export function buildFt2AdaptationQuery(filters: DashboardFilters): ParameterizedQuery {
  const { whereSql, params } = buildFilterWhereClause(filters);
  const sql = `
    WITH per_set AS (
      SELECT
        set_id,
        ANY_VALUE(set_outcome) AS set_outcome,
        MAX(CASE WHEN game_in_set = 1 THEN result END) AS g1_result,
        MAX(CASE WHEN game_in_set = 2 THEN result END) AS g2_result,
        MAX(CASE WHEN game_in_set = 3 THEN result END) AS g3_result
      FROM matches
      ${whereSql}
      GROUP BY set_id
    )
    SELECT
      CAST(COUNT(*) FILTER (WHERE set_outcome = 'WIN') AS INTEGER) AS completed_wins,
      CAST(COUNT(*) FILTER (WHERE set_outcome = 'LOSS') AS INTEGER) AS completed_losses,
      CAST(COUNT(*) FILTER (WHERE set_outcome = 'ONE_AND_DONE_WIN') AS INTEGER) AS one_and_done_wins,
      CAST(COUNT(*) FILTER (WHERE set_outcome = 'ONE_AND_DONE_LOSS') AS INTEGER) AS one_and_done_losses,
      CAST(COUNT(*) FILTER (WHERE set_outcome = 'DRAW') AS INTEGER) AS set_draws,
      CAST(COUNT(*) FILTER (WHERE g1_result IS NOT NULL) AS INTEGER) AS g1_games,
      CAST(COUNT(*) FILTER (WHERE g1_result = 1) AS INTEGER) AS g1_wins,
      CAST(COUNT(*) FILTER (WHERE g1_result = 0) AS INTEGER) AS g1_losses,
      CAST(COUNT(*) FILTER (WHERE g1_result = 1 AND g2_result IS NOT NULL) AS INTEGER) AS g2_after_win_games,
      CAST(COUNT(*) FILTER (WHERE g1_result = 1 AND g2_result = 1) AS INTEGER) AS g2_after_win_wins,
      CAST(COUNT(*) FILTER (WHERE g1_result = 1 AND g2_result = 0) AS INTEGER) AS g2_after_win_losses,
      CAST(COUNT(*) FILTER (WHERE g1_result = 0 AND g2_result IS NOT NULL) AS INTEGER) AS g2_after_loss_games,
      CAST(COUNT(*) FILTER (WHERE g1_result = 0 AND g2_result = 1) AS INTEGER) AS g2_after_loss_wins,
      CAST(COUNT(*) FILTER (WHERE g1_result = 0 AND g2_result = 0) AS INTEGER) AS g2_after_loss_losses,
      CAST(COUNT(*) FILTER (WHERE g3_result IS NOT NULL) AS INTEGER) AS g3_games,
      CAST(COUNT(*) FILTER (WHERE g3_result = 1) AS INTEGER) AS g3_wins,
      CAST(COUNT(*) FILTER (WHERE g3_result = 0) AS INTEGER) AS g3_losses
    FROM per_set
  `;
  return { sql, params };
}

function mapFt2Bucket(
  row: Record<string, unknown> | undefined,
  prefix: string,
): Ft2StageBucket {
  const games = toFiniteNumber(row?.[`${prefix}_games`]);
  const wins = toFiniteNumber(row?.[`${prefix}_wins`]);
  const losses = toFiniteNumber(row?.[`${prefix}_losses`]);
  return {
    games,
    wins,
    losses,
    winRatePct: calcPct(wins, games),
  };
}

export function mapFt2AdaptationRow(row: Record<string, unknown> | undefined): Ft2AdaptationData {
  return {
    completedWins: toFiniteNumber(row?.completed_wins),
    completedLosses: toFiniteNumber(row?.completed_losses),
    oneAndDoneWins: toFiniteNumber(row?.one_and_done_wins),
    oneAndDoneLosses: toFiniteNumber(row?.one_and_done_losses),
    setDraws: toFiniteNumber(row?.set_draws),
    g1: mapFt2Bucket(row, "g1"),
    g2AfterWin: mapFt2Bucket(row, "g2_after_win"),
    g2AfterLoss: mapFt2Bucket(row, "g2_after_loss"),
    g3Clutch: mapFt2Bucket(row, "g3"),
  };
}

/** Parameterized DuckDB SQL query for View 4 (1P vs 2P Execution Audit). */
export function buildSideAuditQuery(filters: DashboardFilters): ParameterizedQuery {
  const { whereSql, params } = buildFilterWhereClause(filters);
  const sa3Expr = tokenCountExpr("W:SA3");
  const caExpr = tokenCountExpr("W:CA");
  const sql = `
    SELECT
      CAST(COALESCE(my_side, 0) AS INTEGER) AS side,
      CAST(COUNT(*) AS INTEGER) AS games,
      CAST(COALESCE(SUM(CASE WHEN result = 1 THEN 1 ELSE 0 END), 0) AS INTEGER) AS wins,
      CAST(COALESCE(SUM(CASE WHEN result = 0 THEN 1 ELSE 0 END), 0) AS INTEGER) AS losses,
      CAST(COALESCE(SUM(CASE WHEN result = 2 THEN 1 ELSE 0 END), 0) AS INTEGER) AS draws,
      CAST(COALESCE(SUM(rounds_won), 0) AS INTEGER) AS rounds_won,
      CAST(COALESCE(SUM(rounds_lost), 0) AS INTEGER) AS rounds_lost,
      CAST(${sa3Expr} + ${caExpr} AS INTEGER) AS sa3_ca_finishes,
      CAST(COALESCE(SUM(mr_delta), 0) AS INTEGER) AS net_mr
    FROM matches
    ${whereSql}
    GROUP BY COALESCE(my_side, 0)
  `;
  return { sql, params };
}

function emptySideStats(): SideAuditStats {
  return {
    games: 0,
    wins: 0,
    losses: 0,
    draws: 0,
    winRatePct: null,
    roundsWon: 0,
    roundsLost: 0,
    roundWinRatePct: null,
    sa3CaFinishes: 0,
    sa3CaRatePct: null,
    netMr: 0,
  };
}

function mapSingleSideRow(row: Record<string, unknown>): SideAuditStats {
  const games = toFiniteNumber(row.games);
  const wins = toFiniteNumber(row.wins);
  const losses = toFiniteNumber(row.losses);
  const draws = toFiniteNumber(row.draws);
  const roundsWon = toFiniteNumber(row.rounds_won);
  const roundsLost = toFiniteNumber(row.rounds_lost);
  const sa3CaFinishes = toFiniteNumber(row.sa3_ca_finishes);
  return {
    games,
    wins,
    losses,
    draws,
    winRatePct: calcPct(wins, games),
    roundsWon,
    roundsLost,
    roundWinRatePct: calcPct(roundsWon, roundsWon + roundsLost),
    sa3CaFinishes,
    sa3CaRatePct: calcPct(sa3CaFinishes, roundsWon),
    netMr: toFiniteNumber(row.net_mr),
  };
}

export function mapSideAuditRows(rows: ReadonlyArray<Record<string, unknown>>): SideAuditData {
  let side1 = emptySideStats();
  let side2 = emptySideStats();
  let unknownSideGames = 0;

  for (const row of rows) {
    const side = toFiniteNumber(row.side, -1);
    if (side === 1) {
      side1 = mapSingleSideRow(row);
    } else if (side === 2) {
      side2 = mapSingleSideRow(row);
    } else {
      unknownSideGames += toFiniteNumber(row.games);
    }
  }

  const winRateGapPct =
    side1.winRatePct !== null && side2.winRatePct !== null
      ? Math.round((side1.winRatePct - side2.winRatePct) * 10) / 10
      : null;

  return {
    side1,
    side2,
    unknownSideGames,
    winRateGapPct,
  };
}

/** Parameterized DuckDB SQL query for View 5 (Round Finish & Meter Cash-Out Profile). */
export function buildRoundFinishesQuery(filters: DashboardFilters): ParameterizedQuery {
  const { whereSql, params } = buildFilterWhereClause(filters);
  const sql = `
    SELECT
      CAST(COUNT(*) FILTER (WHERE round_finishes IS NOT NULL AND LENGTH(round_finishes) > 2) AS INTEGER) AS matches_with_finishes,
      ${tokenCountExpr("W:KO")} AS w_ko,
      ${tokenCountExpr("W:OD")} AS w_od,
      ${tokenCountExpr("W:SA1")} AS w_sa1,
      ${tokenCountExpr("W:SA2")} AS w_sa2,
      ${tokenCountExpr("W:SA3")} AS w_sa3,
      ${tokenCountExpr("W:CA")} AS w_ca,
      ${tokenCountExpr("W:P")} AS w_p,
      ${tokenCountExpr("W:TO")} AS w_to,
      ${tokenCountExpr("W:CHIP")} AS w_chip,
      ${tokenCountExpr("L:KO")} AS l_ko,
      ${tokenCountExpr("L:OD")} AS l_od,
      ${tokenCountExpr("L:SA1")} AS l_sa1,
      ${tokenCountExpr("L:SA2")} AS l_sa2,
      ${tokenCountExpr("L:SA3")} AS l_sa3,
      ${tokenCountExpr("L:CA")} AS l_ca,
      ${tokenCountExpr("L:P")} AS l_p,
      ${tokenCountExpr("L:TO")} AS l_to,
      ${tokenCountExpr("L:CHIP")} AS l_chip,
      CAST(${tokenCountExpr("D:DRAW")} + ${tokenCountExpr("D:KO")} + ${tokenCountExpr("D:TO")} AS INTEGER) AS draw_rounds
    FROM matches
    ${whereSql}
  `;
  return { sql, params };
}

export function mapRoundFinishesRow(row: Record<string, unknown> | undefined): RoundFinishesData {
  const wKo = toFiniteNumber(row?.w_ko);
  const wOd = toFiniteNumber(row?.w_od);
  const wSa1 = toFiniteNumber(row?.w_sa1);
  const wSa2 = toFiniteNumber(row?.w_sa2);
  const wSa3 = toFiniteNumber(row?.w_sa3);
  const wCa = toFiniteNumber(row?.w_ca);
  const wP = toFiniteNumber(row?.w_p);
  const wTo = toFiniteNumber(row?.w_to);
  const wChip = toFiniteNumber(row?.w_chip);

  const lKo = toFiniteNumber(row?.l_ko);
  const lOd = toFiniteNumber(row?.l_od);
  const lSa1 = toFiniteNumber(row?.l_sa1);
  const lSa2 = toFiniteNumber(row?.l_sa2);
  const lSa3 = toFiniteNumber(row?.l_sa3);
  const lCa = toFiniteNumber(row?.l_ca);
  const lP = toFiniteNumber(row?.l_p);
  const lTo = toFiniteNumber(row?.l_to);
  const lChip = toFiniteNumber(row?.l_chip);

  const totalWonRounds = wKo + wOd + wSa1 + wSa2 + wSa3 + wCa + wP + wTo + wChip;
  const totalLostRounds = lKo + lOd + lSa1 + lSa2 + lSa3 + lCa + lP + lTo + lChip;
  const totalDrawRounds = toFiniteNumber(row?.draw_rounds);

  const rawCategories: Array<{
    id: RoundFinishCategory["id"];
    label: string;
    wonCount: number;
    lostCount: number;
  }> = [
    { id: "sa3_ca", label: "SA3 / CA", wonCount: wSa3 + wCa, lostCount: lSa3 + lCa },
    { id: "sa1_sa2", label: "SA1 / SA2", wonCount: wSa1 + wSa2, lostCount: lSa1 + lSa2 },
    { id: "od", label: "OD Finish", wonCount: wOd, lostCount: lOd },
    { id: "p", label: "Perfect KO", wonCount: wP, lostCount: lP },
    { id: "ko", label: "Standard KO", wonCount: wKo, lostCount: lKo },
    { id: "chip", label: "Chip / Burnout", wonCount: wChip, lostCount: lChip },
    { id: "to", label: "Time Over", wonCount: wTo, lostCount: lTo },
  ];

  const categories: RoundFinishCategory[] = rawCategories.map((cat) => ({
    ...cat,
    wonSharePct: calcPct(cat.wonCount, totalWonRounds),
    lostSharePct: calcPct(cat.lostCount, totalLostRounds),
  }));

  return {
    matchesWithFinishes: toFiniteNumber(row?.matches_with_finishes),
    totalWonRounds,
    totalLostRounds,
    totalDrawRounds,
    sa3Won: wSa3,
    caWon: wCa,
    sa3Lost: lSa3,
    caLost: lCa,
    sa3CaWonRatePct: calcPct(wSa3 + wCa, totalWonRounds),
    sa3CaLostRatePct: calcPct(lSa3 + lCa, totalLostRounds),
    meteredWonRatePct: calcPct(wOd + wSa1 + wSa2 + wSa3 + wCa, totalWonRounds),
    categories,
  };
}

/** Parameterized DuckDB SQL query for View 6 (Session Stamina & Tilt Guardrail). */
export function buildSessionStaminaQuery(filters: DashboardFilters): ParameterizedQuery {
  const { whereSql, params } = buildSessionScopeWhereClause(filters);
  const allParams: Array<string | number> = [...params];
  const outerClauses: string[] = [];

  if (filters.oppControlType === "classic" || filters.oppControlType === "modern") {
    outerClauses.push("opp_control_type = ?");
    allParams.push(filters.oppControlType);
  }

  const { fromSec, toSec } = parseDateRangeToEpochSeconds(filters.dateFrom, filters.dateTo);
  if (fromSec !== null) {
    outerClauses.push("played_at >= ?");
    allParams.push(fromSec);
  }
  if (toSec !== null) {
    outerClauses.push("played_at <= ?");
    allParams.push(toSec);
  }

  const outerFilterSql = outerClauses.length > 0 ? `WHERE ${outerClauses.join(" AND ")}` : "";

  const sql = `
    WITH indexed AS (
      SELECT
        session_id,
        played_at,
        opp_control_type,
        result,
        rating_type,
        mr_delta,
        ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY played_at ASC, replay_id ASC) AS game_num,
        LAG(result, 1) OVER (PARTITION BY session_id ORDER BY played_at ASC, replay_id ASC) AS prev1,
        LAG(result, 2) OVER (PARTITION BY session_id ORDER BY played_at ASC, replay_id ASC) AS prev2,
        LAG(result, 3) OVER (PARTITION BY session_id ORDER BY played_at ASC, replay_id ASC) AS prev3
      FROM matches
      ${whereSql}
    ),
    filtered AS (
      SELECT *
      FROM indexed
      ${outerFilterSql}
    )
    SELECT
      'bucket' AS row_kind,
      CASE
        WHEN game_num <= 10 THEN '1-10'
        WHEN game_num <= 20 THEN '11-20'
        WHEN game_num <= 30 THEN '21-30'
        ELSE '31+'
      END AS bucket_key,
      CAST(COUNT(*) AS INTEGER) AS games,
      CAST(COALESCE(SUM(CASE WHEN result = 1 THEN 1 ELSE 0 END), 0) AS INTEGER) AS wins,
      CAST(COALESCE(SUM(CASE WHEN result = 0 THEN 1 ELSE 0 END), 0) AS INTEGER) AS losses,
      CAST(COALESCE(SUM(CASE WHEN result = 2 THEN 1 ELSE 0 END), 0) AS INTEGER) AS draws,
      CAST(COUNT(DISTINCT session_id) AS INTEGER) AS sessions_count,
      CAST(COALESCE(SUM(mr_delta) FILTER (WHERE rating_type = 'MR' AND mr_delta IS NOT NULL), 0) AS INTEGER) AS net_mr,
      CAST(AVG(mr_delta) FILTER (WHERE rating_type = 'MR' AND mr_delta IS NOT NULL) AS DOUBLE) AS avg_mr_delta,
      CAST(MAX(game_num) AS INTEGER) AS max_game_num
    FROM filtered
    GROUP BY bucket_key

    UNION ALL

    SELECT
      CASE
        WHEN prev1 = 0 AND prev2 = 0 AND prev3 = 0 THEN 'tilt_after3'
        ELSE 'tilt_other'
      END AS row_kind,
      '' AS bucket_key,
      CAST(COUNT(*) AS INTEGER) AS games,
      CAST(COALESCE(SUM(CASE WHEN result = 1 THEN 1 ELSE 0 END), 0) AS INTEGER) AS wins,
      CAST(COALESCE(SUM(CASE WHEN result = 0 THEN 1 ELSE 0 END), 0) AS INTEGER) AS losses,
      CAST(COALESCE(SUM(CASE WHEN result = 2 THEN 1 ELSE 0 END), 0) AS INTEGER) AS draws,
      CAST(0 AS INTEGER) AS sessions_count,
      CAST(COALESCE(SUM(mr_delta) FILTER (WHERE rating_type = 'MR' AND mr_delta IS NOT NULL), 0) AS INTEGER) AS net_mr,
      CAST(AVG(mr_delta) FILTER (WHERE rating_type = 'MR' AND mr_delta IS NOT NULL) AS DOUBLE) AS avg_mr_delta,
      CAST(0 AS INTEGER) AS max_game_num
    FROM filtered
    GROUP BY row_kind

    UNION ALL

    SELECT
      'summary' AS row_kind,
      '' AS bucket_key,
      CAST(COUNT(*) AS INTEGER) AS games,
      CAST(0 AS INTEGER) AS wins,
      CAST(0 AS INTEGER) AS losses,
      CAST(0 AS INTEGER) AS draws,
      CAST(COUNT(DISTINCT session_id) AS INTEGER) AS sessions_count,
      CAST(0 AS INTEGER) AS net_mr,
      CAST(NULL AS DOUBLE) AS avg_mr_delta,
      CAST(COALESCE(MAX(game_num), 0) AS INTEGER) AS max_game_num
    FROM filtered
  `;

  return { sql, params: allParams };
}

const STAMINA_BUCKET_DEFS: ReadonlyArray<{ key: StaminaBucketKey; label: string }> = [
  { key: "1-10", label: "Games 1–10" },
  { key: "11-20", label: "Games 11–20" },
  { key: "21-30", label: "Games 21–30" },
  { key: "31+", label: "Games 31+" },
];

function emptyTiltSplit(): TiltSplit {
  return {
    games: 0,
    wins: 0,
    losses: 0,
    draws: 0,
    winRatePct: null,
    netMr: 0,
    avgMrDelta: null,
  };
}

function mapTiltRow(row: Record<string, unknown>): TiltSplit {
  const games = toFiniteNumber(row.games);
  const wins = toFiniteNumber(row.wins);
  const avgRaw = toNullableNumber(row.avg_mr_delta);
  return {
    games,
    wins,
    losses: toFiniteNumber(row.losses),
    draws: toFiniteNumber(row.draws),
    winRatePct: calcPct(wins, games),
    netMr: toFiniteNumber(row.net_mr),
    avgMrDelta: avgRaw === null ? null : Math.round(avgRaw * 10) / 10,
  };
}

export function mapSessionStaminaRows(
  rows: ReadonlyArray<Record<string, unknown>>,
): SessionStaminaData {
  const bucketMap = new Map<StaminaBucketKey, StaminaBucket>();
  let after3Losses = emptyTiltSplit();
  let baseline = emptyTiltSplit();
  let totalSessions = 0;
  let totalGames = 0;
  let longestSessionGames = 0;

  for (const row of rows) {
    const rowKind = String(row.row_kind ?? "");
    if (rowKind === "bucket") {
      const key = String(row.bucket_key ?? "") as StaminaBucketKey;
      const def = STAMINA_BUCKET_DEFS.find((d) => d.key === key);
      if (def) {
        const games = toFiniteNumber(row.games);
        const wins = toFiniteNumber(row.wins);
        const avgRaw = toNullableNumber(row.avg_mr_delta);
        bucketMap.set(key, {
          key,
          label: def.label,
          games,
          wins,
          losses: toFiniteNumber(row.losses),
          draws: toFiniteNumber(row.draws),
          winRatePct: calcPct(wins, games),
          sessionsReached: toFiniteNumber(row.sessions_count),
          netMr: toFiniteNumber(row.net_mr),
          avgMrDelta: avgRaw === null ? null : Math.round(avgRaw * 10) / 10,
        });
      }
    } else if (rowKind === "tilt_after3") {
      after3Losses = mapTiltRow(row);
    } else if (rowKind === "tilt_other") {
      baseline = mapTiltRow(row);
    } else if (rowKind === "summary") {
      totalSessions = toFiniteNumber(row.sessions_count);
      totalGames = toFiniteNumber(row.games);
      longestSessionGames = toFiniteNumber(row.max_game_num);
    }
  }

  const buckets: StaminaBucket[] = STAMINA_BUCKET_DEFS.map(
    (def) =>
      bucketMap.get(def.key) ?? {
        key: def.key,
        label: def.label,
        games: 0,
        wins: 0,
        losses: 0,
        draws: 0,
        winRatePct: null,
        sessionsReached: 0,
        netMr: 0,
        avgMrDelta: null,
      },
  );

  return {
    totalSessions,
    totalGames,
    avgMatchesPerSession:
      totalSessions > 0 ? Math.round((totalGames / totalSessions) * 10) / 10 : null,
    longestSessionGames,
    buckets,
    after3Losses,
    baseline,
  };
}

/** Parameterized DuckDB SQL query for View 7 (Regional Rivals keyed by immutable `opp_cfn_id`). */
export function buildRivalsQuery(
  filters: DashboardFilters,
  limit = 250,
  searchQuery = "",
): ParameterizedQuery {
  const { whereSql, params } = buildFilterWhereClause(filters);
  const q = searchQuery.trim().toLowerCase();
  const hasSearch = q.length > 0;
  const allParams: Array<string | number> = [];

  let matchedCharSlugs: string[] = [];
  if (hasSearch) {
    matchedCharSlugs = Object.entries(CHARACTER_DISPLAY_NAMES)
      .filter(([, label]) => label.toLowerCase().includes(q))
      .map(([slug]) => slug);
  }

  const baseSelectCols = `
        CAST(opp_cfn_id AS DOUBLE) AS opp_cfn_id,
        ARG_MAX(opp_latest_name, STRUCT_PACK(played_at, replay_id)) AS latest_name,
        CAST(COUNT(DISTINCT opp_name_snapshot) AS INTEGER) AS alias_count,
        ARG_MAX(opp_char_id, STRUCT_PACK(played_at, replay_id)) AS primary_char_id,
        ARG_MAX(opp_control_type, STRUCT_PACK(played_at, replay_id)) AS primary_control_type,
        CAST(COUNT(*) AS INTEGER) AS games,
        CAST(COALESCE(SUM(CASE WHEN result = 1 THEN 1 ELSE 0 END), 0) AS INTEGER) AS wins,
        CAST(COALESCE(SUM(CASE WHEN result = 0 THEN 1 ELSE 0 END), 0) AS INTEGER) AS losses,
        CAST(COALESCE(SUM(CASE WHEN result = 2 THEN 1 ELSE 0 END), 0) AS INTEGER) AS draws,
        CAST(COUNT(DISTINCT CASE WHEN set_outcome IN ('WIN', 'LOSS') THEN set_id END) AS INTEGER) AS completed_sets,
        CAST(COUNT(DISTINCT CASE WHEN set_outcome = 'WIN' THEN set_id END) AS INTEGER) AS sets_won,
        CAST(COALESCE(SUM(mr_delta), 0) AS INTEGER) AS net_mr,
        CAST(
          ARG_MAX(opp_mr, STRUCT_PACK(played_at, replay_id)) FILTER (WHERE opp_mr IS NOT NULL)
          AS INTEGER
        ) AS last_opp_mr,
        CAST(MIN(played_at) AS DOUBLE) AS first_seen_at,
        CAST(MAX(played_at) AS DOUBLE) AS last_seen_at`;

  let rivalsCteSql: string;
  if (!hasSearch) {
    allParams.push(...params, limit);
    rivalsCteSql = `
    filtered_opps AS (
      SELECT
        ${baseSelectCols}
      FROM matches
      ${whereSql}
      GROUP BY opp_cfn_id
      ORDER BY games DESC, last_seen_at DESC, opp_cfn_id ASC
      LIMIT ?
    )`;
  } else {
    allParams.push(q, ...params, q, q, q, q, ...matchedCharSlugs, limit);
    const charSlugClause =
      matchedCharSlugs.length > 0
        ? ` OR primary_char_id IN (${matchedCharSlugs.map(() => "?").join(", ")})`
        : "";

    rivalsCteSql = `
    grouped_opps AS (
      SELECT
        ${baseSelectCols},
        CAST(opp_cfn_id AS VARCHAR) AS opp_cfn_str,
        BOOL_OR(CONTAINS(LOWER(opp_name_snapshot), ?)) AS alias_matched
      FROM matches
      ${whereSql}
      GROUP BY opp_cfn_id
    ),
    filtered_opps AS (
      SELECT
        opp_cfn_id,
        latest_name,
        alias_count,
        primary_char_id,
        primary_control_type,
        games,
        wins,
        losses,
        draws,
        completed_sets,
        sets_won,
        net_mr,
        last_opp_mr,
        first_seen_at,
        last_seen_at
      FROM grouped_opps
      WHERE
        CONTAINS(LOWER(latest_name), ?)
        OR alias_matched
        OR CONTAINS(opp_cfn_str, ?)
        OR CONTAINS(LOWER(primary_char_id), ?)
        OR CONTAINS(LOWER(primary_control_type), ?)${charSlugClause}
      ORDER BY games DESC, last_seen_at DESC, opp_cfn_id ASC
      LIMIT ?
    )`;
  }

  let lifeWhereSql = "";
  if (filters.charId && filters.charId !== "all") {
    lifeWhereSql = "WHERE m.my_char_id = ?";
    allParams.push(filters.charId);
  }

  const sql = `
    WITH ${rivalsCteSql},
    lifetime_stats AS (
      SELECT
        CAST(m.opp_cfn_id AS DOUBLE) AS opp_cfn_id,
        CAST(COUNT(*) AS INTEGER) AS life_games,
        CAST(COALESCE(SUM(CASE WHEN m.result = 1 THEN 1 ELSE 0 END), 0) AS INTEGER) AS life_wins,
        CAST(COALESCE(SUM(CASE WHEN m.result = 0 THEN 1 ELSE 0 END), 0) AS INTEGER) AS life_losses,
        CAST(COALESCE(SUM(CASE WHEN m.result = 2 THEN 1 ELSE 0 END), 0) AS INTEGER) AS life_draws,
        CAST(COALESCE(SUM(m.mr_delta), 0) AS INTEGER) AS life_net_mr
      FROM matches m
      JOIN filtered_opps fo ON fo.opp_cfn_id = CAST(m.opp_cfn_id AS DOUBLE)
      ${lifeWhereSql}
      GROUP BY m.opp_cfn_id
    )
    SELECT
      fo.*,
      ls.life_games,
      ls.life_wins,
      ls.life_losses,
      ls.life_draws,
      ls.life_net_mr
    FROM filtered_opps fo
    JOIN lifetime_stats ls ON ls.opp_cfn_id = fo.opp_cfn_id
    ORDER BY fo.games DESC, fo.last_seen_at DESC, fo.opp_cfn_id ASC
  `;
  return { sql, params: allParams };
}

export function mapRivalRows(rows: ReadonlyArray<Record<string, unknown>>): RivalRow[] {
  return rows.map((row) => {
    const games = toFiniteNumber(row.games);
    const wins = toFiniteNumber(row.wins);
    const completedSets = toFiniteNumber(row.completed_sets);
    const setsWon = toFiniteNumber(row.sets_won);
    const lifeGames = toFiniteNumber(row.life_games);
    const lifeWins = toFiniteNumber(row.life_wins);

    return {
      cfnId: toFiniteNumber(row.opp_cfn_id),
      latestName: String(row.latest_name ?? ""),
      aliasCount: toFiniteNumber(row.alias_count, 1),
      primaryCharId: String(row.primary_char_id ?? ""),
      primaryControlType: String(row.primary_control_type ?? "classic") as ControlType,
      games,
      wins,
      losses: toFiniteNumber(row.losses),
      draws: toFiniteNumber(row.draws),
      winRatePct: calcPct(wins, games),
      completedSets,
      setsWon,
      setsLost: Math.max(0, completedSets - setsWon),
      setWinRatePct: calcPct(setsWon, completedSets),
      netMr: toFiniteNumber(row.net_mr),
      lastOppMr: toNullableNumber(row.last_opp_mr),
      firstSeenAt: toFiniteNumber(row.first_seen_at),
      lastSeenAt: toFiniteNumber(row.last_seen_at),
      lifeGames,
      lifeWins,
      lifeLosses: toFiniteNumber(row.life_losses),
      lifeDraws: toFiniteNumber(row.life_draws),
      lifeWinRatePct: calcPct(lifeWins, lifeGames),
      lifeNetMr: toFiniteNumber(row.life_net_mr),
    };
  });
}

function buildGameHistoryConditions(
  filters: DashboardFilters,
  options: GameHistoryFilterOptions,
): {
  clauses: string[];
  params: Array<string | number>;
  validRivalCfnId: number | null;
} {
  const { clauses, params } = buildFilterConditionsInternal(filters, true, true);

  if (options.resultFilter === "win") {
    clauses.push("result = 1");
  } else if (options.resultFilter === "loss") {
    clauses.push("result = 0");
  } else if (options.resultFilter === "draw") {
    clauses.push("result = 2");
  }

  let validRivalCfnId: number | null = null;
  if (options.rivalCfnId !== null) {
    if (Number.isSafeInteger(options.rivalCfnId) && options.rivalCfnId > 0) {
      validRivalCfnId = options.rivalCfnId;
      clauses.push("opp_cfn_id = ?");
      params.push(options.rivalCfnId);
    } else {
      clauses.push("1 = 0");
    }
  }

  const q = options.searchQuery.trim().toLowerCase();
  if (q.length > 0) {
    const matchedCharSlugs = Object.entries(CHARACTER_DISPLAY_NAMES)
      .filter(([, label]) => label.toLowerCase().includes(q))
      .map(([slug]) => slug);

    const charSlugClause =
      matchedCharSlugs.length > 0
        ? ` OR opp_char_id IN (${matchedCharSlugs.map(() => "?").join(", ")})`
        : "";

    clauses.push(
      `(CONTAINS(LOWER(opp_latest_name), ?) OR CONTAINS(LOWER(opp_name_snapshot), ?) OR CONTAINS(CAST(opp_cfn_id AS VARCHAR), ?) OR CONTAINS(LOWER(opp_char_id), ?) OR CONTAINS(LOWER(replay_id), ?)${charSlugClause})`,
    );
    params.push(q, q, q, q, q, ...matchedCharSlugs);
  }

  if (options.recurringOnly) {
    clauses.push("opp_cfn_id IN (SELECT opp_cfn_id FROM recurring_opps)");
  }

  return { clauses, params, validRivalCfnId };
}

function buildGameHistoryOrderBy(
  sortKey: GameHistorySortKey,
  sortDirection: SortDirection,
  alias = "",
): string {
  const p = alias ? `${alias}.` : "";
  const dir = sortDirection === "ascending" ? "ASC" : "DESC";

  switch (sortKey) {
    case "playedAt":
      return `${p}played_at ${dir}, ${p}replay_id ${dir}`;
    case "mrDelta":
      return `${p}mr_delta ${dir} NULLS LAST, ${p}played_at DESC, ${p}replay_id DESC`;
    case "myMrAfter":
      return `COALESCE(${p}my_mr_after, ${p}my_mr_before) ${dir} NULLS LAST, ${p}played_at DESC, ${p}replay_id DESC`;
    case "oppMr":
      return `${p}opp_mr ${dir} NULLS LAST, ${p}played_at DESC, ${p}replay_id DESC`;
  }
}

/** Parameterized DuckDB SQL query for Game History summary counts & optional pinned rival context. */
export function buildGameHistorySummaryQuery(
  filters: DashboardFilters,
  options: GameHistoryFilterOptions,
): ParameterizedQuery {
  const { clauses, params, validRivalCfnId } = buildGameHistoryConditions(filters, options);
  const allParams: Array<string | number> = [];
  const ctes: string[] = [];
  const hasCharScope = Boolean(filters.charId && filters.charId !== "all");

  if (options.recurringOnly) {
    let recurringWhere = "";
    if (hasCharScope) {
      recurringWhere = "WHERE my_char_id = ?";
      allParams.push(filters.charId);
    }
    ctes.push(`
    recurring_opps AS (
      SELECT opp_cfn_id
      FROM matches
      ${recurringWhere}
      GROUP BY opp_cfn_id
      HAVING COUNT(*) >= 2
    )`);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  allParams.push(...params);
  ctes.push(`
    filtered_matches AS (
      SELECT result, mr_delta
      FROM matches
      ${whereSql}
    )`,
  `
    summary_agg AS (
      SELECT
        CAST(COUNT(*) AS INTEGER) AS total_matches,
        CAST(COALESCE(SUM(CASE WHEN result = 1 THEN 1 ELSE 0 END), 0) AS INTEGER) AS wins,
        CAST(COALESCE(SUM(CASE WHEN result = 0 THEN 1 ELSE 0 END), 0) AS INTEGER) AS losses,
        CAST(COALESCE(SUM(CASE WHEN result = 2 THEN 1 ELSE 0 END), 0) AS INTEGER) AS draws,
        CAST(COALESCE(SUM(mr_delta), 0) AS INTEGER) AS net_mr
      FROM filtered_matches
    )`);

  if (validRivalCfnId !== null) {
    const pinnedClauses = ["opp_cfn_id = ?"];
    allParams.push(validRivalCfnId);
    if (hasCharScope) {
      pinnedClauses.push("my_char_id = ?");
      allParams.push(filters.charId);
    }
    ctes.push(`
    pinned_rival AS (
      SELECT
        CAST(opp_cfn_id AS DOUBLE) AS pinned_cfn_id,
        ARG_MAX(opp_latest_name, STRUCT_PACK(played_at, replay_id)) AS pinned_latest_name,
        ARG_MAX(opp_char_id, STRUCT_PACK(played_at, replay_id)) AS pinned_primary_char_id,
        ARG_MAX(opp_control_type, STRUCT_PACK(played_at, replay_id)) AS pinned_primary_control_type,
        CAST(COUNT(*) AS INTEGER) AS pinned_life_games,
        CAST(COALESCE(SUM(CASE WHEN result = 1 THEN 1 ELSE 0 END), 0) AS INTEGER) AS pinned_life_wins,
        CAST(COALESCE(SUM(CASE WHEN result = 0 THEN 1 ELSE 0 END), 0) AS INTEGER) AS pinned_life_losses,
        CAST(COALESCE(SUM(CASE WHEN result = 2 THEN 1 ELSE 0 END), 0) AS INTEGER) AS pinned_life_draws,
        CAST(COALESCE(SUM(mr_delta), 0) AS INTEGER) AS pinned_life_net_mr
      FROM matches
      WHERE ${pinnedClauses.join(" AND ")}
      GROUP BY opp_cfn_id
    )`);

    const sql = `
      WITH ${ctes.join(",")}
      SELECT
        s.total_matches,
        s.wins,
        s.losses,
        s.draws,
        s.net_mr,
        pr.pinned_cfn_id,
        pr.pinned_latest_name,
        pr.pinned_primary_char_id,
        pr.pinned_primary_control_type,
        pr.pinned_life_games,
        pr.pinned_life_wins,
        pr.pinned_life_losses,
        pr.pinned_life_draws,
        pr.pinned_life_net_mr
      FROM summary_agg s
      LEFT JOIN pinned_rival pr ON TRUE
    `;
    return { sql, params: allParams };
  }

  const sql = `
    WITH ${ctes.join(",")}
    SELECT
      total_matches,
      wins,
      losses,
      draws,
      net_mr,
      CAST(NULL AS DOUBLE) AS pinned_cfn_id,
      CAST(NULL AS VARCHAR) AS pinned_latest_name,
      CAST(NULL AS VARCHAR) AS pinned_primary_char_id,
      CAST(NULL AS VARCHAR) AS pinned_primary_control_type,
      CAST(NULL AS INTEGER) AS pinned_life_games,
      CAST(NULL AS INTEGER) AS pinned_life_wins,
      CAST(NULL AS INTEGER) AS pinned_life_losses,
      CAST(NULL AS INTEGER) AS pinned_life_draws,
      CAST(NULL AS INTEGER) AS pinned_life_net_mr
    FROM summary_agg
  `;
  return { sql, params: allParams };
}

/** Parameterized DuckDB SQL query for paginated Game History rows + session/rival rollups. */
export function buildGameHistoryPageQuery(
  filters: DashboardFilters,
  options: GameHistoryQueryOptions,
): ParameterizedQuery {
  const { clauses, params } = buildGameHistoryConditions(filters, options);
  const safePageSize = options.pageSize === 50 || options.pageSize === 100 ? options.pageSize : 25;
  const safePage = Number.isInteger(options.page) && options.page >= 1 ? options.page : 1;
  const offset = (safePage - 1) * safePageSize;
  const innerOrderBy = buildGameHistoryOrderBy(options.sortKey, options.sortDirection);
  const outerOrderBy = buildGameHistoryOrderBy(options.sortKey, options.sortDirection, "pm");

  const hasCharScope = Boolean(filters.charId && filters.charId !== "all");
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const allParams: Array<string | number> = [];
  const ctes: string[] = [];

  if (options.recurringOnly) {
    let recurringWhere = "";
    if (hasCharScope) {
      recurringWhere = "WHERE my_char_id = ?";
      allParams.push(filters.charId);
    }
    ctes.push(`
    recurring_opps AS (
      SELECT
        opp_cfn_id,
        CAST(COUNT(*) AS INTEGER) AS opp_life_games,
        CAST(COALESCE(SUM(CASE WHEN result = 1 THEN 1 ELSE 0 END), 0) AS INTEGER) AS opp_life_wins,
        CAST(COALESCE(SUM(CASE WHEN result = 0 THEN 1 ELSE 0 END), 0) AS INTEGER) AS opp_life_losses,
        CAST(COALESCE(SUM(CASE WHEN result = 2 THEN 1 ELSE 0 END), 0) AS INTEGER) AS opp_life_draws,
        CAST(COALESCE(SUM(mr_delta), 0) AS INTEGER) AS opp_life_net_mr,
        CAST(COUNT(DISTINCT opp_name_snapshot) AS INTEGER) AS opp_alias_count
      FROM matches
      ${recurringWhere}
      GROUP BY opp_cfn_id
      HAVING COUNT(*) >= 2
    )`);
  }

  allParams.push(...params, safePageSize, offset);

  ctes.push(
    `
    filtered_matches AS (
      SELECT
        replay_id,
        played_at,
        phase_id,
        phase_name,
        patch_version,
        session_id,
        set_id,
        game_in_set,
        set_outcome,
        my_char_id,
        my_side,
        result,
        rounds_won,
        rounds_lost,
        round_finishes,
        rating_type,
        my_mr_before,
        my_mr_after,
        mr_delta,
        my_lp_before,
        my_lp_after,
        lp_delta,
        opp_cfn_id,
        opp_name_snapshot,
        opp_latest_name,
        opp_char_id,
        opp_control_type,
        opp_mr,
        opp_lp
      FROM matches
      ${whereSql}
    )`,
    `
    paged_matches AS (
      SELECT *
      FROM filtered_matches
      ORDER BY ${innerOrderBy}
      LIMIT ? OFFSET ?
    )`,
  );

  if (!options.recurringOnly) {
    const oppLifeClauses = ["m.opp_cfn_id IN (SELECT DISTINCT opp_cfn_id FROM paged_matches)"];
    if (hasCharScope) {
      oppLifeClauses.push("m.my_char_id = ?");
      allParams.push(filters.charId);
    }
    ctes.push(`
    opp_lifetime AS (
      SELECT
        m.opp_cfn_id,
        CAST(COUNT(*) AS INTEGER) AS opp_life_games,
        CAST(COALESCE(SUM(CASE WHEN m.result = 1 THEN 1 ELSE 0 END), 0) AS INTEGER) AS opp_life_wins,
        CAST(COALESCE(SUM(CASE WHEN m.result = 0 THEN 1 ELSE 0 END), 0) AS INTEGER) AS opp_life_losses,
        CAST(COALESCE(SUM(CASE WHEN m.result = 2 THEN 1 ELSE 0 END), 0) AS INTEGER) AS opp_life_draws,
        CAST(COALESCE(SUM(m.mr_delta), 0) AS INTEGER) AS opp_life_net_mr,
        CAST(COUNT(DISTINCT m.opp_name_snapshot) AS INTEGER) AS opp_alias_count
      FROM matches m
      WHERE ${oppLifeClauses.join(" AND ")}
      GROUP BY m.opp_cfn_id
    )`);
  }

  ctes.push(`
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
    )`);

  const oppJoinTable = options.recurringOnly ? "recurring_opps" : "opp_lifetime";

  const sql = `
    WITH ${ctes.join(",")}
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
    JOIN ${oppJoinTable} ol ON ol.opp_cfn_id = pm.opp_cfn_id
    JOIN session_rollups sr ON sr.session_id = pm.session_id
    ORDER BY ${outerOrderBy}
  `;

  return { sql, params: allParams };
}

export function mapGameHistorySummaryRow(
  row: Record<string, unknown> | undefined,
): GameHistorySummary {
  const pinnedCfnId = toNullableNumber(row?.pinned_cfn_id);
  const pinnedRival: GameHistoryPinnedRival | null =
    pinnedCfnId !== null
      ? {
          cfnId: pinnedCfnId,
          latestName: String(row?.pinned_latest_name ?? ""),
          primaryCharId: String(row?.pinned_primary_char_id ?? ""),
          primaryControlType: String(row?.pinned_primary_control_type ?? "classic") as ControlType,
          lifeGames: toFiniteNumber(row?.pinned_life_games),
          lifeWins: toFiniteNumber(row?.pinned_life_wins),
          lifeLosses: toFiniteNumber(row?.pinned_life_losses),
          lifeDraws: toFiniteNumber(row?.pinned_life_draws),
          lifeNetMr: toFiniteNumber(row?.pinned_life_net_mr),
        }
      : null;

  return {
    totalMatches: toFiniteNumber(row?.total_matches),
    wins: toFiniteNumber(row?.wins),
    losses: toFiniteNumber(row?.losses),
    draws: toFiniteNumber(row?.draws),
    netMr: toFiniteNumber(row?.net_mr),
    pinnedRival,
  };
}

export function mapGameHistoryPageRows(
  rows: ReadonlyArray<Record<string, unknown>>,
): GameHistoryPage {
  const mappedRows: GameHistoryRow[] = [];
  const sessions: Record<string, GameHistorySessionMeta> = {};

  for (const row of rows) {
    const sessionId = String(row.session_id ?? "");
    const playedAt = toFiniteNumber(row.played_at);

    mappedRows.push({
      replayId: String(row.replay_id ?? ""),
      playedAt,
      phaseId: toFiniteNumber(row.phase_id),
      phaseName: String(row.phase_name ?? ""),
      patchVersion: String(row.patch_version ?? ""),
      sessionId,
      setId: String(row.set_id ?? ""),
      gameInSet: toFiniteNumber(row.game_in_set, 1),
      setOutcome: String(row.set_outcome ?? "ONE_AND_DONE_LOSS") as SetOutcome,
      myCharId: String(row.my_char_id ?? "ryu"),
      mySide: toNullableNumber(row.my_side),
      result: toFiniteNumber(row.result) as MatchResult,
      roundsWon: toFiniteNumber(row.rounds_won),
      roundsLost: toFiniteNumber(row.rounds_lost),
      roundFinishes:
        row.round_finishes === null || row.round_finishes === undefined
          ? null
          : String(row.round_finishes),
      ratingType: String(row.rating_type ?? "MR") === "LP" ? "LP" : "MR",
      myMrBefore: toNullableNumber(row.my_mr_before),
      myMrAfter: toNullableNumber(row.my_mr_after),
      mrDelta: toNullableNumber(row.mr_delta),
      myLpBefore: toNullableNumber(row.my_lp_before),
      myLpAfter: toNullableNumber(row.my_lp_after),
      lpDelta: toNullableNumber(row.lp_delta),
      oppCfnId: toFiniteNumber(row.opp_cfn_id),
      oppNameSnapshot: String(row.opp_name_snapshot ?? ""),
      oppLatestName: String(row.opp_latest_name ?? ""),
      oppCharId: String(row.opp_char_id ?? ""),
      oppControlType: String(row.opp_control_type ?? "classic") as ControlType,
      oppMr: toNullableNumber(row.opp_mr),
      oppLp: toNullableNumber(row.opp_lp),
      oppLifeGames: toFiniteNumber(row.opp_life_games, 1),
      oppLifeWins: toFiniteNumber(row.opp_life_wins),
      oppLifeLosses: toFiniteNumber(row.opp_life_losses),
      oppLifeDraws: toFiniteNumber(row.opp_life_draws),
      oppLifeNetMr: toFiniteNumber(row.opp_life_net_mr),
      oppAliasCount: toFiniteNumber(row.opp_alias_count, 1),
    });

    if (sessionId.length > 0 && !Object.hasOwn(sessions, sessionId)) {
      sessions[sessionId] = {
        sessionId,
        startedAt: toFiniteNumber(row.session_started_at, playedAt),
        endedAt: toFiniteNumber(row.session_ended_at, playedAt),
        games: toFiniteNumber(row.session_games, 1),
        wins: toFiniteNumber(row.session_wins),
        losses: toFiniteNumber(row.session_losses),
        draws: toFiniteNumber(row.session_draws),
        netMr: toFiniteNumber(row.session_net_mr),
      };
    }
  }

  return {
    rows: mappedRows,
    sessions,
  };
}
