import {
  ArchiveMatchSchema,
  BattleStatsSnapshotSchema,
  RatingSnapshotSchema,
  SF6_STATS_VERSION,
  computeCornerMetrics,
  computeSnapshotModeDeltas,
  type ArchiveMatch,
  type BattleStatsSnapshot,
  type RatingSnapshot,
  type SnapshotModeDeltas,
} from "@sf6-stats/shared";
import type { D1DatabaseLike, D1PreparedStatementLike, D1ResultLike, WorkerConfig } from "./env";

const DATE_YYYY_MM_DD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export class QueryParamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QueryParamError";
  }
}

function calcPct(numerator: number, denominator: number): number | null {
  if (denominator <= 0) {
    return null;
  }
  return Math.round((numerator / denominator) * 1000) / 10;
}

function parseDateBoundToSec(raw: string, endOfDay: boolean, paramName: string): number {
  const trimmed = raw.trim();
  const match = DATE_YYYY_MM_DD_RE.exec(trimmed);
  if (!match) {
    throw new QueryParamError(`Query parameter '${paramName}' must be YYYY-MM-DD`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw new QueryParamError(`Query parameter '${paramName}' is not a valid calendar date`);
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
    throw new QueryParamError(`Query parameter '${paramName}' is not a valid calendar date`);
  }
  return Math.floor(ms / 1000);
}

function parseEpochBound(raw: string, paramName: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new QueryParamError(
      `Query parameter '${paramName}' must be a non-negative integer Unix epoch timestamp (seconds)`,
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new QueryParamError(
      `Query parameter '${paramName}' must be a non-negative safe integer Unix epoch timestamp (seconds)`,
    );
  }
  return parsed;
}

function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

interface ParsedCommonFilters {
  charId: string;
  phaseId: number | "all" | null;
  oppControlType: "all" | "classic" | "modern";
  fromSec: number | null;
  toSec: number | null;
}

function parsePhaseParam(url: URL): number | "all" | null {
  const rawPhase = url.searchParams.get("phase");
  if (rawPhase === null || rawPhase.trim().length === 0) {
    return null;
  }
  const trimmed = rawPhase.trim().toLowerCase();
  if (trimmed === "all") {
    return "all";
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new QueryParamError("Query parameter 'phase' must be 'all' or a non-negative integer");
  }
  return parsed;
}

function parseDateRangeParams(url: URL): { fromSec: number | null; toSec: number | null } {
  const rawFrom = url.searchParams.get("from")?.trim() ?? "";
  const rawFromTs = url.searchParams.get("fromTs")?.trim() ?? "";
  if (rawFrom.length > 0 && rawFromTs.length > 0) {
    throw new QueryParamError("Query parameters 'from' and 'fromTs' cannot be combined");
  }
  const fromSec =
    rawFromTs.length > 0
      ? parseEpochBound(rawFromTs, "fromTs")
      : rawFrom.length > 0
        ? parseDateBoundToSec(rawFrom, false, "from")
        : null;

  const rawTo = url.searchParams.get("to")?.trim() ?? "";
  const rawToTs = url.searchParams.get("toTs")?.trim() ?? "";
  if (rawTo.length > 0 && rawToTs.length > 0) {
    throw new QueryParamError("Query parameters 'to' and 'toTs' cannot be combined");
  }
  const toSec =
    rawToTs.length > 0
      ? parseEpochBound(rawToTs, "toTs")
      : rawTo.length > 0
        ? parseDateBoundToSec(rawTo, true, "to")
        : null;

  if (fromSec !== null && toSec !== null && fromSec > toSec) {
    throw new QueryParamError("Date range lower bound cannot exceed upper bound");
  }

  return { fromSec, toSec };
}

function parseCommonFilters(url: URL, config: WorkerConfig): ParsedCommonFilters {
  const rawChar = url.searchParams.get("char");
  const charId =
    rawChar === null || rawChar.trim().length === 0 ? config.primaryCharId : rawChar.trim();

  const phaseId = parsePhaseParam(url);

  const rawControl = url.searchParams.get("control");
  let oppControlType: "all" | "classic" | "modern" = "all";
  if (rawControl !== null && rawControl.trim().length > 0) {
    const normalized = rawControl.trim().toLowerCase();
    if (normalized !== "all" && normalized !== "classic" && normalized !== "modern") {
      throw new QueryParamError("Query parameter 'control' must be 'all', 'classic', or 'modern'");
    }
    oppControlType = normalized;
  }

  const { fromSec, toSec } = parseDateRangeParams(url);

  return {
    charId,
    phaseId,
    oppControlType,
    fromSec,
    toSec,
  };
}

function buildMatchFilterWhere(
  filters: ParsedCommonFilters,
  resolvedPhaseId: number | "all",
  tableAlias = "m",
): { whereSql: string; params: Array<string | number> } {
  const p = tableAlias ? `${tableAlias}.` : "";
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (filters.charId !== "all") {
    clauses.push(`${p}my_char_id = ?`);
    params.push(filters.charId);
  }
  if (resolvedPhaseId !== "all") {
    clauses.push(`${p}phase_id = ?`);
    params.push(resolvedPhaseId);
  }
  if (filters.oppControlType !== "all") {
    clauses.push(`${p}opp_control_type = ?`);
    params.push(filters.oppControlType);
  }
  if (filters.fromSec !== null) {
    clauses.push(`${p}played_at >= ?`);
    params.push(filters.fromSec);
  }
  if (filters.toSec !== null) {
    clauses.push(`${p}played_at <= ?`);
    params.push(filters.toSec);
  }

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}

function prepareEffectivePhaseStatement(
  db: D1DatabaseLike,
  filters: ParsedCommonFilters,
): D1PreparedStatementLike {
  const hasChar = filters.charId !== "all";
  return hasChar
    ? db
        .prepare("SELECT MAX(phase_id) AS latest_phase FROM matches WHERE my_char_id = ?")
        .bind(filters.charId)
    : db.prepare("SELECT MAX(phase_id) AS latest_phase FROM match_phase_stats WHERE games > 0");
}

function parseEffectivePhaseRow(row: { latest_phase: number | null } | undefined): number | "all" {
  if (row?.latest_phase !== null && row?.latest_phase !== undefined) {
    return row.latest_phase;
  }
  return "all";
}

async function resolveEffectivePhaseId(
  db: D1DatabaseLike,
  filters: ParsedCommonFilters,
): Promise<number | "all"> {
  if (filters.phaseId !== null) {
    return filters.phaseId;
  }

  const row = await prepareEffectivePhaseStatement(db, filters).first<{
    latest_phase: number | null;
  }>();
  return parseEffectivePhaseRow(row ?? undefined);
}

function prepareFilterOptionsStatements(db: D1DatabaseLike): D1PreparedStatementLike[] {
  return [
    db.prepare(
      `SELECT
         p.phase_id,
         p.name AS phase_name,
         p.season
       FROM match_phase_stats mps
       JOIN phases p ON p.phase_id = mps.phase_id
       WHERE mps.games > 0
       ORDER BY p.phase_id DESC`,
    ),
    db.prepare(
      `SELECT my_char_id, games
       FROM match_char_stats
       WHERE games > 0
       ORDER BY games DESC, my_char_id ASC`,
    ),
    db.prepare("SELECT MIN(played_at) AS min_played_at FROM matches"),
    db.prepare("SELECT MAX(played_at) AS max_played_at FROM matches"),
  ];
}

function parseFilterOptionsResults(
  batchResults: readonly D1ResultLike<Record<string, unknown>>[],
  offset = 0,
) {
  const phaseRows = (batchResults[offset]?.results ?? []) as Array<{
    phase_id: number;
    phase_name: string;
    season: number;
  }>;
  const charRows = (batchResults[offset + 1]?.results ?? []) as Array<{
    my_char_id: string;
    games: number;
  }>;
  const minRow = (batchResults[offset + 2]?.results[0] ?? null) as {
    min_played_at: number | null;
  } | null;
  const maxRow = (batchResults[offset + 3]?.results[0] ?? null) as {
    max_played_at: number | null;
  } | null;

  return {
    phases: phaseRows.map((r) => ({
      phaseId: r.phase_id,
      phaseName: r.phase_name,
      season: r.season,
    })),
    characters: charRows.map((r) => r.my_char_id),
    minPlayedAt: minRow?.min_played_at ?? null,
    maxPlayedAt: maxRow?.max_played_at ?? null,
  };
}

/** Handles `GET /api/health`. */
export async function handleHealth(db: D1DatabaseLike, config: WorkerConfig) {
  const [countRes, matchStatsRes, snapStatsRes] = await db.batch([
    db.prepare("SELECT COALESCE(SUM(games), 0) AS c FROM match_char_stats"),
    db.prepare("SELECT MAX(ingested_at) AS max_ingested_at FROM matches"),
    db.prepare("SELECT MAX(captured_at) AS max_captured_at FROM rating_snapshots"),
  ]);

  const countRow = (countRes?.results[0] ?? null) as { c: number } | null;
  const matchStats = (matchStatsRes?.results[0] ?? null) as {
    max_ingested_at: number | null;
  } | null;
  const snapStats = (snapStatsRes?.results[0] ?? null) as {
    max_captured_at: number | null;
  } | null;

  const maxIngested = matchStats?.max_ingested_at ?? null;
  const maxCaptured = snapStats?.max_captured_at ?? null;
  const lastSyncedAt =
    maxIngested !== null && maxCaptured !== null
      ? Math.max(maxIngested, maxCaptured)
      : (maxIngested ?? maxCaptured);

  return {
    status: "ok",
    service: "sf6-stats-worker",
    version: SF6_STATS_VERSION,
    cfnId: config.trackedCfnId,
    mainChar: config.primaryCharId,
    knownMatchesCount: countRow?.c ?? 0,
    lastSyncedAt,
  };
}

/** Handles `GET /api/known-replays?limit=200`. */
export async function handleKnownReplays(db: D1DatabaseLike, url: URL) {
  const rawLimit = url.searchParams.get("limit");
  let limit = 200;
  if (rawLimit !== null && rawLimit.trim().length > 0) {
    const parsed = Number(rawLimit);
    if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 2000) {
      throw new QueryParamError("Query parameter 'limit' must be an integer between 1 and 2000");
    }
    limit = parsed;
  }

  const [countRes, rowsRes] = await db.batch([
    db.prepare("SELECT COALESCE(SUM(games), 0) AS c FROM match_char_stats"),
    db
      .prepare("SELECT replay_id FROM matches ORDER BY played_at DESC, replay_id DESC LIMIT ?")
      .bind(limit),
  ]);

  const countRow = (countRes?.results[0] ?? null) as { c: number } | null;
  const rows = (rowsRes?.results ?? []) as Array<{ replay_id: string }>;

  return {
    count: countRow?.c ?? 0,
    replayIds: rows.map((r) => r.replay_id),
  };
}

interface TrajectoryMatchRow {
  replay_id: string;
  played_at: number;
  phase_id: number;
  phase_name: string;
  my_cfn_id: number;
  my_char_id: string;
  result: number;
  rating_type: "MR" | "LP";
  my_mr_before: number | null;
  my_mr_after: number | null;
  mr_delta: number | null;
  my_lp_before: number | null;
  my_lp_after: number | null;
  lp_delta: number | null;
  my_rank_code: number;
  opp_char_id: string;
  opp_control_type: string;
  opp_mr: number | null;
  opp_lp: number | null;
}

interface LatestProfileSnapRow {
  my_char_id: string;
  phase_id: number;
  master_rating: number;
  master_rating_ranking: number;
  league_point: number | null;
  league_rank: number;
  captured_at: number;
}

function buildTrajectoryMatchesAndSnapStatements(
  db: D1DatabaseLike,
  filters: ParsedCommonFilters,
  resolvedPhaseId: number | "all",
  config: WorkerConfig,
): [D1PreparedStatementLike, D1PreparedStatementLike] {
  const { whereSql, params } = buildMatchFilterWhere(filters, resolvedPhaseId, "m");

  // Latest /play profile snapshot for the scoped character (and phase when selected).
  const snapCharId = filters.charId === "all" ? config.primaryCharId : filters.charId;
  const snapStmt =
    resolvedPhaseId !== "all"
      ? db
          .prepare(
            `SELECT my_char_id, phase_id, master_rating, master_rating_ranking,
                    league_point, league_rank, captured_at
             FROM rating_snapshots
             WHERE my_cfn_id = ? AND my_char_id = ? AND phase_id = ? AND master_rating > 0
             ORDER BY captured_at DESC
             LIMIT 1`,
          )
          .bind(config.trackedCfnId, snapCharId, resolvedPhaseId)
      : db
          .prepare(
            `SELECT my_char_id, phase_id, master_rating, master_rating_ranking,
                    league_point, league_rank, captured_at
             FROM rating_snapshots
             WHERE my_cfn_id = ? AND my_char_id = ? AND master_rating > 0
             ORDER BY captured_at DESC
             LIMIT 1`,
          )
          .bind(config.trackedCfnId, snapCharId);

  const matchesStmt = db
    .prepare(
      `SELECT
         m.replay_id,
         m.played_at,
         m.phase_id,
         p.name AS phase_name,
         m.my_cfn_id,
         m.my_char_id,
         m.result,
         m.rating_type,
         m.my_mr_before,
         m.my_mr_after,
         m.mr_delta,
         m.my_lp_before,
         m.my_lp_after,
         m.lp_delta,
         m.my_rank_code,
         m.opp_char_id,
         m.opp_control_type,
         m.opp_mr,
         m.opp_lp
       FROM matches m
       JOIN phases p ON p.phase_id = m.phase_id
       ${whereSql}
       ORDER BY m.played_at ASC, m.replay_id ASC`,
    )
    .bind(...params);

  return [matchesStmt, snapStmt];
}

/** Handles `GET /api/trajectory`. */
export async function handleTrajectory(db: D1DatabaseLike, url: URL, config: WorkerConfig) {
  const filters = parseCommonFilters(url, config);
  const filterStmts = prepareFilterOptionsStatements(db);

  let resolvedPhaseId: number | "all";
  let filterOptions: ReturnType<typeof parseFilterOptionsResults>;
  let matchRows: TrajectoryMatchRow[];
  let latestSnap: LatestProfileSnapRow | null;

  if (filters.phaseId !== null) {
    resolvedPhaseId = filters.phaseId;
    const [matchesStmt, snapStmt] = buildTrajectoryMatchesAndSnapStatements(
      db,
      filters,
      resolvedPhaseId,
      config,
    );
    const batchResults = await db.batch([...filterStmts, matchesStmt, snapStmt]);
    filterOptions = parseFilterOptionsResults(batchResults, 0);
    matchRows = (batchResults[4]?.results ?? []) as unknown as TrajectoryMatchRow[];
    latestSnap = (batchResults[5]?.results[0] ?? null) as unknown as LatestProfileSnapRow | null;
  } else {
    const firstBatch = await db.batch([
      ...filterStmts,
      prepareEffectivePhaseStatement(db, filters),
    ]);
    filterOptions = parseFilterOptionsResults(firstBatch, 0);
    const phaseRow = (firstBatch[4]?.results[0] ?? undefined) as
      { latest_phase: number | null } | undefined;
    resolvedPhaseId = parseEffectivePhaseRow(phaseRow);

    const [matchesStmt, snapStmt] = buildTrajectoryMatchesAndSnapStatements(
      db,
      filters,
      resolvedPhaseId,
      config,
    );
    const secondBatch = await db.batch([matchesStmt, snapStmt]);
    matchRows = (secondBatch[0]?.results ?? []) as unknown as TrajectoryMatchRow[];
    latestSnap = (secondBatch[1]?.results[0] ?? null) as unknown as LatestProfileSnapRow | null;
  }

  const points: Array<{
    replayId: string;
    playedAt: number;
    phaseId: number;
    phaseName: string;
    myCharId: string;
    mr: number;
    mrBefore: number | null;
    mrDelta: number | null;
    result: number;
    oppCharId: string;
    oppControlType: string;
    oppMr: number | null;
  }> = [];

  const lpPoints: Array<{
    replayId: string;
    playedAt: number;
    phaseId: number;
    phaseName: string;
    myCharId: string;
    lp: number;
    lpBefore: number | null;
    lpDelta: number | null;
    result: number;
    oppCharId: string;
    oppControlType: string;
    oppLp: number | null;
  }> = [];

  const totalMatches = matchRows.length;
  let wins = 0;
  let losses = 0;
  let draws = 0;
  let startingMr: number | null = null;
  let currentMr: number | null = null;
  let peakMr: number | null = null;
  let lowMr: number | null = null;
  let netMr: number | null = null;
  let lpMatches = 0;

  for (const row of matchRows) {
    if (row.result === 1) {
      wins += 1;
    } else if (row.result === 0) {
      losses += 1;
    } else if (row.result === 2) {
      draws += 1;
    }

    if (row.rating_type === "MR") {
      if (row.my_mr_before !== null) {
        peakMr = peakMr === null ? row.my_mr_before : Math.max(peakMr, row.my_mr_before);
        lowMr = lowMr === null ? row.my_mr_before : Math.min(lowMr, row.my_mr_before);
      }
      if (row.my_mr_after !== null) {
        peakMr = peakMr === null ? row.my_mr_after : Math.max(peakMr, row.my_mr_after);
        lowMr = lowMr === null ? row.my_mr_after : Math.min(lowMr, row.my_mr_after);
      }
      if (row.mr_delta !== null) {
        netMr = (netMr ?? 0) + row.mr_delta;
      }

      const mr = row.my_mr_after ?? row.my_mr_before;
      if (mr !== null) {
        if (startingMr === null) {
          startingMr = row.my_mr_before ?? mr;
        }
        currentMr = mr;
        points.push({
          replayId: row.replay_id,
          playedAt: row.played_at,
          phaseId: row.phase_id,
          phaseName: row.phase_name,
          myCharId: row.my_char_id,
          mr,
          mrBefore: row.my_mr_before,
          mrDelta: row.mr_delta,
          result: row.result,
          oppCharId: row.opp_char_id,
          oppControlType: row.opp_control_type,
          oppMr: row.opp_mr,
        });
      }
    } else if (row.rating_type === "LP") {
      lpMatches += 1;
      const lp = row.my_lp_after ?? row.my_lp_before;
      if (lp !== null) {
        lpPoints.push({
          replayId: row.replay_id,
          playedAt: row.played_at,
          phaseId: row.phase_id,
          phaseName: row.phase_name,
          myCharId: row.my_char_id,
          lp,
          lpBefore: row.my_lp_before,
          lpDelta: row.lp_delta,
          result: row.result,
          oppCharId: row.opp_char_id,
          oppControlType: row.opp_control_type,
          oppLp: row.opp_lp,
        });
      }
    }
  }

  const currentRankCode = totalMatches > 0 ? matchRows[totalMatches - 1]!.my_rank_code : null;

  let latestProfileMr: {
    charId: string;
    phaseId: number;
    masterRating: number;
    masterRatingRanking: number;
    leaguePoint: number | null;
    leagueRank: number;
    capturedAt: number;
    linkedToLatestMatch: boolean;
  } | null = null;

  if (latestSnap) {
    const canDeriveNewestMatchFromResults =
      filters.oppControlType === "all" &&
      filters.fromSec === null &&
      filters.toSec === null &&
      (filters.charId === "all" || filters.charId === latestSnap.my_char_id) &&
      (resolvedPhaseId === "all" || resolvedPhaseId === latestSnap.phase_id);

    let newestMatchForSnap: {
      played_at: number;
      my_mr_after: number | null;
      phase_id: number;
    } | null = null;

    if (canDeriveNewestMatchFromResults) {
      for (let i = matchRows.length - 1; i >= 0; i -= 1) {
        const row = matchRows[i]!;
        if (
          row.my_cfn_id === config.trackedCfnId &&
          row.my_char_id === latestSnap.my_char_id &&
          row.phase_id === latestSnap.phase_id &&
          row.rating_type === "MR"
        ) {
          newestMatchForSnap = {
            played_at: row.played_at,
            my_mr_after: row.my_mr_after,
            phase_id: row.phase_id,
          };
          break;
        }
      }
    } else {
      newestMatchForSnap = await db
        .prepare(
          `SELECT played_at, my_mr_after, phase_id
           FROM matches
           WHERE my_cfn_id = ? AND my_char_id = ? AND phase_id = ? AND rating_type = 'MR'
           ORDER BY played_at DESC, replay_id DESC
           LIMIT 1`,
        )
        .bind(config.trackedCfnId, latestSnap.my_char_id, latestSnap.phase_id)
        .first<{ played_at: number; my_mr_after: number | null; phase_id: number }>();
    }

    const linkedToLatestMatch = Boolean(
      newestMatchForSnap &&
      newestMatchForSnap.my_mr_after === latestSnap.master_rating &&
      newestMatchForSnap.phase_id === latestSnap.phase_id &&
      latestSnap.captured_at >= newestMatchForSnap.played_at,
    );

    latestProfileMr = {
      charId: latestSnap.my_char_id,
      phaseId: latestSnap.phase_id,
      masterRating: latestSnap.master_rating,
      masterRatingRanking: latestSnap.master_rating_ranking,
      leaguePoint: latestSnap.league_point,
      leagueRank: latestSnap.league_rank,
      capturedAt: latestSnap.captured_at,
      linkedToLatestMatch,
    };
  }

  return {
    scope: {
      charId: filters.charId,
      phaseId: resolvedPhaseId,
    },
    filterOptions,
    kpis: {
      matches: totalMatches,
      wins,
      losses,
      draws,
      winRatePct: calcPct(wins, totalMatches),
      startingMr,
      currentMr,
      currentRankCode,
      peakMr,
      lowMr,
      netMr,
      lpMatches,
    },
    latestProfileMr,
    points,
    lpPoints,
  };
}

type HistorySortKey = "playedAt" | "mrDelta" | "myMrAfter" | "oppMr";
type HistorySortDir = "ascending" | "descending";

function buildHistoryOrderBy(
  sortKey: HistorySortKey,
  sortDir: HistorySortDir,
  alias = "m",
): string {
  const p = alias ? `${alias}.` : "";
  const dir = sortDir === "ascending" ? "ASC" : "DESC";
  switch (sortKey) {
    case "playedAt":
      return `${p}played_at ${dir}, ${p}replay_id ${dir}`;
    case "mrDelta":
      return `CASE WHEN ${p}mr_delta IS NULL THEN 1 ELSE 0 END ASC, ${p}mr_delta ${dir}, ${p}played_at DESC, ${p}replay_id DESC`;
    case "myMrAfter":
      return `CASE WHEN COALESCE(${p}my_mr_after, ${p}my_mr_before) IS NULL THEN 1 ELSE 0 END ASC, COALESCE(${p}my_mr_after, ${p}my_mr_before) ${dir}, ${p}played_at DESC, ${p}replay_id DESC`;
    case "oppMr":
      return `CASE WHEN ${p}opp_mr IS NULL THEN 1 ELSE 0 END ASC, ${p}opp_mr ${dir}, ${p}played_at DESC, ${p}replay_id DESC`;
  }
}

interface HistorySqlRow {
  replay_id: string;
  played_at: number;
  phase_id: number;
  phase_name: string;
  my_char_id: string;
  my_side: number | null;
  result: number;
  rounds_won: number;
  rounds_lost: number;
  round_finishes: string | null;
  rating_type: "MR" | "LP";
  my_mr_before: number | null;
  my_mr_after: number | null;
  mr_delta: number | null;
  my_lp_before: number | null;
  my_lp_after: number | null;
  lp_delta: number | null;
  opp_cfn_id: number;
  opp_name_snapshot: string;
  opp_latest_name: string;
  opp_char_id: string;
  opp_control_type: string;
  opp_mr: number | null;
  opp_lp: number | null;
  opp_life_games: number;
  opp_life_wins: number;
  opp_life_losses: number;
  opp_life_draws: number;
  opp_life_net_mr: number;
  opp_alias_count: number;
}

/** Handles `GET /api/history`. */
export async function handleHistory(db: D1DatabaseLike, url: URL, config: WorkerConfig) {
  const filters = parseCommonFilters(url, config);
  const resolvedPhaseId = await resolveEffectivePhaseId(db, filters);

  const rawResult = url.searchParams.get("result");
  let resultFilter: "all" | "win" | "loss" | "draw" = "all";
  if (rawResult !== null && rawResult.trim().length > 0) {
    const normalized = rawResult.trim().toLowerCase();
    if (
      normalized !== "all" &&
      normalized !== "win" &&
      normalized !== "loss" &&
      normalized !== "draw"
    ) {
      throw new QueryParamError("Query parameter 'result' must be 'all', 'win', 'loss', or 'draw'");
    }
    resultFilter = normalized;
  }

  const rawRival = url.searchParams.get("rival");
  let rivalCfnId: number | null = null;
  if (rawRival !== null && rawRival.trim().length > 0) {
    const parsed = Number(rawRival.trim());
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new QueryParamError("Query parameter 'rival' must be a positive integer CFN ID");
    }
    rivalCfnId = parsed;
  }

  const rawRecurring = url.searchParams.get("recurring");
  const recurringOnly = rawRecurring === "true" || rawRecurring === "1";

  const rawSort = url.searchParams.get("sort");
  let sortKey: HistorySortKey = "playedAt";
  if (rawSort !== null && rawSort.trim().length > 0) {
    const trimmed = rawSort.trim();
    if (
      trimmed !== "playedAt" &&
      trimmed !== "mrDelta" &&
      trimmed !== "myMrAfter" &&
      trimmed !== "oppMr"
    ) {
      throw new QueryParamError(
        "Query parameter 'sort' must be 'playedAt', 'mrDelta', 'myMrAfter', or 'oppMr'",
      );
    }
    sortKey = trimmed;
  }

  const rawDir = url.searchParams.get("dir");
  let sortDir: HistorySortDir = "descending";
  if (rawDir !== null && rawDir.trim().length > 0) {
    const normalized = rawDir.trim().toLowerCase();
    if (normalized !== "ascending" && normalized !== "descending") {
      throw new QueryParamError("Query parameter 'dir' must be 'ascending' or 'descending'");
    }
    sortDir = normalized;
  }

  const rawPage = url.searchParams.get("page");
  let page = 1;
  if (rawPage !== null && rawPage.trim().length > 0) {
    const parsed = Number(rawPage.trim());
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new QueryParamError("Query parameter 'page' must be a positive integer");
    }
    page = parsed;
  }

  const rawPageSize = url.searchParams.get("pageSize");
  let pageSize: 25 | 50 | 100 = 25;
  if (rawPageSize !== null && rawPageSize.trim().length > 0) {
    const parsed = Number(rawPageSize.trim());
    if (parsed !== 25 && parsed !== 50 && parsed !== 100) {
      throw new QueryParamError("Query parameter 'pageSize' must be 25, 50, or 100");
    }
    pageSize = parsed;
  }

  const searchQuery = url.searchParams.get("q")?.trim() ?? "";

  const baseWhere = buildMatchFilterWhere(filters, resolvedPhaseId, "m");
  const clauses = baseWhere.whereSql ? [baseWhere.whereSql.replace(/^WHERE\s+/, "")] : [];
  const filterParams: Array<string | number> = [...baseWhere.params];

  if (resultFilter === "win") {
    clauses.push("m.result = 1");
  } else if (resultFilter === "loss") {
    clauses.push("m.result = 0");
  } else if (resultFilter === "draw") {
    clauses.push("m.result = 2");
  }

  if (rivalCfnId !== null) {
    clauses.push("m.opp_cfn_id = ?");
    filterParams.push(rivalCfnId);
  }

  if (recurringOnly) {
    clauses.push("ol.opp_life_games >= 2");
  }

  if (searchQuery.length > 0) {
    const escaped = `%${escapeSqlLikePattern(searchQuery.toLowerCase())}%`;
    clauses.push(
      `(LOWER(m.opp_name_snapshot) LIKE ? ESCAPE '\\' OR LOWER(ol.opp_latest_name) LIKE ? ESCAPE '\\' OR LOWER(m.opp_char_id) LIKE ? ESCAPE '\\' OR LOWER(m.replay_id) LIKE ? ESCAPE '\\' OR CAST(m.opp_cfn_id AS TEXT) LIKE ? ESCAPE '\\')`,
    );
    filterParams.push(escaped, escaped, escaped, escaped, escaped);
  }

  const hasCharScope = filters.charId !== "all";
  const oppLifetimeWhere = hasCharScope ? "WHERE my_char_id = ?" : "";
  const oppLifetimeParams: Array<string | number> = hasCharScope ? [filters.charId] : [];
  const fullWhereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const innerOrderBy = buildHistoryOrderBy(sortKey, sortDir, "m");
  const outerOrderBy = buildHistoryOrderBy(sortKey, sortDir, "pm");
  const offset = (page - 1) * pageSize;

  const needsFullOppCte = recurringOnly || searchQuery.length > 0;

  let summaryStmt: D1PreparedStatementLike;
  let rowsStmt: D1PreparedStatementLike;

  if (needsFullOppCte) {
    const oppLifetimeCte = `
      opp_latest AS (
        SELECT
          opp_cfn_id,
          opp_name_snapshot AS opp_latest_name,
          ROW_NUMBER() OVER (PARTITION BY opp_cfn_id ORDER BY played_at DESC, replay_id DESC) AS rn
        FROM matches
        ${oppLifetimeWhere}
      ),
      opp_lifetime AS (
        SELECT
          m2.opp_cfn_id,
          MAX(CASE WHEN ol2.rn = 1 THEN ol2.opp_latest_name END) AS opp_latest_name,
          COUNT(*) AS opp_life_games,
          COALESCE(SUM(CASE WHEN m2.result = 1 THEN 1 ELSE 0 END), 0) AS opp_life_wins,
          COALESCE(SUM(CASE WHEN m2.result = 0 THEN 1 ELSE 0 END), 0) AS opp_life_losses,
          COALESCE(SUM(CASE WHEN m2.result = 2 THEN 1 ELSE 0 END), 0) AS opp_life_draws,
          COALESCE(SUM(m2.mr_delta), 0) AS opp_life_net_mr,
          COUNT(DISTINCT m2.opp_name_snapshot) AS opp_alias_count
        FROM matches m2
        JOIN opp_latest ol2 ON ol2.opp_cfn_id = m2.opp_cfn_id AND ol2.rn = 1
        ${hasCharScope ? "WHERE m2.my_char_id = ?" : ""}
        GROUP BY m2.opp_cfn_id
      )`;

    const oppCteBindings = hasCharScope ? [...oppLifetimeParams, ...oppLifetimeParams] : [];

    summaryStmt = db
      .prepare(
        `WITH ${oppLifetimeCte}
         SELECT
           COUNT(*) AS total_matches,
           COALESCE(SUM(CASE WHEN m.result = 1 THEN 1 ELSE 0 END), 0) AS wins,
           COALESCE(SUM(CASE WHEN m.result = 0 THEN 1 ELSE 0 END), 0) AS losses,
           COALESCE(SUM(CASE WHEN m.result = 2 THEN 1 ELSE 0 END), 0) AS draws,
           COALESCE(SUM(m.mr_delta), 0) AS net_mr
         FROM matches m
         JOIN opp_lifetime ol ON ol.opp_cfn_id = m.opp_cfn_id
         ${fullWhereSql}`,
      )
      .bind(...oppCteBindings, ...filterParams);

    rowsStmt = db
      .prepare(
        `WITH ${oppLifetimeCte}
         SELECT
           m.replay_id,
           m.played_at,
           m.phase_id,
           p.name AS phase_name,
           m.my_char_id,
           m.my_side,
           m.result,
           m.rounds_won,
           m.rounds_lost,
           m.round_finishes,
           m.rating_type,
           m.my_mr_before,
           m.my_mr_after,
           m.mr_delta,
           m.my_lp_before,
           m.my_lp_after,
           m.lp_delta,
           m.opp_cfn_id,
           m.opp_name_snapshot,
           ol.opp_latest_name,
           m.opp_char_id,
           m.opp_control_type,
           m.opp_mr,
           m.opp_lp,
           ol.opp_life_games,
           ol.opp_life_wins,
           ol.opp_life_losses,
           ol.opp_life_draws,
           ol.opp_life_net_mr,
           ol.opp_alias_count
         FROM matches m
         JOIN phases p ON p.phase_id = m.phase_id
         JOIN opp_lifetime ol ON ol.opp_cfn_id = m.opp_cfn_id
         ${fullWhereSql}
         ORDER BY ${innerOrderBy}
         LIMIT ? OFFSET ?`,
      )
      .bind(...oppCteBindings, ...filterParams, pageSize, offset);
  } else {
    summaryStmt = db
      .prepare(
        `SELECT
           COUNT(*) AS total_matches,
           COALESCE(SUM(CASE WHEN m.result = 1 THEN 1 ELSE 0 END), 0) AS wins,
           COALESCE(SUM(CASE WHEN m.result = 0 THEN 1 ELSE 0 END), 0) AS losses,
           COALESCE(SUM(CASE WHEN m.result = 2 THEN 1 ELSE 0 END), 0) AS draws,
           COALESCE(SUM(m.mr_delta), 0) AS net_mr
         FROM matches m
         ${fullWhereSql}`,
      )
      .bind(...filterParams);

    const pagedOppScope = hasCharScope ? "AND m2.my_char_id = ?" : "";
    const pagedLatestScope = hasCharScope ? "AND my_char_id = ?" : "";
    const pagedOppBindings = hasCharScope ? [...oppLifetimeParams, ...oppLifetimeParams] : [];

    rowsStmt = db
      .prepare(
        `WITH paged_matches AS (
           SELECT
             m.replay_id,
             m.played_at,
             m.phase_id,
             p.name AS phase_name,
             m.my_char_id,
             m.my_side,
             m.result,
             m.rounds_won,
             m.rounds_lost,
             m.round_finishes,
             m.rating_type,
             m.my_mr_before,
             m.my_mr_after,
             m.mr_delta,
             m.my_lp_before,
             m.my_lp_after,
             m.lp_delta,
             m.opp_cfn_id,
             m.opp_name_snapshot,
             m.opp_char_id,
             m.opp_control_type,
             m.opp_mr,
             m.opp_lp
           FROM matches m
           JOIN phases p ON p.phase_id = m.phase_id
           ${fullWhereSql}
           ORDER BY ${innerOrderBy}
           LIMIT ? OFFSET ?
         ),
         opp_latest AS (
           SELECT
             opp_cfn_id,
             opp_name_snapshot AS opp_latest_name,
             ROW_NUMBER() OVER (PARTITION BY opp_cfn_id ORDER BY played_at DESC, replay_id DESC) AS rn
           FROM matches
           WHERE opp_cfn_id IN (SELECT DISTINCT opp_cfn_id FROM paged_matches)
           ${pagedLatestScope}
         ),
         opp_lifetime AS (
           SELECT
             m2.opp_cfn_id,
             MAX(CASE WHEN ol2.rn = 1 THEN ol2.opp_latest_name END) AS opp_latest_name,
             COUNT(*) AS opp_life_games,
             COALESCE(SUM(CASE WHEN m2.result = 1 THEN 1 ELSE 0 END), 0) AS opp_life_wins,
             COALESCE(SUM(CASE WHEN m2.result = 0 THEN 1 ELSE 0 END), 0) AS opp_life_losses,
             COALESCE(SUM(CASE WHEN m2.result = 2 THEN 1 ELSE 0 END), 0) AS opp_life_draws,
             COALESCE(SUM(m2.mr_delta), 0) AS opp_life_net_mr,
             COUNT(DISTINCT m2.opp_name_snapshot) AS opp_alias_count
           FROM matches m2
           JOIN opp_latest ol2 ON ol2.opp_cfn_id = m2.opp_cfn_id AND ol2.rn = 1
           WHERE m2.opp_cfn_id IN (SELECT DISTINCT opp_cfn_id FROM paged_matches)
           ${pagedOppScope}
           GROUP BY m2.opp_cfn_id
         )
         SELECT
           pm.replay_id,
           pm.played_at,
           pm.phase_id,
           pm.phase_name,
           pm.my_char_id,
           pm.my_side,
           pm.result,
           pm.rounds_won,
           pm.rounds_lost,
           pm.round_finishes,
           pm.rating_type,
           pm.my_mr_before,
           pm.my_mr_after,
           pm.mr_delta,
           pm.my_lp_before,
           pm.my_lp_after,
           pm.lp_delta,
           pm.opp_cfn_id,
           pm.opp_name_snapshot,
           ol.opp_latest_name,
           pm.opp_char_id,
           pm.opp_control_type,
           pm.opp_mr,
           pm.opp_lp,
           ol.opp_life_games,
           ol.opp_life_wins,
           ol.opp_life_losses,
           ol.opp_life_draws,
           ol.opp_life_net_mr,
           ol.opp_alias_count
         FROM paged_matches pm
         JOIN opp_lifetime ol ON ol.opp_cfn_id = pm.opp_cfn_id
         ORDER BY ${outerOrderBy}`,
      )
      .bind(...filterParams, pageSize, offset, ...pagedOppBindings);
  }

  const pinnedCharClause = hasCharScope ? "AND my_char_id = ?" : "";
  const pinnedBindings = hasCharScope
    ? [rivalCfnId, filters.charId, rivalCfnId, filters.charId]
    : [rivalCfnId, rivalCfnId];

  const batchStmts: D1PreparedStatementLike[] = [summaryStmt, rowsStmt];
  if (rivalCfnId !== null) {
    batchStmts.push(
      db
        .prepare(
          `WITH opp_latest AS (
             SELECT
               opp_cfn_id,
               opp_name_snapshot AS opp_latest_name,
               opp_char_id AS opp_primary_char_id,
               opp_control_type AS opp_primary_control_type,
               ROW_NUMBER() OVER (ORDER BY played_at DESC, replay_id DESC) AS rn
             FROM matches
             WHERE opp_cfn_id = ?
             ${pinnedCharClause}
           )
           SELECT
             m2.opp_cfn_id,
             MAX(CASE WHEN ol2.rn = 1 THEN ol2.opp_latest_name END) AS opp_latest_name,
             MAX(CASE WHEN ol2.rn = 1 THEN ol2.opp_primary_char_id END) AS opp_primary_char_id,
             MAX(CASE WHEN ol2.rn = 1 THEN ol2.opp_primary_control_type END) AS opp_primary_control_type,
             COUNT(*) AS opp_life_games,
             COALESCE(SUM(CASE WHEN m2.result = 1 THEN 1 ELSE 0 END), 0) AS opp_life_wins,
             COALESCE(SUM(CASE WHEN m2.result = 0 THEN 1 ELSE 0 END), 0) AS opp_life_losses,
             COALESCE(SUM(CASE WHEN m2.result = 2 THEN 1 ELSE 0 END), 0) AS opp_life_draws,
             COALESCE(SUM(m2.mr_delta), 0) AS opp_life_net_mr
           FROM matches m2
           JOIN opp_latest ol2 ON ol2.opp_cfn_id = m2.opp_cfn_id AND ol2.rn = 1
           WHERE m2.opp_cfn_id = ?
           ${pinnedCharClause}
           GROUP BY m2.opp_cfn_id`,
        )
        .bind(...pinnedBindings),
    );
  }

  const batchResults = await db.batch(batchStmts);
  const summaryRow = (batchResults[0]?.results[0] ?? null) as {
    total_matches: number;
    wins: number;
    losses: number;
    draws: number;
    net_mr: number;
  } | null;
  const rowsRes = {
    results: (batchResults[1]?.results ?? []) as unknown as HistorySqlRow[],
  };
  const pinnedRow =
    rivalCfnId !== null
      ? ((batchResults[2]?.results[0] ?? null) as {
          opp_cfn_id: number;
          opp_latest_name: string;
          opp_primary_char_id: string;
          opp_primary_control_type: string;
          opp_life_games: number;
          opp_life_wins: number;
          opp_life_losses: number;
          opp_life_draws: number;
          opp_life_net_mr: number;
        } | null)
      : null;

  const totalMatches = summaryRow?.total_matches ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalMatches / pageSize));

  return {
    scope: {
      charId: filters.charId,
      phaseId: resolvedPhaseId,
    },
    summary: {
      totalMatches,
      wins: summaryRow?.wins ?? 0,
      losses: summaryRow?.losses ?? 0,
      draws: summaryRow?.draws ?? 0,
      netMr: summaryRow?.net_mr ?? 0,
      pinnedRival: pinnedRow
        ? {
            cfnId: pinnedRow.opp_cfn_id,
            latestName: pinnedRow.opp_latest_name,
            primaryCharId: pinnedRow.opp_primary_char_id,
            primaryControlType: pinnedRow.opp_primary_control_type,
            lifeGames: pinnedRow.opp_life_games,
            lifeWins: pinnedRow.opp_life_wins,
            lifeLosses: pinnedRow.opp_life_losses,
            lifeDraws: pinnedRow.opp_life_draws,
            lifeNetMr: pinnedRow.opp_life_net_mr,
          }
        : null,
    },
    pagination: {
      page,
      pageSize,
      totalMatches,
      totalPages,
    },
    rows: rowsRes.results.map((r) => ({
      replayId: r.replay_id,
      playedAt: r.played_at,
      phaseId: r.phase_id,
      phaseName: r.phase_name,
      myCharId: r.my_char_id,
      mySide: r.my_side,
      result: r.result,
      roundsWon: r.rounds_won,
      roundsLost: r.rounds_lost,
      roundFinishes: r.round_finishes,
      ratingType: r.rating_type,
      myMrBefore: r.my_mr_before,
      myMrAfter: r.my_mr_after,
      mrDelta: r.mr_delta,
      myLpBefore: r.my_lp_before,
      myLpAfter: r.my_lp_after,
      lpDelta: r.lp_delta,
      oppCfnId: r.opp_cfn_id,
      oppNameSnapshot: r.opp_name_snapshot,
      oppLatestName: r.opp_latest_name,
      oppCharId: r.opp_char_id,
      oppControlType: r.opp_control_type,
      oppMr: r.opp_mr,
      oppLp: r.opp_lp,
      oppLifeGames: r.opp_life_games,
      oppLifeWins: r.opp_life_wins,
      oppLifeLosses: r.opp_life_losses,
      oppLifeDraws: r.opp_life_draws,
      oppLifeNetMr: r.opp_life_net_mr,
      oppAliasCount: r.opp_alias_count,
    })),
  };
}

interface PlayStatsSqlRow {
  snapshot_id: number;
  captured_at: number;
  phase_id: number;
  season_id: number | null;
  corner_time_sec: number;
  cornered_time_sec: number;
  rank_match_play_count: number;
  casual_match_play_count: number;
  battle_hub_match_play_count: number;
  custom_room_match_play_count: number;
}

export interface PlayStatsPointResponse {
  snapshotId: number;
  capturedAt: number;
  phaseId: number;
  seasonId: number | null;
  cornerTimeSec: number;
  corneredTimeSec: number;
  cornerDiffSec: number;
  cornerSharePct: number | null;
  rankMatchPlayCount: number;
  casualMatchPlayCount: number;
  battleHubMatchPlayCount: number;
  customRoomMatchPlayCount: number;
  deltas: SnapshotModeDeltas;
}

/** Handles `GET /api/play-stats` (profile-wide Corner Pressure snapshots, ignoring `char`/`control`). */
export async function handlePlayStats(db: D1DatabaseLike, url: URL, config: WorkerConfig) {
  const phaseParam = parsePhaseParam(url);
  const { fromSec, toSec } = parseDateRangeParams(url);

  let resolvedPhaseId: number | "all";
  if (phaseParam !== null) {
    resolvedPhaseId = phaseParam;
  } else {
    const [matchPhaseRes, snapPhaseRes] = await db.batch([
      db.prepare("SELECT MAX(phase_id) AS latest_phase FROM match_phase_stats WHERE games > 0"),
      db
        .prepare(
          "SELECT MAX(phase_id) AS latest_phase FROM battle_stats_snapshots WHERE my_cfn_id = ?",
        )
        .bind(config.trackedCfnId),
    ]);
    const matchPhaseRow = (matchPhaseRes?.results[0] ?? null) as {
      latest_phase: number | null;
    } | null;
    const snapPhaseRow = (snapPhaseRes?.results[0] ?? null) as {
      latest_phase: number | null;
    } | null;
    if (matchPhaseRow?.latest_phase !== null && matchPhaseRow?.latest_phase !== undefined) {
      resolvedPhaseId = matchPhaseRow.latest_phase;
    } else if (snapPhaseRow?.latest_phase !== null && snapPhaseRow?.latest_phase !== undefined) {
      resolvedPhaseId = snapPhaseRow.latest_phase;
    } else {
      resolvedPhaseId = "all";
    }
  }

  const clauses: string[] = ["my_cfn_id = ?"];
  const params: Array<string | number> = [config.trackedCfnId];
  if (resolvedPhaseId !== "all") {
    clauses.push("phase_id = ?");
    params.push(resolvedPhaseId);
  }
  if (fromSec !== null) {
    clauses.push("captured_at >= ?");
    params.push(fromSec);
  }
  if (toSec !== null) {
    clauses.push("captured_at <= ?");
    params.push(toSec);
  }

  const rowsRes = await db
    .prepare(
      `SELECT
         snapshot_id, captured_at, phase_id, season_id,
         corner_time_sec, cornered_time_sec,
         rank_match_play_count, casual_match_play_count,
         battle_hub_match_play_count, custom_room_match_play_count
       FROM battle_stats_snapshots
       WHERE ${clauses.join(" AND ")}
       ORDER BY captured_at ASC, snapshot_id ASC`,
    )
    .bind(...params)
    .all<PlayStatsSqlRow>();

  let priorRow: PlayStatsSqlRow | null = null;
  if (rowsRes.results.length > 0) {
    const firstRow = rowsRes.results[0]!;
    priorRow = await db
      .prepare(
        `SELECT
           snapshot_id, captured_at, phase_id, season_id,
           corner_time_sec, cornered_time_sec,
           rank_match_play_count, casual_match_play_count,
           battle_hub_match_play_count, custom_room_match_play_count
         FROM battle_stats_snapshots
         WHERE my_cfn_id = ?
           AND captured_at <= ?
           AND (captured_at < ? OR snapshot_id < ?)
         ORDER BY captured_at DESC, snapshot_id DESC
         LIMIT 1`,
      )
      .bind(config.trackedCfnId, firstRow.captured_at, firstRow.captured_at, firstRow.snapshot_id)
      .first<PlayStatsSqlRow>();
  }

  const snapshots: PlayStatsPointResponse[] = [];
  let prevRow: PlayStatsSqlRow | null = priorRow;
  for (const row of rowsRes.results) {
    const metrics = computeCornerMetrics(row.corner_time_sec, row.cornered_time_sec);
    const deltas = computeSnapshotModeDeltas(row, prevRow);
    snapshots.push({
      snapshotId: row.snapshot_id,
      capturedAt: row.captured_at,
      phaseId: row.phase_id,
      seasonId: row.season_id,
      cornerTimeSec: row.corner_time_sec,
      corneredTimeSec: row.cornered_time_sec,
      cornerDiffSec: metrics.cornerDiffSec,
      cornerSharePct: metrics.cornerSharePct,
      rankMatchPlayCount: row.rank_match_play_count,
      casualMatchPlayCount: row.casual_match_play_count,
      battleHubMatchPlayCount: row.battle_hub_match_play_count,
      customRoomMatchPlayCount: row.custom_room_match_play_count,
      deltas,
    });
    prevRow = row;
  }

  return {
    scope: {
      cfnId: config.trackedCfnId,
      phaseId: resolvedPhaseId,
      profileWide: true as const,
    },
    latest: snapshots.length > 0 ? snapshots[snapshots.length - 1]! : null,
    snapshots,
  };
}

const EXPORT_PAGE_SIZE = 500;

interface ExportBattleStatsRow {
  snapshot_id: number;
  captured_at: number;
  phase_id: number;
  my_cfn_id: number;
  season_id: number | null;
  corner_time_sec: number;
  cornered_time_sec: number;
  rank_match_play_count: number;
  casual_match_play_count: number;
  battle_hub_match_play_count: number;
  custom_room_match_play_count: number;
  extra_stats_json: string;
  raw_source: BattleStatsSnapshot["raw_source"];
}

interface ExportSnapshotRow {
  snapshot_id: number;
  captured_at: number;
  phase_id: number;
  my_cfn_id: number;
  my_char_id: string;
  master_rating: number;
  master_rating_ranking: number;
  league_point: number | null;
  league_rank: number;
  season_id: number | null;
  raw_source: RatingSnapshot["raw_source"];
}

interface ExportMatchRow {
  replay_id: string;
  played_at: number;
  phase_id: number;
  my_cfn_id: number;
  my_char_id: string;
  my_control_type: ArchiveMatch["my_control_type"];
  my_side: ArchiveMatch["my_side"];
  result: ArchiveMatch["result"];
  rounds_won: number;
  rounds_lost: number;
  round_finishes: string | null;
  rating_type: ArchiveMatch["rating_type"];
  my_mr_reported: number | null;
  my_lp_reported: number | null;
  my_rank_code: number;
  opp_cfn_id: number;
  opp_name_snapshot: string;
  opp_char_id: string;
  opp_control_type: ArchiveMatch["opp_control_type"];
  opp_mr: number | null;
  opp_lp: number | null;
  opp_rank_code: number | null;
  raw_source: ArchiveMatch["raw_source"];
  ingested_at: number;
}

/** Handles `GET /api/export.jsonl?type=matches|snapshots|play_stats` via bounded keyset-paginated streaming. */
export function handleExportJsonl(
  db: D1DatabaseLike,
  url: URL,
  pageSize: number = EXPORT_PAGE_SIZE,
): ReadableStream<Uint8Array> {
  const rawType = url.searchParams.get("type")?.trim().toLowerCase() ?? "matches";
  if (rawType !== "matches" && rawType !== "snapshots" && rawType !== "play_stats") {
    throw new QueryParamError(
      "Query parameter 'type' must be 'matches', 'snapshots', or 'play_stats'",
    );
  }

  const safePageSize = Math.max(1, Math.min(1000, Math.round(pageSize)));
  const encoder = new TextEncoder();

  if (rawType === "play_stats") {
    return new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          let cursorCapturedAt: number | null = null;
          let cursorSnapshotId = 0;

          while (true) {
            const res: { results: ExportBattleStatsRow[] } =
              cursorCapturedAt === null
                ? await db
                    .prepare(
                      `SELECT snapshot_id, captured_at, phase_id, my_cfn_id, season_id,
                              corner_time_sec, cornered_time_sec,
                              rank_match_play_count, casual_match_play_count,
                              battle_hub_match_play_count, custom_room_match_play_count,
                              extra_stats_json, raw_source
                       FROM battle_stats_snapshots
                       ORDER BY captured_at ASC, snapshot_id ASC
                       LIMIT ?`,
                    )
                    .bind(safePageSize)
                    .all<ExportBattleStatsRow>()
                : await db
                    .prepare(
                      `SELECT snapshot_id, captured_at, phase_id, my_cfn_id, season_id,
                              corner_time_sec, cornered_time_sec,
                              rank_match_play_count, casual_match_play_count,
                              battle_hub_match_play_count, custom_room_match_play_count,
                              extra_stats_json, raw_source
                       FROM battle_stats_snapshots
                       WHERE captured_at > ? OR (captured_at = ? AND snapshot_id > ?)
                       ORDER BY captured_at ASC, snapshot_id ASC
                       LIMIT ?`,
                    )
                    .bind(cursorCapturedAt, cursorCapturedAt, cursorSnapshotId, safePageSize)
                    .all<ExportBattleStatsRow>();

            if (res.results.length === 0) {
              break;
            }

            let chunkText = "";
            for (const row of res.results) {
              const line = JSON.stringify(
                BattleStatsSnapshotSchema.parse({
                  v: 1,
                  captured_at: row.captured_at,
                  phase_id: row.phase_id,
                  my_cfn_id: row.my_cfn_id,
                  ...(row.season_id !== null ? { season_id: row.season_id } : {}),
                  corner_time_sec: row.corner_time_sec,
                  cornered_time_sec: row.cornered_time_sec,
                  rank_match_play_count: row.rank_match_play_count,
                  casual_match_play_count: row.casual_match_play_count,
                  battle_hub_match_play_count: row.battle_hub_match_play_count,
                  custom_room_match_play_count: row.custom_room_match_play_count,
                  extra: JSON.parse(row.extra_stats_json) as unknown,
                  raw_source: row.raw_source,
                }),
              );
              chunkText += `${line}\n`;
            }
            controller.enqueue(encoder.encode(chunkText));

            const last = res.results[res.results.length - 1]!;
            cursorCapturedAt = last.captured_at;
            cursorSnapshotId = last.snapshot_id;

            if (res.results.length < safePageSize) {
              break;
            }
          }

          controller.close();
        } catch (error) {
          controller.error(error);
        }
      },
    });
  }

  if (rawType === "snapshots") {
    return new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          let cursorCapturedAt: number | null = null;
          let cursorSnapshotId = 0;

          while (true) {
            const res: { results: ExportSnapshotRow[] } =
              cursorCapturedAt === null
                ? await db
                    .prepare(
                      `SELECT snapshot_id, captured_at, phase_id, my_cfn_id, my_char_id, master_rating,
                              master_rating_ranking, league_point, league_rank, season_id, raw_source
                       FROM rating_snapshots
                       ORDER BY captured_at ASC, snapshot_id ASC
                       LIMIT ?`,
                    )
                    .bind(safePageSize)
                    .all<ExportSnapshotRow>()
                : await db
                    .prepare(
                      `SELECT snapshot_id, captured_at, phase_id, my_cfn_id, my_char_id, master_rating,
                              master_rating_ranking, league_point, league_rank, season_id, raw_source
                       FROM rating_snapshots
                       WHERE captured_at > ? OR (captured_at = ? AND snapshot_id > ?)
                       ORDER BY captured_at ASC, snapshot_id ASC
                       LIMIT ?`,
                    )
                    .bind(cursorCapturedAt, cursorCapturedAt, cursorSnapshotId, safePageSize)
                    .all<ExportSnapshotRow>();

            if (res.results.length === 0) {
              break;
            }

            let chunkText = "";
            for (const row of res.results) {
              const line = JSON.stringify(
                RatingSnapshotSchema.parse({
                  v: 1,
                  captured_at: row.captured_at,
                  phase_id: row.phase_id,
                  my_cfn_id: row.my_cfn_id,
                  my_char_id: row.my_char_id,
                  master_rating: row.master_rating,
                  master_rating_ranking: row.master_rating_ranking,
                  league_point: row.league_point,
                  league_rank: row.league_rank,
                  ...(row.season_id !== null ? { season_id: row.season_id } : {}),
                  raw_source: row.raw_source,
                }),
              );
              chunkText += `${line}\n`;
            }
            controller.enqueue(encoder.encode(chunkText));

            const last = res.results[res.results.length - 1]!;
            cursorCapturedAt = last.captured_at;
            cursorSnapshotId = last.snapshot_id;

            if (res.results.length < safePageSize) {
              break;
            }
          }

          controller.close();
        } catch (error) {
          controller.error(error);
        }
      },
    });
  }

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        let cursorPhaseId: number | null = null;
        let cursorPlayedAt = 0;
        let cursorReplayId = "";

        while (true) {
          const res: { results: ExportMatchRow[] } =
            cursorPhaseId === null
              ? await db
                  .prepare(
                    `SELECT replay_id, played_at, phase_id, my_cfn_id, my_char_id, my_control_type, my_side,
                            result, rounds_won, rounds_lost, round_finishes, rating_type,
                            my_mr_reported, my_lp_reported, my_rank_code,
                            opp_cfn_id, opp_name_snapshot, opp_char_id, opp_control_type,
                            opp_mr, opp_lp, opp_rank_code, raw_source, ingested_at
                     FROM matches
                     ORDER BY phase_id ASC, played_at ASC, replay_id ASC
                     LIMIT ?`,
                  )
                  .bind(safePageSize)
                  .all<ExportMatchRow>()
              : await db
                  .prepare(
                    `SELECT replay_id, played_at, phase_id, my_cfn_id, my_char_id, my_control_type, my_side,
                            result, rounds_won, rounds_lost, round_finishes, rating_type,
                            my_mr_reported, my_lp_reported, my_rank_code,
                            opp_cfn_id, opp_name_snapshot, opp_char_id, opp_control_type,
                            opp_mr, opp_lp, opp_rank_code, raw_source, ingested_at
                     FROM matches
                     WHERE phase_id > ?
                        OR (phase_id = ? AND played_at > ?)
                        OR (phase_id = ? AND played_at = ? AND replay_id > ?)
                     ORDER BY phase_id ASC, played_at ASC, replay_id ASC
                     LIMIT ?`,
                  )
                  .bind(
                    cursorPhaseId,
                    cursorPhaseId,
                    cursorPlayedAt,
                    cursorPhaseId,
                    cursorPlayedAt,
                    cursorReplayId,
                    safePageSize,
                  )
                  .all<ExportMatchRow>();

          if (res.results.length === 0) {
            break;
          }

          let chunkText = "";
          for (const row of res.results) {
            const line = JSON.stringify(
              ArchiveMatchSchema.parse({
                v: 1,
                replay_id: row.replay_id,
                played_at: row.played_at,
                phase_id: row.phase_id,
                my_cfn_id: row.my_cfn_id,
                my_char_id: row.my_char_id,
                my_control_type: row.my_control_type,
                my_side: row.my_side,
                result: row.result,
                rounds_won: row.rounds_won,
                rounds_lost: row.rounds_lost,
                round_finishes: row.round_finishes
                  ? (JSON.parse(row.round_finishes) as string[])
                  : null,
                rating_type: row.rating_type,
                my_mr_reported: row.my_mr_reported,
                my_lp_reported: row.my_lp_reported,
                my_rank_code: row.my_rank_code,
                opp_cfn_id: row.opp_cfn_id,
                opp_name: row.opp_name_snapshot,
                opp_char_id: row.opp_char_id,
                opp_control_type: row.opp_control_type,
                opp_mr: row.opp_mr,
                opp_lp: row.opp_lp,
                opp_rank_code: row.opp_rank_code,
                raw_source: row.raw_source,
                ingested_at: row.ingested_at,
              }),
            );
            chunkText += `${line}\n`;
          }
          controller.enqueue(encoder.encode(chunkText));

          const last = res.results[res.results.length - 1]!;
          cursorPhaseId = last.phase_id;
          cursorPlayedAt = last.played_at;
          cursorReplayId = last.replay_id;

          if (res.results.length < safePageSize) {
            break;
          }
        }

        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
}
