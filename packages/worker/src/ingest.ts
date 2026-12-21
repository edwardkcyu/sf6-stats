import {
  ArchiveMatchSchema,
  BattleStatsSnapshotSchema,
  DEFAULT_CFN_ID,
  DEFAULT_MAIN_CHAR,
  RatingSnapshotSchema,
  canonicalizeBattleStatsExtra,
  compareReplayIds,
  computeMatchRatings,
  extractPlaySnapshotFromPayload,
  normalizeBucklerPayload,
  normalizePlaySnapshot,
  sortMatchesChronologically,
  type ArchiveMatch,
  type BattleStatsSnapshot,
  type MatchRatingDelta,
  type MatchResult,
  type NormalizationItemError,
  type PhaseDefinition,
  type PlayerSide,
  type RankedControlType,
  type RatingSnapshot,
  type RawSource,
  type TailSettlementDiagnostic,
} from "@sf6-stats/shared";
import type { D1DatabaseLike, D1PreparedStatementLike } from "./env";

/** Maximum accepted HTTP request body size (5 MiB). */
export const MAX_INGEST_BODY_BYTES = 5 * 1024 * 1024;

/** Maximum statements committed in a single atomic D1 `db.batch()` transaction. */
export const MAX_D1_BATCH_STATEMENTS = 500;

const REPLAY_ID_QUERY_CHUNK_SIZE = 80;
const CHAR_ID_QUERY_CHUNK_SIZE = 80;
const TAIL_READ_BATCH_CHUNK_SIZE = 80;

const RATING_ROW_SELECT_COLUMNS = `replay_id, played_at, phase_id, my_cfn_id, my_char_id,
                result, rating_type,
                my_mr_reported, my_mr_before, my_mr_after, mr_delta,
                my_lp_reported, my_lp_before, my_lp_after, lp_delta,
                opp_mr`;

/** Thrown when one or more items in an ingest batch fail normalization or schema validation. */
export class IngestValidationError extends Error {
  readonly details: readonly NormalizationItemError[];

  constructor(message: string, details: readonly NormalizationItemError[] = []) {
    super(message);
    this.name = "IngestValidationError";
    this.details = details;
  }
}

export interface D1MatchRow {
  replay_id: string;
  played_at: number;
  phase_id: number;
  my_cfn_id: number;
  my_char_id: string;
  my_control_type: RankedControlType;
  my_side: PlayerSide | null;
  result: MatchResult;
  rounds_won: number;
  rounds_lost: number;
  round_finishes: string | null;
  rating_type: "MR" | "LP";
  my_mr_reported: number | null;
  my_mr_before: number | null;
  my_mr_after: number | null;
  mr_delta: number | null;
  my_lp_reported: number | null;
  my_lp_before: number | null;
  my_lp_after: number | null;
  lp_delta: number | null;
  my_rank_code: number;
  opp_cfn_id: number;
  opp_name_snapshot: string;
  opp_char_id: string;
  opp_control_type: ArchiveMatch["opp_control_type"];
  opp_mr: number | null;
  opp_lp: number | null;
  opp_rank_code: number | null;
  raw_source: RawSource;
  ingested_at: number;
}

/** Lean projection of `matches` containing only columns needed by `computeMatchRatings()`. */
export interface D1RatingRow {
  replay_id: string;
  played_at: number;
  phase_id: number;
  my_cfn_id: number;
  my_char_id: string;
  result: MatchResult;
  rating_type: "MR" | "LP";
  my_mr_reported: number | null;
  my_mr_before: number | null;
  my_mr_after: number | null;
  mr_delta: number | null;
  my_lp_reported: number | null;
  my_lp_before: number | null;
  my_lp_after: number | null;
  lp_delta: number | null;
  opp_mr: number | null;
}

export interface D1SnapshotRow {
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

export interface D1BattleStatsRow {
  phase_id: number;
  corner_time_sec: number;
  cornered_time_sec: number;
  rank_match_play_count: number;
  casual_match_play_count: number;
  battle_hub_match_play_count: number;
  custom_room_match_play_count: number;
  extra_stats_json: string;
}

export interface IngestD1Options {
  phases: readonly PhaseDefinition[];
  trackedCfnId?: number;
  primaryCharId?: string;
  rawSource?: RawSource;
  ingestedAt?: number;
}

export interface IngestD1Result {
  status: "ok";
  receivedCount: number;
  normalizedCount: number;
  skippedNonRanked: number;
  skippedOtherPlayer: number;
  insertedCount: number;
  duplicateCount: number;
  archivedCount: number;
  totalMatches: number;
  sessionsCount: number;
  setsCount: number;
  snapshotsReceived: number;
  snapshotsInserted: number;
  snapshotsArchived: number;
  battleStatsSnapshotsReceived: number;
  battleStatsSnapshotsInserted: number;
  tailSettlements: TailSettlementDiagnostic[];
}

/** Reads and parses a JSON request body enforcing `Content-Type` and `maxBytes`. */
export async function readJsonBodyWithLimit(
  request: Request,
  maxBytes: number = MAX_INGEST_BODY_BYTES,
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413 | 415; error: string }> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return {
      ok: false,
      status: 415,
      error: "Content-Type must be application/json",
    };
  }

  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return {
        ok: false,
        status: 413,
        error: `Request body exceeds maximum size of ${maxBytes} bytes`,
      };
    }
  }

  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    return {
      ok: false,
      status: 413,
      error: `Request body exceeds maximum size of ${maxBytes} bytes`,
    };
  }

  const text = new TextDecoder("utf-8").decode(buffer);
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return {
      ok: false,
      status: 400,
      error: "Malformed JSON request body",
    };
  }
}

function hasMatchListInPayload(payload: unknown): boolean {
  if (Array.isArray(payload)) {
    return true;
  }
  if (typeof payload !== "object" || payload === null) {
    return false;
  }
  const record = payload as Record<string, unknown>;
  if (Array.isArray(record.matches)) {
    return true;
  }
  const pageProps = record.pageProps;
  if (
    typeof pageProps === "object" &&
    pageProps !== null &&
    Array.isArray((pageProps as Record<string, unknown>).replay_list)
  ) {
    return true;
  }
  const props = record.props;
  if (typeof props === "object" && props !== null) {
    const nestedPageProps = (props as Record<string, unknown>).pageProps;
    if (
      typeof nestedPageProps === "object" &&
      nestedPageProps !== null &&
      Array.isArray((nestedPageProps as Record<string, unknown>).replay_list)
    ) {
      return true;
    }
  }
  return false;
}

interface ParsedIngestPayload {
  receivedCount: number;
  matches: ArchiveMatch[];
  snapshots: RatingSnapshot[];
  battleStatsSnapshots: BattleStatsSnapshot[];
  skippedNonRanked: number;
  skippedOtherPlayer: number;
}

/**
 * Parses either a pre-normalized `{ archiveMatches, ratingSnapshots? }` backfill payload or any
 * raw Buckler capture payload (`BucklerCaptureBatch`, `{ matches }`, `pageProps.replay_list`,
 * and/or `/play` `playSnapshot`).
 */
export function parseIngestPayload(
  payload: unknown,
  options: IngestD1Options,
): ParsedIngestPayload {
  const trackedCfnId = options.trackedCfnId ?? DEFAULT_CFN_ID;
  const rawSource = options.rawSource ?? "buckler-ext";
  const ingestedAt = options.ingestedAt ?? Math.floor(Date.now() / 1000);

  if (
    typeof payload === "object" &&
    payload !== null &&
    !Array.isArray(payload) &&
    "archiveMatches" in payload
  ) {
    const record = payload as {
      archiveMatches?: unknown;
      ratingSnapshots?: unknown;
      battleStatsSnapshots?: unknown;
    };
    if (!Array.isArray(record.archiveMatches)) {
      throw new IngestValidationError("archiveMatches must be an array");
    }
    const matches = record.archiveMatches.map((item, idx) => {
      let parsedMatch: ArchiveMatch;
      try {
        parsedMatch = ArchiveMatchSchema.parse(item);
      } catch (error) {
        throw new IngestValidationError(
          `Invalid archiveMatches[${idx}]: ${error instanceof Error ? error.message : String(error)}`,
          [
            {
              index: idx,
              code: "schema_validation",
              message: error instanceof Error ? error.message : String(error),
            },
          ],
        );
      }
      if (parsedMatch.my_cfn_id !== trackedCfnId) {
        throw new IngestValidationError(
          `archiveMatches[${idx}] my_cfn_id=${parsedMatch.my_cfn_id} does not match tracked CFN ID ${trackedCfnId}`,
          [
            {
              index: idx,
              replayId: parsedMatch.replay_id,
              code: "player_not_found",
              message: `Expected my_cfn_id=${trackedCfnId}, got ${parsedMatch.my_cfn_id}`,
            },
          ],
        );
      }
      return parsedMatch;
    });

    const rawSnapshots = record.ratingSnapshots ?? [];
    if (!Array.isArray(rawSnapshots)) {
      throw new IngestValidationError("ratingSnapshots must be an array");
    }
    const snapshots = rawSnapshots.map((item, idx) => {
      let parsedSnapshot: RatingSnapshot;
      try {
        parsedSnapshot = RatingSnapshotSchema.parse(item);
      } catch (error) {
        throw new IngestValidationError(
          `Invalid ratingSnapshots[${idx}]: ${error instanceof Error ? error.message : String(error)}`,
          [
            {
              index: idx,
              code: "schema_validation",
              message: error instanceof Error ? error.message : String(error),
            },
          ],
        );
      }
      if (parsedSnapshot.my_cfn_id !== trackedCfnId) {
        throw new IngestValidationError(
          `ratingSnapshots[${idx}] my_cfn_id=${parsedSnapshot.my_cfn_id} does not match tracked CFN ID ${trackedCfnId}`,
          [
            {
              index: idx,
              code: "player_not_found",
              message: `Expected my_cfn_id=${trackedCfnId}, got ${parsedSnapshot.my_cfn_id}`,
            },
          ],
        );
      }
      return parsedSnapshot;
    });

    const rawBattleStatsSnapshots = record.battleStatsSnapshots ?? [];
    if (!Array.isArray(rawBattleStatsSnapshots)) {
      throw new IngestValidationError("battleStatsSnapshots must be an array");
    }
    const battleStatsSnapshots = rawBattleStatsSnapshots.map((item, idx) => {
      let parsedBattleStats: BattleStatsSnapshot;
      try {
        parsedBattleStats = BattleStatsSnapshotSchema.parse(item);
      } catch (error) {
        throw new IngestValidationError(
          `Invalid battleStatsSnapshots[${idx}]: ${error instanceof Error ? error.message : String(error)}`,
          [
            {
              index: idx,
              code: "schema_validation",
              message: error instanceof Error ? error.message : String(error),
            },
          ],
        );
      }
      if (parsedBattleStats.my_cfn_id !== trackedCfnId) {
        throw new IngestValidationError(
          `battleStatsSnapshots[${idx}] my_cfn_id=${parsedBattleStats.my_cfn_id} does not match tracked CFN ID ${trackedCfnId}`,
          [
            {
              index: idx,
              code: "player_not_found",
              message: `Expected my_cfn_id=${trackedCfnId}, got ${parsedBattleStats.my_cfn_id}`,
            },
          ],
        );
      }
      return parsedBattleStats;
    });

    return {
      receivedCount: matches.length,
      matches,
      snapshots,
      battleStatsSnapshots,
      skippedNonRanked: 0,
      skippedOtherPlayer: 0,
    };
  }

  const rawPlaySnapshot = extractPlaySnapshotFromPayload(payload);
  const normalizedPlay =
    rawPlaySnapshot !== null
      ? normalizePlaySnapshot(rawPlaySnapshot, {
          phases: options.phases,
          trackedCfnId,
          defaultCapturedAt: ingestedAt,
        })
      : null;

  const hasMatches = hasMatchListInPayload(payload);
  const normalized =
    hasMatches || normalizedPlay === null
      ? normalizeBucklerPayload(payload, {
          phases: options.phases,
          trackedCfnId,
          rawSource,
          ingestedAt,
        })
      : {
          receivedCount: 0,
          matches: [] as ArchiveMatch[],
          skippedNonRanked: 0,
          skippedOtherPlayer: 0,
          errors: [] as NormalizationItemError[],
        };

  if (normalized.errors.length > 0) {
    const first = normalized.errors[0];
    throw new IngestValidationError(
      `Buckler batch normalization failed with ${normalized.errors.length} error(s): ${first?.message ?? "unknown error"}`,
      normalized.errors,
    );
  }

  return {
    receivedCount: normalized.receivedCount,
    matches: normalized.matches,
    snapshots: normalizedPlay?.snapshots ?? [],
    battleStatsSnapshots: normalizedPlay?.battleStatsSnapshot
      ? [normalizedPlay.battleStatsSnapshot]
      : [],
    skippedNonRanked: normalized.skippedNonRanked,
    skippedOtherPlayer: normalized.skippedOtherPlayer,
  };
}

function dbRatingRowToArchiveMatch(row: D1RatingRow): ArchiveMatch {
  return {
    v: 1,
    replay_id: row.replay_id,
    played_at: row.played_at,
    phase_id: row.phase_id,
    my_cfn_id: row.my_cfn_id,
    my_char_id: row.my_char_id,
    my_control_type: "classic",
    my_side: null,
    result: row.result,
    rounds_won: 0,
    rounds_lost: 0,
    round_finishes: null,
    rating_type: row.rating_type,
    my_mr_reported: row.my_mr_reported,
    my_lp_reported: row.my_lp_reported,
    my_rank_code: 0,
    opp_cfn_id: 0,
    opp_name: "",
    opp_char_id: "",
    opp_control_type: "classic",
    opp_mr: row.opp_mr,
    opp_lp: null,
    opp_rank_code: null,
    raw_source: "buckler-ext",
    ingested_at: 0,
  };
}

function isStrictlyAfter(
  a: { played_at: number; replay_id: string },
  b: { played_at: number; replay_id: string },
): boolean {
  return (
    a.played_at > b.played_at ||
    (a.played_at === b.played_at && compareReplayIds(a.replay_id, b.replay_id) > 0)
  );
}

function findEarliestMatch<T extends { played_at: number; replay_id: string }>(
  matches: readonly T[],
): T | null {
  if (matches.length === 0) {
    return null;
  }
  let earliest = matches[0]!;
  for (let i = 1; i < matches.length; i += 1) {
    const candidate = matches[i]!;
    if (isStrictlyAfter(earliest, candidate)) {
      earliest = candidate;
    }
  }
  return earliest;
}

async function runBatchedFirstQueries<T>(
  db: D1DatabaseLike,
  statements: readonly D1PreparedStatementLike[],
): Promise<Array<T | null>> {
  const out: Array<T | null> = [];
  for (let i = 0; i < statements.length; i += TAIL_READ_BATCH_CHUNK_SIZE) {
    const chunk = statements.slice(i, i + TAIL_READ_BATCH_CHUNK_SIZE);
    const batchResults = await db.batch<T>(chunk);
    for (const res of batchResults) {
      out.push(res.results[0] ?? null);
    }
  }
  return out;
}

function dbSnapshotRowToRatingSnapshot(row: D1SnapshotRow): RatingSnapshot {
  return {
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
  };
}

function formatSnapshotExactKey(s: {
  captured_at: number;
  phase_id: number;
  my_cfn_id: number;
  my_char_id: string;
  master_rating: number;
  league_point: number | null;
  league_rank: number;
}): string {
  return [
    s.captured_at,
    s.phase_id,
    s.my_cfn_id,
    s.my_char_id,
    s.master_rating,
    s.league_point ?? "null",
    s.league_rank,
  ].join("|");
}

function hasSameRatingValues(
  a: Pick<RatingSnapshot, "master_rating" | "league_point" | "league_rank">,
  b: Pick<RatingSnapshot, "master_rating" | "league_point" | "league_rank">,
): boolean {
  return (
    a.master_rating === b.master_rating &&
    a.league_point === b.league_point &&
    a.league_rank === b.league_rank
  );
}

async function fetchExistingReplayIds(
  db: D1DatabaseLike,
  replayIds: readonly string[],
): Promise<Set<string>> {
  const existing = new Set<string>();
  for (let i = 0; i < replayIds.length; i += REPLAY_ID_QUERY_CHUNK_SIZE) {
    const chunk = replayIds.slice(i, i + REPLAY_ID_QUERY_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const result = await db
      .prepare(`SELECT replay_id FROM matches WHERE replay_id IN (${placeholders})`)
      .bind(...chunk)
      .all<{ replay_id: string }>();
    for (const row of result.results) {
      existing.add(row.replay_id);
    }
  }
  return existing;
}

async function executeSingleAtomicBatch(
  db: D1DatabaseLike,
  statements: readonly D1PreparedStatementLike[],
): Promise<void> {
  if (statements.length === 0) {
    return;
  }
  if (statements.length > MAX_D1_BATCH_STATEMENTS) {
    throw new IngestValidationError(
      `Ingest batch requires ${statements.length} D1 statements, exceeding the atomic transaction limit of ${MAX_D1_BATCH_STATEMENTS}. Send smaller batches.`,
    );
  }
  await db.batch(statements);
}

/**
 * Validates, normalizes, deduplicates, and ingests Buckler matches and `/play` rating
 * snapshots into Cloudflare D1 while keeping intra-phase MR deltas and cumulative LP deltas
 * strictly accurate.
 */
export async function ingestIntoD1(
  db: D1DatabaseLike,
  payload: unknown,
  options: IngestD1Options,
): Promise<IngestD1Result> {
  const trackedCfnId = options.trackedCfnId ?? DEFAULT_CFN_ID;
  const primaryCharId = options.primaryCharId ?? DEFAULT_MAIN_CHAR;
  const parsed = parseIngestPayload(payload, options);

  const phaseById = new Map<number, PhaseDefinition>();
  for (const p of options.phases) {
    phaseById.set(p.phaseId, p);
  }

  // Deduplicate incoming matches within the batch (first occurrence wins).
  const seenBatchIds = new Set<string>();
  const uniqueIncomingMatches: ArchiveMatch[] = [];
  let intraBatchDuplicates = 0;

  for (const match of parsed.matches) {
    if (!phaseById.has(match.phase_id)) {
      throw new IngestValidationError(
        `Match ${match.replay_id} references unknown phase_id=${match.phase_id}`,
      );
    }
    if (seenBatchIds.has(match.replay_id)) {
      intraBatchDuplicates += 1;
      continue;
    }
    seenBatchIds.add(match.replay_id);
    uniqueIncomingMatches.push(match);
  }

  for (const snapshot of parsed.snapshots) {
    if (!phaseById.has(snapshot.phase_id)) {
      throw new IngestValidationError(
        `Rating snapshot at ${snapshot.captured_at} references unknown phase_id=${snapshot.phase_id}`,
      );
    }
  }

  for (const bs of parsed.battleStatsSnapshots) {
    if (!phaseById.has(bs.phase_id)) {
      throw new IngestValidationError(
        `Battle stats snapshot at ${bs.captured_at} references unknown phase_id=${bs.phase_id}`,
      );
    }
  }

  // Change-gated deduplication for battle_stats_snapshots (1 index seek per unique CFN ID).
  const newBattleStatsSnapshots: Array<{ snapshot: BattleStatsSnapshot; extraStatsJson: string }> =
    [];
  if (parsed.battleStatsSnapshots.length > 0) {
    const sortedBattleStats = [...parsed.battleStatsSnapshots].sort(
      (a, b) => a.captured_at - b.captured_at,
    );
    const uniqueCfnIds = new Set<number>(sortedBattleStats.map((bs) => bs.my_cfn_id));
    const latestBattleStatsByCfn = new Map<number, D1BattleStatsRow | null>();

    for (const cfnId of uniqueCfnIds) {
      const latestRow = await db
        .prepare(
          `SELECT phase_id, corner_time_sec, cornered_time_sec,
                  rank_match_play_count, casual_match_play_count,
                  battle_hub_match_play_count, custom_room_match_play_count,
                  extra_stats_json
           FROM battle_stats_snapshots
           WHERE my_cfn_id = ?
           ORDER BY captured_at DESC, snapshot_id DESC
           LIMIT 1`,
        )
        .bind(cfnId)
        .first<D1BattleStatsRow>();
      latestBattleStatsByCfn.set(cfnId, latestRow);
    }

    for (const item of sortedBattleStats) {
      const cornerTimeSec = Object.is(item.corner_time_sec, -0) ? 0 : item.corner_time_sec;
      const corneredTimeSec = Object.is(item.cornered_time_sec, -0) ? 0 : item.cornered_time_sec;
      const extraStatsJson = canonicalizeBattleStatsExtra(item.extra);
      const prev = latestBattleStatsByCfn.get(item.my_cfn_id) ?? null;

      const isIdentical =
        prev !== null &&
        prev.phase_id === item.phase_id &&
        prev.corner_time_sec === cornerTimeSec &&
        prev.cornered_time_sec === corneredTimeSec &&
        prev.rank_match_play_count === item.rank_match_play_count &&
        prev.casual_match_play_count === item.casual_match_play_count &&
        prev.battle_hub_match_play_count === item.battle_hub_match_play_count &&
        prev.custom_room_match_play_count === item.custom_room_match_play_count &&
        prev.extra_stats_json === extraStatsJson;

      if (isIdentical) {
        continue;
      }

      const normalizedItem: BattleStatsSnapshot = {
        ...item,
        corner_time_sec: cornerTimeSec,
        cornered_time_sec: corneredTimeSec,
      };
      newBattleStatsSnapshots.push({ snapshot: normalizedItem, extraStatsJson });
      latestBattleStatsByCfn.set(item.my_cfn_id, {
        phase_id: normalizedItem.phase_id,
        corner_time_sec: normalizedItem.corner_time_sec,
        cornered_time_sec: normalizedItem.cornered_time_sec,
        rank_match_play_count: normalizedItem.rank_match_play_count,
        casual_match_play_count: normalizedItem.casual_match_play_count,
        battle_hub_match_play_count: normalizedItem.battle_hub_match_play_count,
        custom_room_match_play_count: normalizedItem.custom_room_match_play_count,
        extra_stats_json: extraStatsJson,
      });
    }
  }

  const existingReplayIds = await fetchExistingReplayIds(
    db,
    uniqueIncomingMatches.map((m) => m.replay_id),
  );
  const newMatches = uniqueIncomingMatches.filter((m) => !existingReplayIds.has(m.replay_id));
  const dbDuplicates = uniqueIncomingMatches.length - newMatches.length;
  const duplicateCount = intraBatchDuplicates + dbDuplicates;

  // Identify affected (my_cfn_id, my_char_id, phase_id) streams across new matches and snapshots.
  interface StreamKey {
    myCfnId: number;
    myCharId: string;
    phaseId: number;
  }
  const streamMap = new Map<string, StreamKey>();
  const charStreamsWithLp = new Map<string, { myCfnId: number; myCharId: string }>();

  for (const m of newMatches) {
    const key = `${m.my_cfn_id}:${m.my_char_id}:${m.phase_id}`;
    streamMap.set(key, { myCfnId: m.my_cfn_id, myCharId: m.my_char_id, phaseId: m.phase_id });
    if (m.rating_type === "LP") {
      charStreamsWithLp.set(`${m.my_cfn_id}:${m.my_char_id}`, {
        myCfnId: m.my_cfn_id,
        myCharId: m.my_char_id,
      });
    }
  }
  for (const s of parsed.snapshots) {
    const key = `${s.my_cfn_id}:${s.my_char_id}:${s.phase_id}`;
    streamMap.set(key, { myCfnId: s.my_cfn_id, myCharId: s.my_char_id, phaseId: s.phase_id });
  }

  // Group affected streams by (myCfnId, phaseId) so multi-character ingests use bounded grouped queries.
  interface PhaseCfnGroup {
    myCfnId: number;
    phaseId: number;
    charIds: string[];
  }
  const groupByCfnPhase = new Map<string, PhaseCfnGroup>();
  for (const stream of streamMap.values()) {
    const groupKey = `${stream.myCfnId}:${stream.phaseId}`;
    let group = groupByCfnPhase.get(groupKey);
    if (!group) {
      group = { myCfnId: stream.myCfnId, phaseId: stream.phaseId, charIds: [] };
      groupByCfnPhase.set(groupKey, group);
    }
    group.charIds.push(stream.myCharId);
  }

  // Load existing snapshots & latest match timestamps using grouped queries per (myCfnId, phaseId).
  const existingSnapshotsByStream = new Map<string, RatingSnapshot[]>();
  const latestMatchAtByStream = new Map<string, number>();

  for (const group of groupByCfnPhase.values()) {
    for (let i = 0; i < group.charIds.length; i += CHAR_ID_QUERY_CHUNK_SIZE) {
      const charChunk = group.charIds.slice(i, i + CHAR_ID_QUERY_CHUNK_SIZE);
      const placeholders = charChunk.map(() => "?").join(", ");
      const [snapRes, maxMatchRes] = await db.batch([
        db
          .prepare(
            `SELECT captured_at, phase_id, my_cfn_id, my_char_id, master_rating,
                    master_rating_ranking, league_point, league_rank, season_id, raw_source
             FROM rating_snapshots
             WHERE my_cfn_id = ? AND phase_id = ? AND my_char_id IN (${placeholders})
             ORDER BY captured_at ASC`,
          )
          .bind(group.myCfnId, group.phaseId, ...charChunk),
        db
          .prepare(
            `SELECT my_char_id, MAX(played_at) AS max_played_at
             FROM matches
             WHERE my_cfn_id = ? AND phase_id = ? AND my_char_id IN (${placeholders})
             GROUP BY my_char_id`,
          )
          .bind(group.myCfnId, group.phaseId, ...charChunk),
      ]);

      for (const row of (snapRes?.results ?? []) as unknown as D1SnapshotRow[]) {
        const sk = `${row.my_cfn_id}:${row.my_char_id}:${row.phase_id}`;
        const bucket = existingSnapshotsByStream.get(sk);
        const converted = dbSnapshotRowToRatingSnapshot(row);
        if (bucket !== undefined) {
          bucket.push(converted);
        } else {
          existingSnapshotsByStream.set(sk, [converted]);
        }
      }

      for (const row of (maxMatchRes?.results ?? []) as Array<{
        my_char_id: string;
        max_played_at: number | null;
      }>) {
        if (row.max_played_at !== null && row.max_played_at !== undefined) {
          const sk = `${group.myCfnId}:${row.my_char_id}:${group.phaseId}`;
          latestMatchAtByStream.set(sk, row.max_played_at);
        }
      }
    }
  }

  for (const m of newMatches) {
    const streamKey = `${m.my_cfn_id}:${m.my_char_id}:${m.phase_id}`;
    const prev = latestMatchAtByStream.get(streamKey);
    if (prev === undefined || m.played_at > prev) {
      latestMatchAtByStream.set(streamKey, m.played_at);
    }
  }

  // Deduplicate incoming snapshots per stream matching archive.ts semantics.
  const newSnapshots: RatingSnapshot[] = [];
  const sortedIncomingSnapshots = [...parsed.snapshots].sort(
    (a, b) => a.captured_at - b.captured_at,
  );
  const exactKeysByStream = new Map<string, Set<string>>();
  const latestSnapshotByStream = new Map<string, RatingSnapshot>();

  for (const [streamKey, existingList] of existingSnapshotsByStream.entries()) {
    const exactSet = new Set<string>();
    let latest: RatingSnapshot | undefined;
    for (const item of existingList) {
      exactSet.add(formatSnapshotExactKey(item));
      if (latest === undefined || item.captured_at >= latest.captured_at) {
        latest = item;
      }
    }
    exactKeysByStream.set(streamKey, exactSet);
    if (latest !== undefined) {
      latestSnapshotByStream.set(streamKey, latest);
    }
  }

  for (const item of sortedIncomingSnapshots) {
    const streamKey = `${item.my_cfn_id}:${item.my_char_id}:${item.phase_id}`;
    const exactSet = exactKeysByStream.get(streamKey) ?? new Set<string>();
    const exactKey = formatSnapshotExactKey(item);
    if (exactSet.has(exactKey)) {
      continue;
    }

    const prev = latestSnapshotByStream.get(streamKey);
    const latestMatchAt = latestMatchAtByStream.get(streamKey);
    const hadNewMatchAfterPrev =
      prev !== undefined && latestMatchAt !== undefined && latestMatchAt > prev.captured_at;

    if (prev !== undefined && hasSameRatingValues(prev, item) && !hadNewMatchAfterPrev) {
      continue;
    }

    exactSet.add(exactKey);
    exactKeysByStream.set(streamKey, exactSet);
    if (prev === undefined || item.captured_at >= prev.captured_at) {
      latestSnapshotByStream.set(streamKey, item);
    }
    newSnapshots.push(item);
  }

  if (
    newMatches.length === 0 &&
    newSnapshots.length === 0 &&
    newBattleStatsSnapshots.length === 0
  ) {
    const totalRow = await db
      .prepare("SELECT COALESCE(SUM(games), 0) AS c FROM match_char_stats")
      .first<{ c: number }>();
    return {
      status: "ok",
      receivedCount: parsed.receivedCount,
      normalizedCount: parsed.matches.length,
      skippedNonRanked: parsed.skippedNonRanked,
      skippedOtherPlayer: parsed.skippedOtherPlayer,
      insertedCount: 0,
      duplicateCount,
      archivedCount: 0,
      totalMatches: totalRow?.c ?? 0,
      sessionsCount: 0,
      setsCount: 0,
      snapshotsReceived: parsed.snapshots.length,
      snapshotsInserted: 0,
      snapshotsArchived: 0,
      battleStatsSnapshotsReceived: parsed.battleStatsSnapshots.length,
      battleStatsSnapshotsInserted: 0,
      tailSettlements: [],
    };
  }

  // Group new matches and new snapshots by stream.
  const newMatchesByStream = new Map<string, ArchiveMatch[]>();
  for (const m of newMatches) {
    const key = `${m.my_cfn_id}:${m.my_char_id}:${m.phase_id}`;
    const bucket = newMatchesByStream.get(key);
    if (bucket !== undefined) {
      bucket.push(m);
    } else {
      newMatchesByStream.set(key, [m]);
    }
  }

  const newSnapshotsByStream = new Map<string, RatingSnapshot[]>();
  for (const s of newSnapshots) {
    const key = `${s.my_cfn_id}:${s.my_char_id}:${s.phase_id}`;
    const bucket = newSnapshotsByStream.get(key);
    if (bucket !== undefined) {
      bucket.push(s);
    } else {
      newSnapshotsByStream.set(key, [s]);
    }
  }

  // Computed ratings keyed by replay_id.
  const computedByReplayId = new Map<string, MatchRatingDelta>();
  const existingDbRowsByReplayId = new Map<string, D1RatingRow>();
  const tailSettlements: TailSettlementDiagnostic[] = [];

  // Only load matches for streams that actually have new matches or new snapshots to apply.
  const activeStreamEntries: Array<[string, StreamKey]> = [];
  for (const [streamKey, stream] of streamMap.entries()) {
    if (newMatchesByStream.has(streamKey) || newSnapshotsByStream.has(streamKey)) {
      activeStreamEntries.push([streamKey, stream]);
    }
  }

  // Fast path: fetch only the single latest existing row per active stream in one batched call.
  const latestOverallStmts = activeStreamEntries.map(([, stream]) =>
    db
      .prepare(
        `SELECT ${RATING_ROW_SELECT_COLUMNS}
         FROM matches
         WHERE my_cfn_id = ? AND my_char_id = ? AND phase_id = ?
         ORDER BY played_at DESC, replay_id DESC
         LIMIT 1`,
      )
      .bind(stream.myCfnId, stream.myCharId, stream.phaseId),
  );
  const latestOverallRows = await runBatchedFirstQueries<D1RatingRow>(db, latestOverallStmts);

  const existingMatchRowsByStream = new Map<string, D1RatingRow[]>();
  const fallbackStreamKeys: Array<[string, StreamKey]> = [];
  const needLatestMrStreams: Array<{ streamKey: string; stream: StreamKey }> = [];

  for (let i = 0; i < activeStreamEntries.length; i += 1) {
    const [streamKey, stream] = activeStreamEntries[i]!;
    const latestRow = latestOverallRows[i] ?? null;
    const newForStream = newMatchesByStream.get(streamKey) ?? [];
    const earliestNew = findEarliestMatch(newForStream);

    const isAppendOnly =
      earliestNew === null || latestRow === null || isStrictlyAfter(earliestNew, latestRow);

    if (isAppendOnly) {
      if (latestRow !== null) {
        existingDbRowsByReplayId.set(latestRow.replay_id, latestRow);
        existingMatchRowsByStream.set(streamKey, [latestRow]);
        // If latest overall row is LP and incoming matches include MR, also grab the latest MR row
        // so the previous MR match's post-match MR / delta gets settled correctly.
        if (latestRow.rating_type !== "MR" && newForStream.some((m) => m.rating_type === "MR")) {
          needLatestMrStreams.push({ streamKey, stream });
        }
      } else {
        existingMatchRowsByStream.set(streamKey, []);
      }
    } else {
      fallbackStreamKeys.push([streamKey, stream]);
    }
  }

  if (needLatestMrStreams.length > 0) {
    const latestMrStmts = needLatestMrStreams.map(({ stream }) =>
      db
        .prepare(
          `SELECT ${RATING_ROW_SELECT_COLUMNS}
           FROM matches
           WHERE my_cfn_id = ? AND my_char_id = ? AND phase_id = ? AND rating_type = 'MR'
           ORDER BY played_at DESC, replay_id DESC
           LIMIT 1`,
        )
        .bind(stream.myCfnId, stream.myCharId, stream.phaseId),
    );
    const latestMrRows = await runBatchedFirstQueries<D1RatingRow>(db, latestMrStmts);
    for (let i = 0; i < needLatestMrStreams.length; i += 1) {
      const mrRow = latestMrRows[i] ?? null;
      if (mrRow === null) {
        continue;
      }
      const { streamKey } = needLatestMrStreams[i]!;
      existingDbRowsByReplayId.set(mrRow.replay_id, mrRow);
      const bucket = existingMatchRowsByStream.get(streamKey) ?? [];
      if (!bucket.some((r) => r.replay_id === mrRow.replay_id)) {
        bucket.push(mrRow);
        existingMatchRowsByStream.set(streamKey, bucket);
      }
    }
  }

  // Fallback path (out-of-order historical backfill): load full phase rows without round_finishes.
  if (fallbackStreamKeys.length > 0) {
    const fallbackGroupByCfnPhase = new Map<string, PhaseCfnGroup>();
    for (const [, stream] of fallbackStreamKeys) {
      const groupKey = `${stream.myCfnId}:${stream.phaseId}`;
      let group = fallbackGroupByCfnPhase.get(groupKey);
      if (!group) {
        group = { myCfnId: stream.myCfnId, phaseId: stream.phaseId, charIds: [] };
        fallbackGroupByCfnPhase.set(groupKey, group);
      }
      group.charIds.push(stream.myCharId);
    }

    for (const group of fallbackGroupByCfnPhase.values()) {
      for (let i = 0; i < group.charIds.length; i += CHAR_ID_QUERY_CHUNK_SIZE) {
        const charChunk = group.charIds.slice(i, i + CHAR_ID_QUERY_CHUNK_SIZE);
        const placeholders = charChunk.map(() => "?").join(", ");
        const existingRowsRes = await db
          .prepare(
            `SELECT ${RATING_ROW_SELECT_COLUMNS}
             FROM matches
             WHERE my_cfn_id = ? AND phase_id = ? AND my_char_id IN (${placeholders})
             ORDER BY played_at ASC, replay_id ASC`,
          )
          .bind(group.myCfnId, group.phaseId, ...charChunk)
          .all<D1RatingRow>();

        for (const row of existingRowsRes.results) {
          existingDbRowsByReplayId.set(row.replay_id, row);
          const sk = `${row.my_cfn_id}:${row.my_char_id}:${row.phase_id}`;
          const bucket = existingMatchRowsByStream.get(sk);
          if (bucket !== undefined) {
            bucket.push(row);
          } else {
            existingMatchRowsByStream.set(sk, [row]);
          }
        }
      }
    }
  }

  for (const [streamKey] of activeStreamEntries) {
    const existingForStream = existingMatchRowsByStream.get(streamKey) ?? [];
    const streamMatches = sortMatchesChronologically([
      ...existingForStream.map(dbRatingRowToArchiveMatch),
      ...(newMatchesByStream.get(streamKey) ?? []),
    ]);

    if (streamMatches.length === 0) {
      continue;
    }

    const streamSnapshots = [
      ...(existingSnapshotsByStream.get(streamKey) ?? []),
      ...(newSnapshotsByStream.get(streamKey) ?? []),
    ];

    const computed = computeMatchRatings(streamMatches, {
      trackedCfnId,
      primaryCharId,
      ratingSnapshots: streamSnapshots,
    });

    for (let i = 0; i < streamMatches.length; i += 1) {
      computedByReplayId.set(streamMatches[i]!.replay_id, computed.ratings[i]!);
    }
    tailSettlements.push(...computed.tailSettlements);
  }

  // LP deltas are cumulative across phases per (my_cfn_id, my_char_id).
  const lpCharStreams = Array.from(charStreamsWithLp.values());
  if (lpCharStreams.length > 0) {
    const latestLpStmts = lpCharStreams.map((cs) =>
      db
        .prepare(
          `SELECT ${RATING_ROW_SELECT_COLUMNS}
           FROM matches
           WHERE my_cfn_id = ? AND my_char_id = ? AND rating_type = 'LP'
           ORDER BY played_at DESC, replay_id DESC
           LIMIT 1`,
        )
        .bind(cs.myCfnId, cs.myCharId),
    );
    const latestLpRows = await runBatchedFirstQueries<D1RatingRow>(db, latestLpStmts);

    for (let i = 0; i < lpCharStreams.length; i += 1) {
      const charStream = lpCharStreams[i]!;
      const latestLpRow = latestLpRows[i] ?? null;
      const incomingLpMatches = newMatches.filter(
        (m) =>
          m.my_cfn_id === charStream.myCfnId &&
          m.my_char_id === charStream.myCharId &&
          m.rating_type === "LP",
      );

      const earliestLp = findEarliestMatch(incomingLpMatches);
      const isLpAppendOnly =
        earliestLp === null || latestLpRow === null || isStrictlyAfter(earliestLp, latestLpRow);

      let existingLpRows: D1RatingRow[];
      if (isLpAppendOnly) {
        existingLpRows = latestLpRow !== null ? [latestLpRow] : [];
      } else {
        const lpRowsRes = await db
          .prepare(
            `SELECT ${RATING_ROW_SELECT_COLUMNS}
             FROM matches
             WHERE my_cfn_id = ? AND my_char_id = ? AND rating_type = 'LP'
             ORDER BY played_at ASC, replay_id ASC`,
          )
          .bind(charStream.myCfnId, charStream.myCharId)
          .all<D1RatingRow>();
        existingLpRows = lpRowsRes.results;
      }

      for (const row of existingLpRows) {
        existingDbRowsByReplayId.set(row.replay_id, row);
      }

      const combinedLp = sortMatchesChronologically([
        ...existingLpRows.map(dbRatingRowToArchiveMatch),
        ...incomingLpMatches,
      ]);

      const lpComputed = computeMatchRatings(combinedLp, {
        trackedCfnId,
        primaryCharId,
      });

      for (let j = 0; j < combinedLp.length; j += 1) {
        const replayId = combinedLp[j]!.replay_id;
        const lpDelta = lpComputed.ratings[j]!;
        const prev = computedByReplayId.get(replayId);
        if (prev) {
          computedByReplayId.set(replayId, {
            ...prev,
            myLpBefore: lpDelta.myLpBefore,
            myLpAfter: lpDelta.myLpAfter,
            lpDelta: lpDelta.lpDelta,
          });
        } else {
          computedByReplayId.set(replayId, lpDelta);
        }
      }
    }
  }

  // Build atomic D1 batch statements.
  const statements: D1PreparedStatementLike[] = [];

  const referencedPhaseIds = new Set<number>();
  for (const m of newMatches) referencedPhaseIds.add(m.phase_id);
  for (const s of newSnapshots) referencedPhaseIds.add(s.phase_id);
  for (const { snapshot } of newBattleStatsSnapshots) referencedPhaseIds.add(snapshot.phase_id);

  for (const phaseId of referencedPhaseIds) {
    const phase = phaseById.get(phaseId);
    if (phase) {
      statements.push(
        db
          .prepare(
            `INSERT INTO phases (phase_id, season, name, patch_version, starts_at, ends_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(phase_id) DO UPDATE SET
               season = excluded.season,
               name = excluded.name,
               patch_version = excluded.patch_version,
               starts_at = excluded.starts_at,
               ends_at = excluded.ends_at`,
          )
          .bind(
            phase.phaseId,
            phase.season,
            phase.name,
            phase.patchVersion,
            phase.startsAt,
            phase.endsAt,
          ),
      );
    }
  }

  for (const m of newMatches) {
    const delta = computedByReplayId.get(m.replay_id) ?? {
      myMrBefore: m.my_mr_reported,
      myMrAfter: null,
      mrDelta: null,
      myLpBefore: m.my_lp_reported,
      myLpAfter: null,
      lpDelta: null,
    };

    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO matches (
            replay_id, played_at, phase_id, my_cfn_id, my_char_id, my_control_type, my_side,
            result, rounds_won, rounds_lost, round_finishes, rating_type,
            my_mr_reported, my_mr_before, my_mr_after, mr_delta,
            my_lp_reported, my_lp_before, my_lp_after, lp_delta,
            my_rank_code, opp_cfn_id, opp_name_snapshot, opp_char_id, opp_control_type,
            opp_mr, opp_lp, opp_rank_code, raw_source, ingested_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          m.replay_id,
          m.played_at,
          m.phase_id,
          m.my_cfn_id,
          m.my_char_id,
          m.my_control_type,
          m.my_side,
          m.result,
          m.rounds_won,
          m.rounds_lost,
          m.round_finishes !== null ? JSON.stringify(m.round_finishes) : null,
          m.rating_type,
          m.my_mr_reported,
          delta.myMrBefore,
          delta.myMrAfter,
          delta.mrDelta,
          m.my_lp_reported,
          delta.myLpBefore,
          delta.myLpAfter,
          delta.lpDelta,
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
        ),
    );
  }

  for (const [replayId, existingRow] of existingDbRowsByReplayId.entries()) {
    const next = computedByReplayId.get(replayId);
    if (!next) {
      continue;
    }
    // Preserve existing cross-phase LP deltas when no new LP matches were ingested for this character.
    const hasIncomingLpForChar = charStreamsWithLp.has(
      `${existingRow.my_cfn_id}:${existingRow.my_char_id}`,
    );
    const nextLpBefore = hasIncomingLpForChar ? next.myLpBefore : existingRow.my_lp_before;
    const nextLpAfter = hasIncomingLpForChar ? next.myLpAfter : existingRow.my_lp_after;
    const nextLpDelta = hasIncomingLpForChar ? next.lpDelta : existingRow.lp_delta;

    const changed =
      existingRow.my_mr_before !== next.myMrBefore ||
      existingRow.my_mr_after !== next.myMrAfter ||
      existingRow.mr_delta !== next.mrDelta ||
      existingRow.my_lp_before !== nextLpBefore ||
      existingRow.my_lp_after !== nextLpAfter ||
      existingRow.lp_delta !== nextLpDelta;

    if (changed) {
      statements.push(
        db
          .prepare(
            `UPDATE matches
             SET my_mr_before = ?, my_mr_after = ?, mr_delta = ?,
                 my_lp_before = ?, my_lp_after = ?, lp_delta = ?
             WHERE replay_id = ?`,
          )
          .bind(
            next.myMrBefore,
            next.myMrAfter,
            next.mrDelta,
            nextLpBefore,
            nextLpAfter,
            nextLpDelta,
            replayId,
          ),
      );
    }
  }

  for (const s of newSnapshots) {
    statements.push(
      db
        .prepare(
          `INSERT INTO rating_snapshots (
            captured_at, phase_id, my_cfn_id, my_char_id,
            master_rating, master_rating_ranking, league_point, league_rank, season_id, raw_source
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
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
        ),
    );
  }

  for (const { snapshot, extraStatsJson } of newBattleStatsSnapshots) {
    statements.push(
      db
        .prepare(
          `INSERT INTO battle_stats_snapshots (
            captured_at, phase_id, my_cfn_id, season_id,
            corner_time_sec, cornered_time_sec,
            rank_match_play_count, casual_match_play_count,
            battle_hub_match_play_count, custom_room_match_play_count,
            extra_stats_json, raw_source
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          snapshot.captured_at,
          snapshot.phase_id,
          snapshot.my_cfn_id,
          snapshot.season_id ?? null,
          snapshot.corner_time_sec,
          snapshot.cornered_time_sec,
          snapshot.rank_match_play_count,
          snapshot.casual_match_play_count,
          snapshot.battle_hub_match_play_count,
          snapshot.custom_room_match_play_count,
          extraStatsJson,
          snapshot.raw_source,
        ),
    );
  }

  await executeSingleAtomicBatch(db, statements);

  const totalRow = await db
    .prepare("SELECT COALESCE(SUM(games), 0) AS c FROM match_char_stats")
    .first<{ c: number }>();

  return {
    status: "ok",
    receivedCount: parsed.receivedCount,
    normalizedCount: parsed.matches.length,
    skippedNonRanked: parsed.skippedNonRanked,
    skippedOtherPlayer: parsed.skippedOtherPlayer,
    insertedCount: newMatches.length,
    duplicateCount,
    archivedCount: newMatches.length,
    totalMatches: totalRow?.c ?? 0,
    sessionsCount: 0,
    setsCount: 0,
    snapshotsReceived: parsed.snapshots.length,
    snapshotsInserted: newSnapshots.length,
    snapshotsArchived: newSnapshots.length,
    battleStatsSnapshotsReceived: parsed.battleStatsSnapshots.length,
    battleStatsSnapshotsInserted: newBattleStatsSnapshots.length,
    tailSettlements,
  };
}
