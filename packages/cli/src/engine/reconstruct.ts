import type { Database } from "bun:sqlite";
import {
  DEFAULT_CFN_ID,
  DEFAULT_MAIN_CHAR,
  PrivateNotesSchema,
  type ArchiveMatch,
  type PrivateNotes,
  type RatingSnapshot,
  type RatingSnapshotSource,
  type SessionNoteEntry,
} from "@sf6-stats/shared";
import { applyPrivateNotesToDatabase, type ApplyPrivateNotesResult } from "../db";
import {
  DEFAULT_SNAPSHOT_TIMING,
  computeMatchRatings,
  type PhaseWatermark,
  type RatingAnomaly,
  type RatingSnapshotTiming,
  type TailSettlementDiagnostic,
} from "./ratings";
import { clusterSessions, reconcileSessionNotes, type SessionAggregate } from "./sessions";
import { buildFt2Sets, type SetAggregate } from "./sets";

/** Reconstructed opponent identity summary matching the `players` SQLite table. */
export interface PlayerAggregate {
  cfnId: number;
  latestName: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

/** Fully enriched match record ready for insertion into the `matches` SQLite table. */
export interface EnrichedMatchRow {
  match: ArchiveMatch;
  sessionId: string;
  setId: string;
  gameInSet: 1 | 2 | 3;
  roundFinishesJson: string | null;
  myMrBefore: number | null;
  myMrAfter: number | null;
  mrDelta: number | null;
  myLpBefore: number | null;
  myLpAfter: number | null;
  lpDelta: number | null;
}

/** Options configuring full match reconstruction across ratings, sessions, and FT2 sets. */
export interface ReconstructOptions {
  trackedCfnId?: number;
  primaryCharId?: string;
  snapshotTiming?: RatingSnapshotTiming;
  sessionGapSeconds?: number;
  setMaxGapSeconds?: number;
  anomalyTolerance?: number;
  ratingSnapshots?: readonly RatingSnapshot[];
}

/** Deterministic reconstructed state derived from canonical `ArchiveMatch[]` records. */
export interface ReconstructedState {
  players: PlayerAggregate[];
  sessions: SessionAggregate[];
  sets: SetAggregate[];
  enrichedMatches: EnrichedMatchRow[];
  ratingSnapshots: RatingSnapshot[];
  phaseWatermarks: PhaseWatermark[];
  anomalies: RatingAnomaly[];
  tailSettlements: TailSettlementDiagnostic[];
  duplicateReplayIdsSkipped: number;
  snapshotTiming: RatingSnapshotTiming;
}

/** Options configuring live SQLite database reconstruction via `reconstructDatabase`. */
export interface ReconstructDatabaseOptions extends ReconstructOptions {
  additionalMatches?: readonly ArchiveMatch[];
  additionalSnapshots?: readonly RatingSnapshot[];
  /**
   * When false (default), aborts and rolls back if any live SQLite-only session note
   * cannot be reconciled (e.g. when two annotated sessions merge). Set true to commit
   * and receive the displaced entries in `discardedSessionNotes`.
   */
  allowDropUnmatchedSessionNotes?: boolean;
}

/** Summary metrics returned after recomputing a live `sf6_stats.db` instance. */
export interface ReconstructDatabaseResult {
  playersCount: number;
  sessionsCount: number;
  setsCount: number;
  matchesCount: number;
  snapshotsCount: number;
  duplicateReplayIdsSkipped: number;
  anomalies: RatingAnomaly[];
  tailSettlements: TailSettlementDiagnostic[];
  notesApplied: ApplyPrivateNotesResult;
  reconciledSessionNotes: Record<string, string>;
  unmatchedSessionNotes: string[];
  discardedSessionNotes: Record<string, SessionNoteEntry>;
}

/** Deterministic UTF-16 code-unit tie-breaker used when two matches share `played_at`. */
export function compareReplayIds(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/**
 * Deduplicates matches by `replay_id` (first occurrence wins) and sorts chronologically
 * ascending by `(played_at, replay_id)`.
 */
export function sortMatchesChronologically(matches: readonly ArchiveMatch[]): {
  sorted: ArchiveMatch[];
  duplicateReplayIdsSkipped: number;
} {
  const seen = new Set<string>();
  const unique: ArchiveMatch[] = [];
  let duplicateReplayIdsSkipped = 0;

  for (const match of matches) {
    if (seen.has(match.replay_id)) {
      duplicateReplayIdsSkipped += 1;
      continue;
    }
    seen.add(match.replay_id);
    unique.push(match);
  }

  unique.sort((a, b) => a.played_at - b.played_at || compareReplayIds(a.replay_id, b.replay_id));

  return { sorted: unique, duplicateReplayIdsSkipped };
}

function buildPlayers(sortedMatches: readonly ArchiveMatch[]): PlayerAggregate[] {
  const playersMap = new Map<number, PlayerAggregate>();

  for (const match of sortedMatches) {
    const existing = playersMap.get(match.opp_cfn_id);
    if (existing !== undefined) {
      existing.latestName = match.opp_name;
      if (match.played_at < existing.firstSeenAt) {
        existing.firstSeenAt = match.played_at;
      }
      if (match.played_at > existing.lastSeenAt) {
        existing.lastSeenAt = match.played_at;
      }
    } else {
      playersMap.set(match.opp_cfn_id, {
        cfnId: match.opp_cfn_id,
        latestName: match.opp_name,
        firstSeenAt: match.played_at,
        lastSeenAt: match.played_at,
      });
    }
  }

  return Array.from(playersMap.values());
}

function deduplicateAndSortSnapshots(
  snapshots: readonly RatingSnapshot[] | undefined,
): RatingSnapshot[] {
  if (snapshots === undefined || snapshots.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const unique: RatingSnapshot[] = [];
  for (const s of snapshots) {
    const key = [
      s.captured_at,
      s.phase_id,
      s.my_cfn_id,
      s.my_char_id,
      s.master_rating,
      s.league_point ?? "null",
      s.league_rank,
    ].join("|");
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(s);
  }
  unique.sort(
    (a, b) =>
      a.captured_at - b.captured_at ||
      a.phase_id - b.phase_id ||
      a.my_cfn_id - b.my_cfn_id ||
      compareReplayIds(a.my_char_id, b.my_char_id),
  );
  return unique;
}

/**
 * Executes the complete deterministic reconstruction pipeline over `matches`:
 * deduplication + chronological sort, opponent identity snapshots, intra-phase MR/LP deltas,
 * 45-minute session clustering, and Best-of-3 FT2 set reconstruction.
 */
export function reconstructMatches(
  matches: readonly ArchiveMatch[],
  options: ReconstructOptions = {},
): ReconstructedState {
  const trackedCfnId = options.trackedCfnId ?? DEFAULT_CFN_ID;
  const primaryCharId = options.primaryCharId ?? DEFAULT_MAIN_CHAR;
  const snapshotTiming = options.snapshotTiming ?? DEFAULT_SNAPSHOT_TIMING;

  const { sorted, duplicateReplayIdsSkipped } = sortMatchesChronologically(matches);
  const ratingSnapshots = deduplicateAndSortSnapshots(options.ratingSnapshots);
  const players = buildPlayers(sorted);
  const { ratings, phaseWatermarks, anomalies, tailSettlements } = computeMatchRatings(sorted, {
    trackedCfnId,
    primaryCharId,
    snapshotTiming,
    anomalyTolerance: options.anomalyTolerance,
    ratingSnapshots,
  });
  const { sessions, matchSessionIds } = clusterSessions(sorted, ratings, {
    sessionGapSeconds: options.sessionGapSeconds,
  });
  const { sets, matchSets } = buildFt2Sets(sorted, matchSessionIds, ratings, {
    setMaxGapSeconds: options.setMaxGapSeconds,
  });

  const enrichedMatches: EnrichedMatchRow[] = new Array(sorted.length);
  for (let i = 0; i < sorted.length; i += 1) {
    const match = sorted[i]!;
    const rating = ratings[i]!;
    const setAssignment = matchSets[i]!;

    enrichedMatches[i] = {
      match,
      sessionId: matchSessionIds[i]!,
      setId: setAssignment.setId,
      gameInSet: setAssignment.gameInSet,
      roundFinishesJson:
        match.round_finishes === null ? null : JSON.stringify(match.round_finishes),
      myMrBefore: rating.myMrBefore,
      myMrAfter: rating.myMrAfter,
      mrDelta: rating.mrDelta,
      myLpBefore: rating.myLpBefore,
      myLpAfter: rating.myLpAfter,
      lpDelta: rating.lpDelta,
    };
  }

  return {
    players,
    sessions,
    sets,
    enrichedMatches,
    ratingSnapshots,
    phaseWatermarks,
    anomalies,
    tailSettlements,
    duplicateReplayIdsSkipped,
    snapshotTiming,
  };
}

function insertReconstructedRows(db: Database, reconstructed: ReconstructedState): void {
  if (reconstructed.enrichedMatches.length === 0 && reconstructed.ratingSnapshots.length === 0) {
    return;
  }

  const insertPlayerStmt = db.query<unknown, [number, string, number, number]>(
    "INSERT INTO players (cfn_id, latest_name, first_seen_at, last_seen_at) VALUES (?1, ?2, ?3, ?4)",
  );
  const insertSessionStmt = db.query<
    unknown,
    [
      string,
      number,
      number,
      number,
      number,
      number,
      number,
      number | null,
      number | null,
      number | null,
      number | null,
      number | null,
    ]
  >(
    `INSERT INTO sessions (
      session_id, phase_id, started_at, ended_at,
      matches_played, wins, losses,
      start_mr, end_mr, peak_mr, low_mr, mr_delta
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
  );
  const insertSetStmt = db.query<
    unknown,
    [
      string,
      number,
      string,
      number,
      string,
      number,
      string,
      string,
      string,
      number,
      number,
      number,
      number,
    ]
  >(
    `INSERT INTO sets (
      set_id, phase_id, session_id, played_at,
      my_char_id, opp_cfn_id, opp_char_id, opp_control_type,
      set_outcome, games_won, games_lost, net_mr_delta, net_lp_delta
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`,
  );
  const insertMatchStmt = db.query<
    unknown,
    [
      string,
      number,
      number,
      string,
      string,
      number,
      number,
      string,
      string,
      number | null,
      number,
      number,
      number,
      string | null,
      string,
      number | null,
      number | null,
      number | null,
      number | null,
      number | null,
      number | null,
      number,
      number,
      string,
      string,
      string,
      number | null,
      number | null,
      number | null,
      string,
      number,
    ]
  >(
    `INSERT OR IGNORE INTO matches (
      replay_id, played_at, phase_id, session_id, set_id, game_in_set,
      my_cfn_id, my_char_id, my_control_type, my_side,
      result, rounds_won, rounds_lost, round_finishes,
      rating_type, my_mr_before, my_mr_after, mr_delta,
      my_lp_before, my_lp_after, lp_delta, my_rank_code,
      opp_cfn_id, opp_name_snapshot, opp_char_id, opp_control_type,
      opp_mr, opp_lp, opp_rank_code, raw_source, ingested_at
    ) VALUES (
      ?1, ?2, ?3, ?4, ?5, ?6,
      ?7, ?8, ?9, ?10,
      ?11, ?12, ?13, ?14,
      ?15, ?16, ?17, ?18,
      ?19, ?20, ?21, ?22,
      ?23, ?24, ?25, ?26,
      ?27, ?28, ?29, ?30, ?31
    )`,
  );
  const updatePhaseWatermarkStmt = db.query<unknown, [number, number, number, number]>(
    "UPDATE phases SET starting_mr = ?1, peak_mr = ?2, ending_mr = ?3 WHERE phase_id = ?4",
  );

  for (const p of reconstructed.players) {
    insertPlayerStmt.run(p.cfnId, p.latestName, p.firstSeenAt, p.lastSeenAt);
  }
  for (const s of reconstructed.sessions) {
    insertSessionStmt.run(
      s.sessionId,
      s.phaseId,
      s.startedAt,
      s.endedAt,
      s.matchesPlayed,
      s.wins,
      s.losses,
      s.startMr,
      s.endMr,
      s.peakMr,
      s.lowMr,
      s.mrDelta,
    );
  }
  for (const t of reconstructed.sets) {
    insertSetStmt.run(
      t.setId,
      t.phaseId,
      t.sessionId,
      t.playedAt,
      t.myCharId,
      t.oppCfnId,
      t.oppCharId,
      t.oppControlType,
      t.setOutcome,
      t.gamesWon,
      t.gamesLost,
      t.netMrDelta,
      t.netLpDelta,
    );
  }
  for (const row of reconstructed.enrichedMatches) {
    const m = row.match;
    insertMatchStmt.run(
      m.replay_id,
      m.played_at,
      m.phase_id,
      row.sessionId,
      row.setId,
      row.gameInSet,
      m.my_cfn_id,
      m.my_char_id,
      m.my_control_type,
      m.my_side,
      m.result,
      m.rounds_won,
      m.rounds_lost,
      row.roundFinishesJson,
      m.rating_type,
      row.myMrBefore,
      row.myMrAfter,
      row.mrDelta,
      row.myLpBefore,
      row.myLpAfter,
      row.lpDelta,
      m.my_rank_code,
      m.opp_cfn_id,
      m.opp_name,
      m.opp_char_id,
      m.opp_control_type,
      m.opp_mr,
      m.opp_lp,
      m.opp_rank_code,
      m.raw_source,
      m.ingested_at,
    );
  }
  for (const wm of reconstructed.phaseWatermarks) {
    updatePhaseWatermarkStmt.run(wm.startingMr, wm.peakMr, wm.endingMr, wm.phaseId);
  }
  if (reconstructed.ratingSnapshots.length > 0) {
    const insertSnapshotStmt = db.query<
      unknown,
      [
        number,
        number,
        number,
        string,
        number,
        number,
        number | null,
        number,
        number | null,
        string,
      ]
    >(
      `INSERT INTO rating_snapshots (
        captured_at, phase_id, my_cfn_id, my_char_id,
        master_rating, master_rating_ranking, league_point, league_rank,
        season_id, raw_source
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
    );
    for (const s of reconstructed.ratingSnapshots) {
      insertSnapshotStmt.run(
        s.captured_at,
        s.phase_id,
        s.my_cfn_id,
        s.my_char_id,
        s.master_rating,
        s.master_rating_ranking,
        s.league_point,
        s.league_rank,
        s.season_id ?? null,
        s.raw_source,
      );
    }
  }
}

const USER_VERSION_POST_MATCH = 1 as const;
const USER_VERSION_PRE_MATCH = 2 as const;

function readStoredSnapshotTiming(db: Database): RatingSnapshotTiming | null {
  const row = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
  if (row?.user_version === USER_VERSION_POST_MATCH) {
    return "post-match";
  }
  if (row?.user_version === USER_VERSION_PRE_MATCH) {
    return "pre-match";
  }
  return null;
}

function writeStoredSnapshotTiming(db: Database, timing: RatingSnapshotTiming): void {
  const code = timing === "pre-match" ? USER_VERSION_PRE_MATCH : USER_VERSION_POST_MATCH;
  db.exec(`PRAGMA user_version = ${code};`);
}

function inferTimingFromExistingRows(db: Database): RatingSnapshotTiming | null {
  const preMatchRow = db
    .query<{ found: number }, []>(
      `SELECT 1 AS found
       FROM matches
       WHERE (my_mr_before IS NOT NULL AND my_mr_after IS NULL)
          OR (my_lp_before IS NOT NULL AND my_lp_after IS NULL)
       LIMIT 1`,
    )
    .get();
  if (preMatchRow !== null) {
    return "pre-match";
  }

  const postMatchRow = db
    .query<{ found: number }, []>(
      `SELECT 1 AS found
       FROM matches
       WHERE (my_mr_before IS NULL AND my_mr_after IS NOT NULL)
          OR (my_lp_before IS NULL AND my_lp_after IS NOT NULL)
       LIMIT 1`,
    )
    .get();
  return postMatchRow !== null ? "post-match" : null;
}

/**
 * Atomically writes `reconstructed` entities (`players`, `sessions`, `sets`, `matches`,
 * and `phases` watermarks) into a fresh staging or empty database inside `db.transaction()`.
 */
export function writeReconstructedStateToDatabase(
  db: Database,
  reconstructed: ReconstructedState,
): void {
  const writeAll = db.transaction(() => {
    insertReconstructedRows(db, reconstructed);
    writeStoredSnapshotTiming(db, reconstructed.snapshotTiming);
  });
  writeAll();
}

function snapshotPrivateNotesFromDatabase(db: Database): PrivateNotes {
  const players: PrivateNotes["players"] = {};
  const playerRows = db
    .query<{ cfn_id: number; is_rival: number; notes: string | null }, []>(
      "SELECT cfn_id, is_rival, notes FROM players WHERE is_rival = 1 OR notes IS NOT NULL",
    )
    .all();
  for (const row of playerRows) {
    players[String(row.cfn_id)] = {
      ...(row.is_rival === 1 ? { is_rival: true } : {}),
      ...(row.notes !== null ? { notes: row.notes } : {}),
    };
  }

  const sessions: PrivateNotes["sessions"] = {};
  const sessionRows = db
    .query<{ session_id: string; focus_goal: string | null; notes: string | null }, []>(
      "SELECT session_id, focus_goal, notes FROM sessions WHERE focus_goal IS NOT NULL OR notes IS NOT NULL",
    )
    .all();
  for (const row of sessionRows) {
    sessions[row.session_id] = {
      ...(row.focus_goal !== null ? { focus_goal: row.focus_goal } : {}),
      ...(row.notes !== null ? { notes: row.notes } : {}),
    };
  }

  const matches: PrivateNotes["matches"] = {};
  const matchRows = db
    .query<{ replay_id: string; tags: string | null; notes: string | null }, []>(
      "SELECT replay_id, tags, notes FROM matches WHERE tags IS NOT NULL OR notes IS NOT NULL",
    )
    .all();
  for (const row of matchRows) {
    let parsedTags: string[] | undefined;
    if (row.tags !== null) {
      const parsed: unknown = JSON.parse(row.tags);
      if (Array.isArray(parsed)) {
        parsedTags = parsed.filter((item): item is string => typeof item === "string");
      }
    }
    matches[row.replay_id] = {
      ...(parsedTags !== undefined && parsedTags.length > 0 ? { tags: parsedTags } : {}),
      ...(row.notes !== null ? { notes: row.notes } : {}),
    };
  }

  return PrivateNotesSchema.parse({ v: 1, players, sessions, matches });
}

interface DbMatchRow {
  replay_id: string;
  played_at: number;
  phase_id: number;
  my_cfn_id: number;
  my_char_id: string;
  my_control_type: ArchiveMatch["my_control_type"];
  my_side: 1 | 2 | null;
  result: ArchiveMatch["result"];
  rounds_won: number;
  rounds_lost: number;
  round_finishes: string | null;
  rating_type: ArchiveMatch["rating_type"];
  my_mr_before: number | null;
  my_mr_after: number | null;
  my_lp_before: number | null;
  my_lp_after: number | null;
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

function readExistingMatchesFromDatabase(
  db: Database,
  timing: RatingSnapshotTiming,
): ArchiveMatch[] {
  const rows = db
    .query<DbMatchRow, []>(
      `SELECT
        replay_id, played_at, phase_id,
        my_cfn_id, my_char_id, my_control_type, my_side,
        result, rounds_won, rounds_lost, round_finishes,
        rating_type, my_mr_before, my_mr_after,
        my_lp_before, my_lp_after, my_rank_code,
        opp_cfn_id, opp_name_snapshot, opp_char_id, opp_control_type,
        opp_mr, opp_lp, opp_rank_code, raw_source, ingested_at
      FROM matches`,
    )
    .all();

  return rows.map((row) => {
    const roundFinishes =
      row.round_finishes === null
        ? null
        : (JSON.parse(row.round_finishes) as ArchiveMatch["round_finishes"]);
    const myMrReported =
      row.rating_type === "MR"
        ? timing === "pre-match"
          ? (row.my_mr_before ?? row.my_mr_after)
          : (row.my_mr_after ?? row.my_mr_before)
        : null;
    const myLpReported =
      row.rating_type === "LP"
        ? timing === "pre-match"
          ? (row.my_lp_before ?? row.my_lp_after)
          : (row.my_lp_after ?? row.my_lp_before)
        : null;

    return {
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
      round_finishes: roundFinishes,
      rating_type: row.rating_type,
      my_mr_reported: myMrReported,
      my_lp_reported: myLpReported,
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
    };
  });
}

interface DbRatingSnapshotRow {
  captured_at: number;
  phase_id: number;
  my_cfn_id: number;
  my_char_id: string;
  master_rating: number;
  master_rating_ranking: number;
  league_point: number | null;
  league_rank: number;
  season_id: number | null;
  raw_source: RatingSnapshotSource;
}

function hasRatingSnapshotsTable(db: Database): boolean {
  const row = db
    .query<{ found: number }, []>(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'rating_snapshots' LIMIT 1",
    )
    .get();
  return row !== null;
}

function readExistingSnapshotsFromDatabase(db: Database): RatingSnapshot[] {
  if (!hasRatingSnapshotsTable(db)) {
    return [];
  }
  const rows = db
    .query<DbRatingSnapshotRow, []>(
      `SELECT
        captured_at, phase_id, my_cfn_id, my_char_id,
        master_rating, master_rating_ranking, league_point, league_rank,
        season_id, raw_source
      FROM rating_snapshots`,
    )
    .all();

  return rows.map((row) => ({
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
  }));
}

/**
 * Recomputes sessions, FT2 sets, intra-phase MR/LP deltas, and phase watermarks in-place
 * inside a live `sf6_stats.db` transaction (merging any `additionalMatches` and preserving
 * existing private rival/session/match annotations). Intended for incremental ingestion
 * (`sf6 ingest` / `sf6 listen`).
 */
export function reconstructDatabase(
  db: Database,
  options: ReconstructDatabaseOptions = {},
): ReconstructDatabaseResult {
  const runInTx = db.transaction((): ReconstructDatabaseResult => {
    const existingCount =
      db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM matches").get()?.c ?? 0;
    const storedTiming = readStoredSnapshotTiming(db);
    const existingTiming =
      storedTiming ?? (existingCount > 0 ? inferTimingFromExistingRows(db) : null);

    if (
      existingCount > 0 &&
      existingTiming !== null &&
      options.snapshotTiming !== undefined &&
      options.snapshotTiming !== existingTiming
    ) {
      throw new Error(
        `Cannot reconstruct live database with snapshotTiming='${options.snapshotTiming}' when existing rows were written with '${existingTiming}'; run 'sf6 rebuild' from archive to change timing.`,
      );
    }

    const effectiveTiming: RatingSnapshotTiming =
      options.snapshotTiming ?? existingTiming ?? DEFAULT_SNAPSHOT_TIMING;

    const snapshotNotes = snapshotPrivateNotesFromDatabase(db);
    const existingMatches = readExistingMatchesFromDatabase(db, effectiveTiming);
    const combinedMatches =
      options.additionalMatches !== undefined && options.additionalMatches.length > 0
        ? [...existingMatches, ...options.additionalMatches]
        : existingMatches;

    const existingSnapshots = readExistingSnapshotsFromDatabase(db);
    const combinedSnapshots = [
      ...existingSnapshots,
      ...(options.ratingSnapshots ?? []),
      ...(options.additionalSnapshots ?? []),
    ];

    const reconstructed = reconstructMatches(combinedMatches, {
      ...options,
      snapshotTiming: effectiveTiming,
      ratingSnapshots: combinedSnapshots,
    });

    if (hasRatingSnapshotsTable(db)) {
      db.exec("DELETE FROM rating_snapshots;");
    }
    db.exec("DELETE FROM matches;");
    db.exec("DELETE FROM sets;");
    db.exec("DELETE FROM sessions;");
    db.exec("DELETE FROM players;");
    db.exec("UPDATE phases SET starting_mr = NULL, peak_mr = NULL, ending_mr = NULL;");

    insertReconstructedRows(db, reconstructed);
    writeStoredSnapshotTiming(db, effectiveTiming);

    const reconciliation = reconcileSessionNotes(
      snapshotNotes,
      reconstructed.sessions,
      reconstructed.enrichedMatches,
    );
    const discardedSessionNotes: Record<string, SessionNoteEntry> = {};
    for (const key of reconciliation.unmatchedSessionNotes) {
      const entry = snapshotNotes.sessions[key];
      if (entry !== undefined) {
        discardedSessionNotes[key] = entry;
      }
    }

    if (
      reconciliation.unmatchedSessionNotes.length > 0 &&
      options.allowDropUnmatchedSessionNotes !== true
    ) {
      throw new Error(
        `Refusing to discard ${reconciliation.unmatchedSessionNotes.length} unmatched live session note(s): ${reconciliation.unmatchedSessionNotes.join(", ")}. Pass allowDropUnmatchedSessionNotes: true to proceed.`,
      );
    }

    const notesApplied = applyPrivateNotesToDatabase(db, reconciliation.resolvedNotes);

    return {
      playersCount: reconstructed.players.length,
      sessionsCount: reconstructed.sessions.length,
      setsCount: reconstructed.sets.length,
      matchesCount: reconstructed.enrichedMatches.length,
      snapshotsCount: reconstructed.ratingSnapshots.length,
      duplicateReplayIdsSkipped: reconstructed.duplicateReplayIdsSkipped,
      anomalies: reconstructed.anomalies,
      tailSettlements: reconstructed.tailSettlements,
      notesApplied,
      reconciledSessionNotes: reconciliation.reconciledSessionNotes,
      unmatchedSessionNotes: reconciliation.unmatchedSessionNotes,
      discardedSessionNotes,
    };
  });

  return runInTx();
}
