import type { ControlType, MatchResult, SetOutcome } from "@sf6-stats/shared";
import type {
  DashboardFilters,
  FilterOptions,
  MatchupRow,
  MrTrajectoryPoint,
  OverviewKpis,
  PhaseOption,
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

/** Builds a positional-parameterized SQL `WHERE` clause from global `DashboardFilters`. */
export function buildFilterWhereClause(filters: DashboardFilters): {
  whereSql: string;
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
  if (filters.oppControlType === "classic" || filters.oppControlType === "modern") {
    clauses.push("opp_control_type = ?");
    params.push(filters.oppControlType);
  }

  const { fromSec, toSec } = parseDateRangeToEpochSeconds(filters.dateFrom, filters.dateTo);
  if (fromSec !== null) {
    clauses.push("played_at >= ?");
    params.push(fromSec);
  }
  if (toSec !== null) {
    clauses.push("played_at <= ?");
    params.push(toSec);
  }

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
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
