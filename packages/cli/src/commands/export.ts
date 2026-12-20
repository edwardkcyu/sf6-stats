import type { Database } from "bun:sqlite";
import { lstat, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_CFN_ID,
  DEFAULT_MAIN_CHAR,
  MATCH_RESULT,
  eloAdjustedEdge,
  expectedWinRate,
  normalizeCharacterSlug,
  type ControlType,
  type MatchResult,
  type SetOutcome,
} from "@sf6-stats/shared";
import {
  parquetWriteBuffer,
  type BasicType,
  type ColumnSource,
  type ParquetWriteOptions,
} from "hyparquet-writer";
import { DEFAULT_DB_PATH, openDatabase } from "../db";
import { loadPlayerConfig } from "../index";

/** Default directory for sanitized public static web export artifacts. */
export const DEFAULT_EXPORT_DIR = Bun.fileURLToPath(
  new URL("../../../../data/export", import.meta.url),
);

/** Filename for the exported columnar match dataset. */
export const MATCHES_PARQUET_FILENAME = "matches.parquet" as const;

/** Filename for the pre-aggregated public summary JSON. */
export const SUMMARY_JSON_FILENAME = "summary.json" as const;

/** Supported Parquet compression codecs for `sf6 export`. */
export type ExportCompressionCodec = "SNAPPY" | "ZSTD" | "UNCOMPRESSED";

/** Default compression codec used when `--codec` is omitted. */
export const DEFAULT_EXPORT_CODEC: ExportCompressionCodec = "SNAPPY";

/** Maximum number of recent matches included in `summary.json` for instant first-page paint. */
export const RECENT_MATCHES_LIMIT = 25 as const;

/** Strict allow-list of 36 public Parquet columns (excludes all private notes/overlay fields). */
export const EXPORT_PARQUET_COLUMNS = [
  { name: "replay_id", type: "STRING", nullable: false },
  { name: "played_at", type: "INT64", nullable: false },
  { name: "phase_id", type: "INT32", nullable: false },
  { name: "season", type: "INT32", nullable: false },
  { name: "phase_name", type: "STRING", nullable: false },
  { name: "patch_version", type: "STRING", nullable: false },
  { name: "session_id", type: "STRING", nullable: false },
  { name: "set_id", type: "STRING", nullable: false },
  { name: "game_in_set", type: "INT32", nullable: false },
  { name: "set_outcome", type: "STRING", nullable: false },
  { name: "my_cfn_id", type: "INT64", nullable: false },
  { name: "my_char_id", type: "STRING", nullable: false },
  { name: "my_control_type", type: "STRING", nullable: false },
  { name: "my_side", type: "INT32", nullable: true },
  { name: "result", type: "INT32", nullable: false },
  { name: "rounds_won", type: "INT32", nullable: false },
  { name: "rounds_lost", type: "INT32", nullable: false },
  { name: "round_finishes", type: "STRING", nullable: true },
  { name: "rating_type", type: "STRING", nullable: false },
  { name: "my_mr_before", type: "INT32", nullable: true },
  { name: "my_mr_after", type: "INT32", nullable: true },
  { name: "mr_delta", type: "INT32", nullable: true },
  { name: "my_lp_before", type: "INT32", nullable: true },
  { name: "my_lp_after", type: "INT32", nullable: true },
  { name: "lp_delta", type: "INT32", nullable: true },
  { name: "my_rank_code", type: "INT32", nullable: false },
  { name: "opp_cfn_id", type: "INT64", nullable: false },
  { name: "opp_name_snapshot", type: "STRING", nullable: false },
  { name: "opp_latest_name", type: "STRING", nullable: false },
  { name: "opp_char_id", type: "STRING", nullable: false },
  { name: "opp_control_type", type: "STRING", nullable: false },
  { name: "opp_mr", type: "INT32", nullable: true },
  { name: "opp_lp", type: "INT32", nullable: true },
  { name: "opp_rank_code", type: "INT32", nullable: true },
  { name: "raw_source", type: "STRING", nullable: false },
  { name: "ingested_at", type: "INT64", nullable: false },
] as const satisfies ReadonlyArray<{ name: string; type: BasicType; nullable: boolean }>;

/** Public joined match row queried from SQLite for Parquet and summary export. */
export interface PublicExportMatchRow {
  replay_id: string;
  played_at: number;
  phase_id: number;
  season: number;
  phase_name: string;
  patch_version: string;
  session_id: string;
  set_id: string;
  game_in_set: number;
  set_outcome: SetOutcome;
  my_cfn_id: number;
  my_char_id: string;
  my_control_type: ControlType;
  my_side: number | null;
  result: MatchResult;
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
  my_rank_code: number;
  opp_cfn_id: number;
  opp_name_snapshot: string;
  opp_latest_name: string;
  opp_char_id: string;
  opp_control_type: ControlType;
  opp_mr: number | null;
  opp_lp: number | null;
  opp_rank_code: number | null;
  raw_source: string;
  ingested_at: number;
}

interface PublicPhaseRow {
  phase_id: number;
  season: number;
  name: string;
  patch_version: string;
  starts_at: number;
  ends_at: number | null;
}

interface PublicSessionRow {
  session_id: string;
  phase_id: number;
  started_at: number;
  ended_at: number;
  matches_played: number;
  wins: number;
  losses: number;
  start_mr: number | null;
  end_mr: number | null;
  peak_mr: number | null;
  low_mr: number | null;
  mr_delta: number | null;
}

export interface PublicRatingSnapshotRow {
  captured_at: number;
  phase_id: number;
  my_cfn_id: number;
  my_char_id: string;
  master_rating: number;
  master_rating_ranking: number;
  league_point: number | null;
  league_rank: number;
}

/** Latest `/play` per-character rating snapshot metadata exported in `summary.json`. */
export interface ExportLatestProfileRating {
  charId: string;
  phaseId: number;
  masterRating: number;
  masterRatingRanking: number;
  leaguePoint: number | null;
  leagueRank: number;
  capturedAt: number;
  linkedToLatestMatch: boolean;
}

/** Per-phase public KPI summary. */
export interface ExportPhaseSummary {
  phaseId: number;
  season: number;
  name: string;
  patchVersion: string;
  startsAt: number;
  endsAt: number | null;
  matchesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  startingMr: number | null;
  currentMr: number | null;
  peakMr: number | null;
  lowMr: number | null;
  netMr: number | null;
}

/** Per-character public summary. */
export interface ExportCharacterSummary {
  charId: string;
  matches: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  latestMr: number | null;
  peakMr: number | null;
}

/** Per-matchup public summary inside the active phase scope. */
export interface ExportMatchupSummary {
  oppCharId: string;
  oppControlType: ControlType;
  games: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  completedSets: number;
  setsWon: number;
  setWinRatePct: number | null;
  netMr: number;
  eloEdgePct: number | null;
}

/** FT2 Best-of-3 adaptation summary inside the active phase scope. */
export interface ExportFt2Summary {
  completedWins: number;
  completedLosses: number;
  oneAndDoneWins: number;
  oneAndDoneLosses: number;
  setDraws: number;
  g1WinRatePct: number | null;
  g2AfterWinPct: number | null;
  g2AfterLossPct: number | null;
  g3ClutchWinRatePct: number | null;
}

/** 1P or 2P side execution summary inside the active phase scope. */
export interface ExportSideStats {
  games: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  roundsWon: number;
  roundsLost: number;
  roundWinRatePct: number | null;
  sa3CaFinishes: number;
}

/** Public recent session summary (excludes private `focus_goal` and `notes`). */
export interface ExportRecentSession {
  sessionId: string;
  phaseId: number;
  startedAt: number;
  endedAt: number;
  matchesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  startMr: number | null;
  endMr: number | null;
  peakMr: number | null;
  lowMr: number | null;
  mrDelta: number | null;
}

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

/** Pre-aggregated public summary payload written to `data/export/summary.json`. */
export interface ExportSummary {
  v: 1;
  generatedAt: string;
  player: {
    cfnId: number;
    mainChar: string;
  };
  totals: {
    matches: number;
    wins: number;
    losses: number;
    draws: number;
    winRatePct: number | null;
    sets: number;
    sessions: number;
    uniqueOpponents: number;
    firstMatchAt: number | null;
    lastMatchAt: number | null;
  };
  activePhase: ExportPhaseSummary | null;
  activePhaseScope: {
    charId: string;
    phaseId: number;
  } | null;
  latestProfileMr?: ExportLatestProfileRating | null;
  phases: ExportPhaseSummary[];
  characters: ExportCharacterSummary[];
  topMatchups: ExportMatchupSummary[];
  ft2: ExportFt2Summary;
  sideAudit: {
    side1: ExportSideStats;
    side2: ExportSideStats;
    unknownSideGames: number;
  };
  recentSessions: ExportRecentSession[];
  recentMatches: ExportRecentMatch[];
}

/** Options configuring `exportDatabase`. */
export interface ExportOptions {
  outDir?: string;
  cfnId?: number;
  mainChar?: string;
  codec?: ExportCompressionCodec;
  generatedAt?: string;
}

/** Result returned by `exportDatabase`. */
export interface ExportResult {
  outDir: string;
  parquetPath: string;
  summaryPath: string;
  codec: ExportCompressionCodec;
  matchCount: number;
  phaseCount: number;
  sessionCount: number;
  setCount: number;
  parquetBytes: number;
  summaryBytes: number;
  durationMs: number;
  summary: ExportSummary;
}

const PUBLIC_MATCH_SELECT_SQL = `
  SELECT
    m.replay_id,
    m.played_at,
    m.phase_id,
    ph.season,
    ph.name AS phase_name,
    ph.patch_version,
    m.session_id,
    m.set_id,
    m.game_in_set,
    st.set_outcome,
    m.my_cfn_id,
    m.my_char_id,
    m.my_control_type,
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
    m.my_rank_code,
    m.opp_cfn_id,
    m.opp_name_snapshot,
    p.latest_name AS opp_latest_name,
    m.opp_char_id,
    m.opp_control_type,
    m.opp_mr,
    m.opp_lp,
    m.opp_rank_code,
    m.raw_source,
    m.ingested_at
  FROM matches m
  JOIN phases ph ON ph.phase_id = m.phase_id
  JOIN sets st ON st.set_id = m.set_id
  JOIN players p ON p.cfn_id = m.opp_cfn_id
  ORDER BY m.played_at ASC, m.replay_id ASC
`;

function calcPct(numerator: number, denominator: number): number | null {
  if (denominator <= 0) {
    return null;
  }
  return Math.round((numerator / denominator) * 1000) / 10;
}

function parseRoundFinishes(raw: string | null): string[] {
  if (raw === null) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function getExportCompressors(codec: ExportCompressionCodec): ParquetWriteOptions["compressors"] {
  if (codec === "ZSTD") {
    return {
      ZSTD: (input: Uint8Array) => new Uint8Array(Bun.zstdCompressSync(input)),
    };
  }
  return undefined;
}

/**
 * Serializes sanitized public match rows into an Apache Parquet `ArrayBuffer` using
 * `hyparquet-writer` with an explicit 36-column schema (INT64 for CFN IDs & timestamps).
 */
export function buildMatchesParquetBuffer(
  rows: readonly PublicExportMatchRow[],
  codec: ExportCompressionCodec = DEFAULT_EXPORT_CODEC,
): ArrayBuffer {
  const replayId: string[] = [];
  const playedAt: bigint[] = [];
  const phaseId: number[] = [];
  const season: number[] = [];
  const phaseName: string[] = [];
  const patchVersion: string[] = [];
  const sessionId: string[] = [];
  const setId: string[] = [];
  const gameInSet: number[] = [];
  const setOutcome: string[] = [];
  const myCfnId: bigint[] = [];
  const myCharId: string[] = [];
  const myControlType: string[] = [];
  const mySide: Array<number | null> = [];
  const result: number[] = [];
  const roundsWon: number[] = [];
  const roundsLost: number[] = [];
  const roundFinishes: Array<string | null> = [];
  const ratingType: string[] = [];
  const myMrBefore: Array<number | null> = [];
  const myMrAfter: Array<number | null> = [];
  const mrDelta: Array<number | null> = [];
  const myLpBefore: Array<number | null> = [];
  const myLpAfter: Array<number | null> = [];
  const lpDelta: Array<number | null> = [];
  const myRankCode: number[] = [];
  const oppCfnId: bigint[] = [];
  const oppNameSnapshot: string[] = [];
  const oppLatestName: string[] = [];
  const oppCharId: string[] = [];
  const oppControlType: string[] = [];
  const oppMr: Array<number | null> = [];
  const oppLp: Array<number | null> = [];
  const oppRankCode: Array<number | null> = [];
  const rawSource: string[] = [];
  const ingestedAt: bigint[] = [];

  for (const r of rows) {
    replayId.push(r.replay_id);
    playedAt.push(BigInt(r.played_at));
    phaseId.push(r.phase_id);
    season.push(r.season);
    phaseName.push(r.phase_name);
    patchVersion.push(r.patch_version);
    sessionId.push(r.session_id);
    setId.push(r.set_id);
    gameInSet.push(r.game_in_set);
    setOutcome.push(r.set_outcome);
    myCfnId.push(BigInt(r.my_cfn_id));
    myCharId.push(r.my_char_id);
    myControlType.push(r.my_control_type);
    mySide.push(r.my_side);
    result.push(r.result);
    roundsWon.push(r.rounds_won);
    roundsLost.push(r.rounds_lost);
    roundFinishes.push(r.round_finishes);
    ratingType.push(r.rating_type);
    myMrBefore.push(r.my_mr_before);
    myMrAfter.push(r.my_mr_after);
    mrDelta.push(r.mr_delta);
    myLpBefore.push(r.my_lp_before);
    myLpAfter.push(r.my_lp_after);
    lpDelta.push(r.lp_delta);
    myRankCode.push(r.my_rank_code);
    oppCfnId.push(BigInt(r.opp_cfn_id));
    oppNameSnapshot.push(r.opp_name_snapshot);
    oppLatestName.push(r.opp_latest_name);
    oppCharId.push(r.opp_char_id);
    oppControlType.push(r.opp_control_type);
    oppMr.push(r.opp_mr);
    oppLp.push(r.opp_lp);
    oppRankCode.push(r.opp_rank_code);
    rawSource.push(r.raw_source);
    ingestedAt.push(BigInt(r.ingested_at));
  }

  const columnValues: Record<string, Array<string | number | bigint | null>> = {
    replay_id: replayId,
    played_at: playedAt,
    phase_id: phaseId,
    season,
    phase_name: phaseName,
    patch_version: patchVersion,
    session_id: sessionId,
    set_id: setId,
    game_in_set: gameInSet,
    set_outcome: setOutcome,
    my_cfn_id: myCfnId,
    my_char_id: myCharId,
    my_control_type: myControlType,
    my_side: mySide,
    result,
    rounds_won: roundsWon,
    rounds_lost: roundsLost,
    round_finishes: roundFinishes,
    rating_type: ratingType,
    my_mr_before: myMrBefore,
    my_mr_after: myMrAfter,
    mr_delta: mrDelta,
    my_lp_before: myLpBefore,
    my_lp_after: myLpAfter,
    lp_delta: lpDelta,
    my_rank_code: myRankCode,
    opp_cfn_id: oppCfnId,
    opp_name_snapshot: oppNameSnapshot,
    opp_latest_name: oppLatestName,
    opp_char_id: oppCharId,
    opp_control_type: oppControlType,
    opp_mr: oppMr,
    opp_lp: oppLp,
    opp_rank_code: oppRankCode,
    raw_source: rawSource,
    ingested_at: ingestedAt,
  };

  const columnData: ColumnSource[] = EXPORT_PARQUET_COLUMNS.map((col) => ({
    name: col.name,
    type: col.type,
    nullable: col.nullable,
    data: columnValues[col.name]!,
  }));

  return parquetWriteBuffer({
    columnData,
    codec,
    compressors: getExportCompressors(codec),
    createdBy: "sf6-stats",
  });
}

function createSideAcc() {
  return {
    games: 0,
    wins: 0,
    losses: 0,
    draws: 0,
    roundsWon: 0,
    roundsLost: 0,
    sa3CaFinishes: 0,
  };
}

function finalizeSideStats(acc: ReturnType<typeof createSideAcc>): ExportSideStats {
  return {
    games: acc.games,
    wins: acc.wins,
    losses: acc.losses,
    draws: acc.draws,
    winRatePct: calcPct(acc.wins, acc.games),
    roundsWon: acc.roundsWon,
    roundsLost: acc.roundsLost,
    roundWinRatePct: calcPct(acc.roundsWon, acc.roundsWon + acc.roundsLost),
    sa3CaFinishes: acc.sa3CaFinishes,
  };
}

function pickDominantCharInPhase(phaseMatches: readonly PublicExportMatchRow[]): string | null {
  const counts = new Map<string, number>();
  for (const m of phaseMatches) {
    counts.set(m.my_char_id, (counts.get(m.my_char_id) ?? 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return sorted[0]?.[0] ?? null;
}

function buildPhaseSummary(
  phase: PublicPhaseRow,
  phaseMatches: readonly PublicExportMatchRow[],
  preferredCharId: string,
): ExportPhaseSummary {
  let wins = 0;
  let losses = 0;
  let draws = 0;
  let startingMr: number | null = null;
  let currentMr: number | null = null;
  let peakMr: number | null = null;
  let lowMr: number | null = null;
  let netMrSum = 0;
  let hasMrDelta = false;

  const hasPreferred = phaseMatches.some((m) => m.my_char_id === preferredCharId);
  const mrCharId = hasPreferred
    ? preferredCharId
    : (pickDominantCharInPhase(phaseMatches) ?? preferredCharId);

  for (const m of phaseMatches) {
    if (m.result === MATCH_RESULT.WIN) {
      wins += 1;
    } else if (m.result === MATCH_RESULT.LOSS) {
      losses += 1;
    } else {
      draws += 1;
    }

    if (m.rating_type === "MR" && m.my_char_id === mrCharId) {
      const startCandidate = m.my_mr_before ?? m.my_mr_after;
      if (startingMr === null && startCandidate !== null) {
        startingMr = startCandidate;
      }
      const endCandidate = m.my_mr_after ?? m.my_mr_before;
      if (endCandidate !== null) {
        currentMr = endCandidate;
      }
      for (const mrVal of [m.my_mr_before, m.my_mr_after]) {
        if (mrVal !== null) {
          peakMr = peakMr === null ? mrVal : Math.max(peakMr, mrVal);
          lowMr = lowMr === null ? mrVal : Math.min(lowMr, mrVal);
        }
      }
      if (m.mr_delta !== null) {
        netMrSum += m.mr_delta;
        hasMrDelta = true;
      }
    }
  }

  return {
    phaseId: phase.phase_id,
    season: phase.season,
    name: phase.name,
    patchVersion: phase.patch_version,
    startsAt: phase.starts_at,
    endsAt: phase.ends_at,
    matchesPlayed: phaseMatches.length,
    wins,
    losses,
    draws,
    winRatePct: calcPct(wins, phaseMatches.length),
    startingMr,
    currentMr,
    peakMr,
    lowMr,
    netMr: hasMrDelta ? netMrSum : null,
  };
}

/**
 * Builds the sanitized pre-aggregated `summary.json` object from public match, phase,
 * and session snapshots. Private notes, tags, rival flags, and focus goals are never included.
 */
export function buildExportSummary(params: {
  matches: readonly PublicExportMatchRow[];
  phases: readonly PublicPhaseRow[];
  recentSessions: readonly PublicSessionRow[];
  ratingSnapshots?: readonly PublicRatingSnapshotRow[];
  cfnId: number;
  mainChar: string;
  generatedAt?: string;
}): ExportSummary {
  const { matches, phases, recentSessions, cfnId } = params;
  const mainChar = normalizeCharacterSlug(params.mainChar) ?? params.mainChar.trim().toLowerCase();
  const generatedAt = params.generatedAt ?? new Date().toISOString();

  let wins = 0;
  let losses = 0;
  let draws = 0;
  const uniqueSets = new Set<string>();
  const uniqueSessions = new Set<string>();
  const uniqueOpponents = new Set<number>();

  const matchesByPhase = new Map<number, PublicExportMatchRow[]>();
  const charAccMap = new Map<
    string,
    {
      charId: string;
      matches: number;
      wins: number;
      losses: number;
      draws: number;
      latestMr: number | null;
      peakMr: number | null;
    }
  >();

  let latestMainCharPhaseId: number | null = null;
  let latestAnyPhaseId: number | null = null;

  for (const m of matches) {
    if (m.result === MATCH_RESULT.WIN) {
      wins += 1;
    } else if (m.result === MATCH_RESULT.LOSS) {
      losses += 1;
    } else {
      draws += 1;
    }
    uniqueSets.add(m.set_id);
    uniqueSessions.add(m.session_id);
    uniqueOpponents.add(m.opp_cfn_id);

    if (latestAnyPhaseId === null || m.phase_id > latestAnyPhaseId) {
      latestAnyPhaseId = m.phase_id;
    }
    if (
      m.my_char_id === mainChar &&
      (latestMainCharPhaseId === null || m.phase_id > latestMainCharPhaseId)
    ) {
      latestMainCharPhaseId = m.phase_id;
    }

    const phaseBucket = matchesByPhase.get(m.phase_id);
    if (phaseBucket !== undefined) {
      phaseBucket.push(m);
    } else {
      matchesByPhase.set(m.phase_id, [m]);
    }

    let charAcc = charAccMap.get(m.my_char_id);
    if (charAcc === undefined) {
      charAcc = {
        charId: m.my_char_id,
        matches: 0,
        wins: 0,
        losses: 0,
        draws: 0,
        latestMr: null,
        peakMr: null,
      };
      charAccMap.set(m.my_char_id, charAcc);
    }
    charAcc.matches += 1;
    if (m.result === MATCH_RESULT.WIN) {
      charAcc.wins += 1;
    } else if (m.result === MATCH_RESULT.LOSS) {
      charAcc.losses += 1;
    } else {
      charAcc.draws += 1;
    }
    if (m.rating_type === "MR") {
      const mrCandidate = m.my_mr_after ?? m.my_mr_before;
      if (mrCandidate !== null) {
        charAcc.latestMr = mrCandidate;
      }
      for (const mrVal of [m.my_mr_before, m.my_mr_after]) {
        if (mrVal !== null) {
          charAcc.peakMr = charAcc.peakMr === null ? mrVal : Math.max(charAcc.peakMr, mrVal);
        }
      }
    }
  }

  const phaseMap = new Map<number, PublicPhaseRow>();
  for (const ph of phases) {
    phaseMap.set(ph.phase_id, ph);
  }

  const phaseSummaries: ExportPhaseSummary[] = [];
  for (const [phaseId, phaseMatches] of matchesByPhase) {
    const phaseMeta = phaseMap.get(phaseId) ?? {
      phase_id: phaseId,
      season: phaseMatches[0]!.season,
      name: phaseMatches[0]!.phase_name,
      patch_version: phaseMatches[0]!.patch_version,
      starts_at: phaseMatches[0]!.played_at,
      ends_at: null,
    };
    phaseSummaries.push(buildPhaseSummary(phaseMeta, phaseMatches, mainChar));
  }
  phaseSummaries.sort((a, b) => b.phaseId - a.phaseId);

  const characters: ExportCharacterSummary[] = Array.from(charAccMap.values())
    .map((c) => ({
      charId: c.charId,
      matches: c.matches,
      wins: c.wins,
      losses: c.losses,
      draws: c.draws,
      winRatePct: calcPct(c.wins, c.matches),
      latestMr: c.latestMr,
      peakMr: c.peakMr,
    }))
    .sort((a, b) => b.matches - a.matches || a.charId.localeCompare(b.charId));

  const scopePhaseId = latestMainCharPhaseId ?? latestAnyPhaseId;
  const fallbackCharId =
    latestAnyPhaseId !== null
      ? (pickDominantCharInPhase(matchesByPhase.get(latestAnyPhaseId) ?? []) ?? mainChar)
      : mainChar;
  const scopeCharId = latestMainCharPhaseId !== null ? mainChar : fallbackCharId;
  const activePhaseScope =
    scopePhaseId !== null ? { charId: scopeCharId, phaseId: scopePhaseId } : null;
  const activePhase =
    scopePhaseId !== null ? (phaseSummaries.find((p) => p.phaseId === scopePhaseId) ?? null) : null;

  const scopedMatches =
    activePhaseScope !== null
      ? matches.filter(
          (m) =>
            m.phase_id === activePhaseScope.phaseId && m.my_char_id === activePhaseScope.charId,
        )
      : [];

  interface MatchupAcc {
    oppCharId: string;
    oppControlType: ControlType;
    games: number;
    wins: number;
    losses: number;
    draws: number;
    netMr: number;
    eloScoreSum: number;
    eloExpectedSum: number;
    eloSamples: number;
    setIds: Map<string, SetOutcome>;
  }
  const matchupMap = new Map<string, MatchupAcc>();
  const setGamesMap = new Map<
    string,
    { outcome: SetOutcome; g1?: MatchResult; g2?: MatchResult; g3?: MatchResult }
  >();
  const side1Acc = createSideAcc();
  const side2Acc = createSideAcc();
  let unknownSideGames = 0;

  for (const m of scopedMatches) {
    const key = `${m.opp_char_id}:${m.opp_control_type}`;
    let mu = matchupMap.get(key);
    if (mu === undefined) {
      mu = {
        oppCharId: m.opp_char_id,
        oppControlType: m.opp_control_type,
        games: 0,
        wins: 0,
        losses: 0,
        draws: 0,
        netMr: 0,
        eloScoreSum: 0,
        eloExpectedSum: 0,
        eloSamples: 0,
        setIds: new Map(),
      };
      matchupMap.set(key, mu);
    }
    mu.games += 1;
    if (m.result === MATCH_RESULT.WIN) {
      mu.wins += 1;
    } else if (m.result === MATCH_RESULT.LOSS) {
      mu.losses += 1;
    } else {
      mu.draws += 1;
    }
    mu.netMr += m.mr_delta ?? 0;
    mu.setIds.set(m.set_id, m.set_outcome);

    const myMrForElo = m.my_mr_before ?? m.my_mr_after;
    if (m.rating_type === "MR" && myMrForElo !== null && m.opp_mr !== null && m.opp_mr > 0) {
      const score = m.result === MATCH_RESULT.WIN ? 1 : m.result === MATCH_RESULT.LOSS ? 0 : 0.5;
      mu.eloScoreSum += score;
      mu.eloExpectedSum += expectedWinRate(myMrForElo, m.opp_mr);
      mu.eloSamples += 1;
    }

    let setEntry = setGamesMap.get(m.set_id);
    if (setEntry === undefined) {
      setEntry = { outcome: m.set_outcome };
      setGamesMap.set(m.set_id, setEntry);
    }
    if (m.game_in_set === 1) {
      setEntry.g1 = m.result;
    } else if (m.game_in_set === 2) {
      setEntry.g2 = m.result;
    } else if (m.game_in_set === 3) {
      setEntry.g3 = m.result;
    }

    if (m.my_side === 1 || m.my_side === 2) {
      const sideAcc = m.my_side === 1 ? side1Acc : side2Acc;
      sideAcc.games += 1;
      if (m.result === MATCH_RESULT.WIN) {
        sideAcc.wins += 1;
      } else if (m.result === MATCH_RESULT.LOSS) {
        sideAcc.losses += 1;
      } else {
        sideAcc.draws += 1;
      }
      sideAcc.roundsWon += m.rounds_won;
      sideAcc.roundsLost += m.rounds_lost;
      for (const token of parseRoundFinishes(m.round_finishes)) {
        if (token === "W:SA3" || token === "W:CA") {
          sideAcc.sa3CaFinishes += 1;
        }
      }
    } else {
      unknownSideGames += 1;
    }
  }

  const topMatchups: ExportMatchupSummary[] = Array.from(matchupMap.values())
    .map((mu) => {
      let completedSets = 0;
      let setsWon = 0;
      for (const outcome of mu.setIds.values()) {
        if (outcome === "WIN" || outcome === "LOSS") {
          completedSets += 1;
          if (outcome === "WIN") {
            setsWon += 1;
          }
        }
      }
      let eloEdgePct: number | null = null;
      if (mu.eloSamples > 0) {
        const actualRate = mu.eloScoreSum / mu.eloSamples;
        const expectedRate = mu.eloExpectedSum / mu.eloSamples;
        eloEdgePct = Math.round(eloAdjustedEdge(actualRate, expectedRate) * 1000) / 10;
      }
      return {
        oppCharId: mu.oppCharId,
        oppControlType: mu.oppControlType,
        games: mu.games,
        wins: mu.wins,
        losses: mu.losses,
        draws: mu.draws,
        winRatePct: calcPct(mu.wins, mu.games),
        completedSets,
        setsWon,
        setWinRatePct: calcPct(setsWon, completedSets),
        netMr: mu.netMr,
        eloEdgePct,
      };
    })
    .sort(
      (a, b) =>
        b.games - a.games ||
        a.oppCharId.localeCompare(b.oppCharId) ||
        a.oppControlType.localeCompare(b.oppControlType),
    );

  let completedWins = 0;
  let completedLosses = 0;
  let oneAndDoneWins = 0;
  let oneAndDoneLosses = 0;
  let setDraws = 0;
  let g1Games = 0;
  let g1Wins = 0;
  let g2AfterWinGames = 0;
  let g2AfterWinWins = 0;
  let g2AfterLossGames = 0;
  let g2AfterLossWins = 0;
  let g3Games = 0;
  let g3Wins = 0;

  for (const s of setGamesMap.values()) {
    if (s.outcome === "WIN") {
      completedWins += 1;
    } else if (s.outcome === "LOSS") {
      completedLosses += 1;
    } else if (s.outcome === "ONE_AND_DONE_WIN") {
      oneAndDoneWins += 1;
    } else if (s.outcome === "ONE_AND_DONE_LOSS") {
      oneAndDoneLosses += 1;
    } else {
      setDraws += 1;
    }

    if (s.g1 !== undefined) {
      g1Games += 1;
      if (s.g1 === MATCH_RESULT.WIN) {
        g1Wins += 1;
      }
    }
    if (s.g1 === MATCH_RESULT.WIN && s.g2 !== undefined) {
      g2AfterWinGames += 1;
      if (s.g2 === MATCH_RESULT.WIN) {
        g2AfterWinWins += 1;
      }
    }
    if (s.g1 === MATCH_RESULT.LOSS && s.g2 !== undefined) {
      g2AfterLossGames += 1;
      if (s.g2 === MATCH_RESULT.WIN) {
        g2AfterLossWins += 1;
      }
    }
    if (s.g3 !== undefined) {
      g3Games += 1;
      if (s.g3 === MATCH_RESULT.WIN) {
        g3Wins += 1;
      }
    }
  }

  const recentSessionSummaries: ExportRecentSession[] = recentSessions.map((s) => ({
    sessionId: s.session_id,
    phaseId: s.phase_id,
    startedAt: s.started_at,
    endedAt: s.ended_at,
    matchesPlayed: s.matches_played,
    wins: s.wins,
    losses: s.losses,
    draws: Math.max(0, s.matches_played - s.wins - s.losses),
    startMr: s.start_mr,
    endMr: s.end_mr,
    peakMr: s.peak_mr,
    lowMr: s.low_mr,
    mrDelta: s.mr_delta,
  }));

  const latestScopedMatches = [...scopedMatches]
    .sort(
      (a, b) =>
        b.played_at - a.played_at ||
        (b.replay_id > a.replay_id ? 1 : b.replay_id < a.replay_id ? -1 : 0),
    )
    .slice(0, RECENT_MATCHES_LIMIT);

  let recentMatches: ExportRecentMatch[] = [];
  if (latestScopedMatches.length > 0 && activePhaseScope !== null) {
    const recentOppCfnIds = new Set(latestScopedMatches.map((m) => m.opp_cfn_id));
    const recentSessionIds = new Set(latestScopedMatches.map((m) => m.session_id));

    interface OppLifetimeAcc {
      games: number;
      wins: number;
      losses: number;
      draws: number;
      netMr: number;
      aliases: Set<string>;
    }
    interface SessionRollupAcc {
      startedAt: number;
      endedAt: number;
      games: number;
      wins: number;
      losses: number;
      draws: number;
      netMr: number;
    }

    const oppLifetimeMap = new Map<number, OppLifetimeAcc>();
    const sessionRollupMap = new Map<string, SessionRollupAcc>();

    for (const m of matches) {
      if (m.my_char_id === activePhaseScope.charId && recentOppCfnIds.has(m.opp_cfn_id)) {
        let oppAcc = oppLifetimeMap.get(m.opp_cfn_id);
        if (oppAcc === undefined) {
          oppAcc = {
            games: 0,
            wins: 0,
            losses: 0,
            draws: 0,
            netMr: 0,
            aliases: new Set<string>(),
          };
          oppLifetimeMap.set(m.opp_cfn_id, oppAcc);
        }
        oppAcc.games += 1;
        if (m.result === MATCH_RESULT.WIN) {
          oppAcc.wins += 1;
        } else if (m.result === MATCH_RESULT.LOSS) {
          oppAcc.losses += 1;
        } else {
          oppAcc.draws += 1;
        }
        oppAcc.netMr += m.mr_delta ?? 0;
        oppAcc.aliases.add(m.opp_name_snapshot);
      }

      if (recentSessionIds.has(m.session_id)) {
        let sessAcc = sessionRollupMap.get(m.session_id);
        if (sessAcc === undefined) {
          sessAcc = {
            startedAt: m.played_at,
            endedAt: m.played_at,
            games: 0,
            wins: 0,
            losses: 0,
            draws: 0,
            netMr: 0,
          };
          sessionRollupMap.set(m.session_id, sessAcc);
        } else {
          sessAcc.startedAt = Math.min(sessAcc.startedAt, m.played_at);
          sessAcc.endedAt = Math.max(sessAcc.endedAt, m.played_at);
        }
        sessAcc.games += 1;
        if (m.result === MATCH_RESULT.WIN) {
          sessAcc.wins += 1;
        } else if (m.result === MATCH_RESULT.LOSS) {
          sessAcc.losses += 1;
        } else {
          sessAcc.draws += 1;
        }
        sessAcc.netMr += m.mr_delta ?? 0;
      }
    }

    recentMatches = latestScopedMatches.map((m) => {
      const oppLife = oppLifetimeMap.get(m.opp_cfn_id);
      const sess = sessionRollupMap.get(m.session_id);
      return {
        replayId: m.replay_id,
        playedAt: m.played_at,
        phaseId: m.phase_id,
        phaseName: m.phase_name,
        patchVersion: m.patch_version,
        sessionId: m.session_id,
        setId: m.set_id,
        gameInSet: m.game_in_set,
        setOutcome: m.set_outcome,
        myCharId: m.my_char_id,
        mySide: m.my_side,
        result: m.result,
        roundsWon: m.rounds_won,
        roundsLost: m.rounds_lost,
        roundFinishes: m.round_finishes,
        ratingType: m.rating_type,
        myMrBefore: m.my_mr_before,
        myMrAfter: m.my_mr_after,
        mrDelta: m.mr_delta,
        myLpBefore: m.my_lp_before,
        myLpAfter: m.my_lp_after,
        lpDelta: m.lp_delta,
        oppCfnId: m.opp_cfn_id,
        oppNameSnapshot: m.opp_name_snapshot,
        oppLatestName: m.opp_latest_name,
        oppCharId: m.opp_char_id,
        oppControlType: m.opp_control_type,
        oppMr: m.opp_mr,
        oppLp: m.opp_lp,
        oppLifeGames: oppLife?.games ?? 1,
        oppLifeWins: oppLife?.wins ?? (m.result === MATCH_RESULT.WIN ? 1 : 0),
        oppLifeLosses: oppLife?.losses ?? (m.result === MATCH_RESULT.LOSS ? 1 : 0),
        oppLifeDraws: oppLife?.draws ?? (m.result === MATCH_RESULT.DRAW ? 1 : 0),
        oppLifeNetMr: oppLife?.netMr ?? m.mr_delta ?? 0,
        oppAliasCount: oppLife?.aliases.size ?? 1,
        sessionStartedAt: sess?.startedAt ?? m.played_at,
        sessionEndedAt: sess?.endedAt ?? m.played_at,
        sessionGames: sess?.games ?? 1,
        sessionWins: sess?.wins ?? (m.result === MATCH_RESULT.WIN ? 1 : 0),
        sessionLosses: sess?.losses ?? (m.result === MATCH_RESULT.LOSS ? 1 : 0),
        sessionDraws: sess?.draws ?? (m.result === MATCH_RESULT.DRAW ? 1 : 0),
        sessionNetMr: sess?.netMr ?? m.mr_delta ?? 0,
      };
    });
  }

  let latestProfileMr: ExportLatestProfileRating | undefined;
  const snapshotsForChar = (params.ratingSnapshots ?? []).filter(
    (s) => s.my_cfn_id === cfnId && s.my_char_id === scopeCharId && s.master_rating > 0,
  );
  if (snapshotsForChar.length > 0) {
    const preferredSnapshot =
      (scopePhaseId !== null
        ? snapshotsForChar.find((s) => s.phase_id === scopePhaseId)
        : undefined) ?? snapshotsForChar[0]!;

    const mrMatchesForCharPhase = matches.filter(
      (m) =>
        m.my_cfn_id === cfnId &&
        m.my_char_id === preferredSnapshot.my_char_id &&
        m.phase_id === preferredSnapshot.phase_id &&
        m.rating_type === "MR",
    );
    const newestMrMatch = mrMatchesForCharPhase[mrMatchesForCharPhase.length - 1];
    const linkedToLatestMatch = Boolean(
      newestMrMatch &&
      newestMrMatch.my_mr_after === preferredSnapshot.master_rating &&
      newestMrMatch.phase_id === preferredSnapshot.phase_id &&
      preferredSnapshot.captured_at >= newestMrMatch.played_at,
    );

    latestProfileMr = {
      charId: preferredSnapshot.my_char_id,
      phaseId: preferredSnapshot.phase_id,
      masterRating: preferredSnapshot.master_rating,
      masterRatingRanking: preferredSnapshot.master_rating_ranking,
      leaguePoint: preferredSnapshot.league_point,
      leagueRank: preferredSnapshot.league_rank,
      capturedAt: preferredSnapshot.captured_at,
      linkedToLatestMatch,
    };
  }

  return {
    v: 1,
    generatedAt,
    player: {
      cfnId,
      mainChar,
    },
    totals: {
      matches: matches.length,
      wins,
      losses,
      draws,
      winRatePct: calcPct(wins, matches.length),
      sets: uniqueSets.size,
      sessions: uniqueSessions.size,
      uniqueOpponents: uniqueOpponents.size,
      firstMatchAt: matches[0]?.played_at ?? null,
      lastMatchAt: matches[matches.length - 1]?.played_at ?? null,
    },
    activePhase,
    activePhaseScope,
    ...(latestProfileMr !== undefined ? { latestProfileMr } : {}),
    phases: phaseSummaries,
    characters,
    topMatchups,
    ft2: {
      completedWins,
      completedLosses,
      oneAndDoneWins,
      oneAndDoneLosses,
      setDraws,
      g1WinRatePct: calcPct(g1Wins, g1Games),
      g2AfterWinPct: calcPct(g2AfterWinWins, g2AfterWinGames),
      g2AfterLossPct: calcPct(g2AfterLossWins, g2AfterLossGames),
      g3ClutchWinRatePct: calcPct(g3Wins, g3Games),
    },
    sideAudit: {
      side1: finalizeSideStats(side1Acc),
      side2: finalizeSideStats(side2Acc),
      unknownSideGames,
    },
    recentSessions: recentSessionSummaries,
    recentMatches,
  };
}

async function assertExportDirectoryValid(outDir: string): Promise<void> {
  if (outDir.trim().length === 0) {
    throw new Error("Export output directory cannot be empty");
  }
  try {
    const info = await lstat(outDir);
    if (!info.isDirectory()) {
      throw new Error(`Export output path exists and is not a directory: ${outDir}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/**
 * Stages both `matches.parquet` and `summary.json` into sibling temp files first, then
 * swaps both into place with rollback of the first file if the second rename fails.
 */
async function publishExportArtifacts(params: {
  parquetPath: string;
  parquetBytes: Uint8Array;
  summaryPath: string;
  summaryJson: string;
}): Promise<void> {
  const { parquetPath, parquetBytes, summaryPath, summaryJson } = params;
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const parquetTmp = `${parquetPath}.${suffix}.tmp`;
  const summaryTmp = `${summaryPath}.${suffix}.tmp`;
  const parquetBak = `${parquetPath}.${suffix}.bak`;
  let movedParquetToBak = false;
  let swappedParquet = false;

  try {
    await Promise.all([Bun.write(parquetTmp, parquetBytes), Bun.write(summaryTmp, summaryJson)]);

    if (await pathExists(parquetPath)) {
      await rename(parquetPath, parquetBak);
      movedParquetToBak = true;
    }

    await rename(parquetTmp, parquetPath);
    swappedParquet = true;

    await rename(summaryTmp, summaryPath);

    if (movedParquetToBak) {
      await rm(parquetBak, { force: true }).catch(() => undefined);
    }
  } catch (error) {
    if (swappedParquet) {
      if (movedParquetToBak) {
        await rename(parquetBak, parquetPath).catch(() => undefined);
      } else {
        await rm(parquetPath, { force: true }).catch(() => undefined);
      }
    } else if (movedParquetToBak) {
      await rename(parquetBak, parquetPath).catch(() => undefined);
    }
    await Promise.all([
      rm(parquetTmp, { force: true }).catch(() => undefined),
      rm(summaryTmp, { force: true }).catch(() => undefined),
    ]);
    throw error;
  }
}

/**
 * Exports sanitized `matches.parquet` and `summary.json` from `db` into `outDir`
 * via atomic temp-file writes, stripping all private notes, tags, rival flags, and focus goals.
 */
export async function exportDatabase(
  db: Database,
  options: ExportOptions = {},
): Promise<ExportResult> {
  const startedAtMs = performance.now();
  const outDir = options.outDir ?? DEFAULT_EXPORT_DIR;
  const cfnId = options.cfnId ?? DEFAULT_CFN_ID;
  const mainChar = options.mainChar ?? DEFAULT_MAIN_CHAR;
  const codec = options.codec ?? DEFAULT_EXPORT_CODEC;

  await assertExportDirectoryValid(outDir);

  const readSnapshot = db.transaction(() => {
    const matches = db.query<PublicExportMatchRow, []>(PUBLIC_MATCH_SELECT_SQL).all();
    const phases = db
      .query<PublicPhaseRow, []>(
        "SELECT phase_id, season, name, patch_version, starts_at, ends_at FROM phases ORDER BY phase_id ASC",
      )
      .all();
    const recentSessions = db
      .query<PublicSessionRow, []>(
        `SELECT session_id, phase_id, started_at, ended_at, matches_played, wins, losses,
                start_mr, end_mr, peak_mr, low_mr, mr_delta
         FROM sessions
         ORDER BY ended_at DESC, started_at DESC
         LIMIT 10`,
      )
      .all();
    const hasRatingSnapshotsTable =
      db
        .query<{ found: number }, []>(
          "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'rating_snapshots' LIMIT 1",
        )
        .get() !== null;
    const ratingSnapshots = hasRatingSnapshotsTable
      ? db
          .query<PublicRatingSnapshotRow, [number]>(
            `SELECT captured_at, phase_id, my_cfn_id, my_char_id, master_rating,
                    master_rating_ranking, league_point, league_rank
             FROM rating_snapshots
             WHERE my_cfn_id = ?1 AND master_rating > 0
             ORDER BY captured_at DESC, snapshot_id DESC`,
          )
          .all(cfnId)
      : [];
    return { matches, phases, recentSessions, ratingSnapshots };
  });

  const snapshot = readSnapshot();
  const parquetBuffer = buildMatchesParquetBuffer(snapshot.matches, codec);
  const summary = buildExportSummary({
    matches: snapshot.matches,
    phases: snapshot.phases,
    recentSessions: snapshot.recentSessions,
    ratingSnapshots: snapshot.ratingSnapshots,
    cfnId,
    mainChar,
    generatedAt: options.generatedAt,
  });
  const summaryJson = `${JSON.stringify(summary, null, 2)}\n`;

  await mkdir(outDir, { recursive: true });
  const parquetPath = join(outDir, MATCHES_PARQUET_FILENAME);
  const summaryPath = join(outDir, SUMMARY_JSON_FILENAME);
  const parquetBytes = new Uint8Array(parquetBuffer);
  const summaryBytes = Buffer.byteLength(summaryJson, "utf8");

  await publishExportArtifacts({
    parquetPath,
    parquetBytes,
    summaryPath,
    summaryJson,
  });

  return {
    outDir,
    parquetPath,
    summaryPath,
    codec,
    matchCount: snapshot.matches.length,
    phaseCount: summary.phases.length,
    sessionCount: summary.totals.sessions,
    setCount: summary.totals.sets,
    parquetBytes: parquetBytes.byteLength,
    summaryBytes,
    durationMs: performance.now() - startedAtMs,
    summary,
  };
}

function parseFlagValue(value: string | undefined, flag: string): string {
  if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
    throw new Error(`Missing or invalid value for ${flag}`);
  }
  return value;
}

function parseCodecFlag(raw: string): ExportCompressionCodec {
  const upper = raw.trim().toUpperCase();
  if (upper === "SNAPPY" || upper === "ZSTD" || upper === "UNCOMPRESSED") {
    return upper;
  }
  throw new Error(`Invalid --codec value '${raw}'. Expected snappy, zstd, or uncompressed.`);
}

function formatExportHelp(): string {
  return [
    "Usage: bun run sf6 export [options]",
    "",
    "Options:",
    "  --db <path>      SQLite database path (default: data/sf6_stats.db)",
    "  --out <dir>      Output directory (default: data/export)",
    "  --char <slug>    Primary character for active-phase summary scope (default: config/player.json)",
    "  --codec <name>   Parquet compression codec: snappy | zstd | uncompressed (default: snappy)",
    "  --json           Output structured JSON result",
    "  --help, -h       Show help for export",
  ].join("\n");
}

/** CLI handler for `bun run sf6 export`. */
export async function runExportCommand(args: readonly string[]): Promise<number> {
  let dbPath = DEFAULT_DB_PATH;
  let outDir = DEFAULT_EXPORT_DIR;
  let charOverride: string | undefined;
  let codec: ExportCompressionCodec = DEFAULT_EXPORT_CODEC;
  let jsonOutput = false;

  try {
    for (let i = 0; i < args.length; i += 1) {
      const flag = args[i];
      const value = args[i + 1];
      switch (flag) {
        case "--help":
        case "-h":
          console.log(formatExportHelp());
          return 0;
        case "--db":
          dbPath = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--out":
          outDir = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--char":
          charOverride = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--codec":
          codec = parseCodecFlag(parseFlagValue(value, flag));
          i += 1;
          break;
        case "--json":
          jsonOutput = true;
          break;
        default:
          throw new Error(`Unknown flag for export: ${flag}`);
      }
    }

    if (dbPath !== ":memory:" && !(await Bun.file(dbPath).exists())) {
      console.error(
        `Database not found at ${dbPath}. Run 'bun run sf6 ingest' or 'bun run sf6 rebuild' first.`,
      );
      return 1;
    }

    let cfnId: number = DEFAULT_CFN_ID;
    let mainChar: string = DEFAULT_MAIN_CHAR;
    try {
      const playerConfig = await loadPlayerConfig();
      cfnId = playerConfig.cfnId;
      mainChar = playerConfig.mainChar;
    } catch {
      // Fallback to shared defaults if config/player.json is absent in custom test contexts.
    }
    if (charOverride !== undefined) {
      mainChar = normalizeCharacterSlug(charOverride) ?? charOverride.trim().toLowerCase();
    }

    const db = openDatabase({ path: dbPath, applySchema: false });
    try {
      const result = await exportDatabase(db, {
        outDir,
        cfnId,
        mainChar,
        codec,
      });

      if (jsonOutput) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        const parquetKb = (result.parquetBytes / 1024).toFixed(1);
        const summaryKb = (result.summaryBytes / 1024).toFixed(1);
        console.log(
          [
            `Exported ${result.matchCount} matches (${result.phaseCount} phases, ${result.sessionCount} sessions) in ${result.durationMs.toFixed(1)} ms`,
            `  Parquet (${result.codec}): ${result.parquetPath} (${parquetKb} KB)`,
            `  Summary JSON:     ${result.summaryPath} (${summaryKb} KB)`,
          ].join("\n"),
        );
      }
      return 0;
    } finally {
      db.close();
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
