import {
  ArchiveMatchSchema,
  DEFAULT_CFN_ID,
  DEFAULT_MAIN_CHAR,
  RatingSnapshotSchema,
  computeMatchRatings,
  extractPlaySnapshotFromPayload,
  normalizeBucklerPayload,
  normalizePlaySnapshot,
  sortMatchesChronologically,
  type ArchiveMatch,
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

const REPLAY_ID_QUERY_CHUNK_SIZE = 80;
const D1_BATCH_CHUNK_SIZE = 500;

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
    const record = payload as { archiveMatches?: unknown; ratingSnapshots?: unknown };
    if (!Array.isArray(record.archiveMatches)) {
      throw new IngestValidationError("archiveMatches must be an array");
    }
    const matches = record.archiveMatches.map((item, idx) => {
      try {
        return ArchiveMatchSchema.parse(item);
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
    });

    const rawSnapshots = record.ratingSnapshots ?? [];
    if (!Array.isArray(rawSnapshots)) {
      throw new IngestValidationError("ratingSnapshots must be an array");
    }
    const snapshots = rawSnapshots.map((item, idx) => {
      try {
        return RatingSnapshotSchema.parse(item);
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
    });

    return {
      receivedCount: matches.length,
      matches,
      snapshots,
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
    skippedNonRanked: normalized.skippedNonRanked,
    skippedOtherPlayer: normalized.skippedOtherPlayer,
  };
}

function dbMatchRowToArchiveMatch(row: D1MatchRow): ArchiveMatch {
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
    round_finishes: row.round_finishes ? (JSON.parse(row.round_finishes) as string[]) : null,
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
  };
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

async function executeBatched(
  db: D1DatabaseLike,
  statements: readonly D1PreparedStatementLike[],
): Promise<void> {
  for (let i = 0; i < statements.length; i += D1_BATCH_CHUNK_SIZE) {
    const chunk = statements.slice(i, i + D1_BATCH_CHUNK_SIZE);
    if (chunk.length > 0) {
      await db.batch(chunk);
    }
  }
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

  // Load existing snapshots & latest match timestamps per affected stream to deduplicate snapshots.
  const existingSnapshotsByStream = new Map<string, RatingSnapshot[]>();
  const latestMatchAtByStream = new Map<string, number>();

  for (const [streamKey, stream] of streamMap.entries()) {
    const [snapRes, maxMatchRow] = await Promise.all([
      db
        .prepare(
          `SELECT captured_at, phase_id, my_cfn_id, my_char_id, master_rating,
                  master_rating_ranking, league_point, league_rank, season_id, raw_source
           FROM rating_snapshots
           WHERE my_cfn_id = ? AND my_char_id = ? AND phase_id = ?
           ORDER BY captured_at ASC`,
        )
        .bind(stream.myCfnId, stream.myCharId, stream.phaseId)
        .all<D1SnapshotRow>(),
      db
        .prepare(
          `SELECT MAX(played_at) AS max_played_at
           FROM matches
           WHERE my_cfn_id = ? AND my_char_id = ? AND phase_id = ?`,
        )
        .bind(stream.myCfnId, stream.myCharId, stream.phaseId)
        .first<{ max_played_at: number | null }>(),
    ]);

    existingSnapshotsByStream.set(
      streamKey,
      snapRes.results.map(dbSnapshotRowToRatingSnapshot),
    );
    if (maxMatchRow?.max_played_at !== null && maxMatchRow?.max_played_at !== undefined) {
      latestMatchAtByStream.set(streamKey, maxMatchRow.max_played_at);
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

  if (newMatches.length === 0 && newSnapshots.length === 0) {
    const totalRow = await db
      .prepare("SELECT COUNT(*) AS c FROM matches")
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
  const existingDbRowsByReplayId = new Map<string, D1MatchRow>();
  const tailSettlements: TailSettlementDiagnostic[] = [];

  for (const [streamKey, stream] of streamMap.entries()) {
    const existingRowsRes = await db
      .prepare(
        `SELECT replay_id, played_at, phase_id, my_cfn_id, my_char_id, my_control_type, my_side,
                result, rounds_won, rounds_lost, round_finishes, rating_type,
                my_mr_reported, my_mr_before, my_mr_after, mr_delta,
                my_lp_reported, my_lp_before, my_lp_after, lp_delta,
                my_rank_code, opp_cfn_id, opp_name_snapshot, opp_char_id, opp_control_type,
                opp_mr, opp_lp, opp_rank_code, raw_source, ingested_at
         FROM matches
         WHERE my_cfn_id = ? AND my_char_id = ? AND phase_id = ?
         ORDER BY played_at ASC, replay_id ASC`,
      )
      .bind(stream.myCfnId, stream.myCharId, stream.phaseId)
      .all<D1MatchRow>();

    for (const row of existingRowsRes.results) {
      existingDbRowsByReplayId.set(row.replay_id, row);
    }

    const streamMatches = sortMatchesChronologically([
      ...existingRowsRes.results.map(dbMatchRowToArchiveMatch),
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
  for (const charStream of charStreamsWithLp.values()) {
    const lpRowsRes = await db
      .prepare(
        `SELECT replay_id, played_at, phase_id, my_cfn_id, my_char_id, my_control_type, my_side,
                result, rounds_won, rounds_lost, round_finishes, rating_type,
                my_mr_reported, my_mr_before, my_mr_after, mr_delta,
                my_lp_reported, my_lp_before, my_lp_after, lp_delta,
                my_rank_code, opp_cfn_id, opp_name_snapshot, opp_char_id, opp_control_type,
                opp_mr, opp_lp, opp_rank_code, raw_source, ingested_at
         FROM matches
         WHERE my_cfn_id = ? AND my_char_id = ? AND rating_type = 'LP'
         ORDER BY played_at ASC, replay_id ASC`,
      )
      .bind(charStream.myCfnId, charStream.myCharId)
      .all<D1MatchRow>();

    for (const row of lpRowsRes.results) {
      existingDbRowsByReplayId.set(row.replay_id, row);
    }

    const incomingLpMatches = newMatches.filter(
      (m) =>
        m.my_cfn_id === charStream.myCfnId &&
        m.my_char_id === charStream.myCharId &&
        m.rating_type === "LP",
    );

    const combinedLp = sortMatchesChronologically([
      ...lpRowsRes.results.map(dbMatchRowToArchiveMatch),
      ...incomingLpMatches,
    ]);

    const lpComputed = computeMatchRatings(combinedLp, {
      trackedCfnId,
      primaryCharId,
    });

    for (let i = 0; i < combinedLp.length; i += 1) {
      const replayId = combinedLp[i]!.replay_id;
      const lpDelta = lpComputed.ratings[i]!;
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

  // Build atomic D1 batch statements.
  const statements: D1PreparedStatementLike[] = [];

  const referencedPhaseIds = new Set<number>();
  for (const m of newMatches) referencedPhaseIds.add(m.phase_id);
  for (const s of newSnapshots) referencedPhaseIds.add(s.phase_id);

  for (const phaseId of referencedPhaseIds) {
    const phase = phaseById.get(phaseId);
    if (phase) {
      statements.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO phases (phase_id, season, name, patch_version, starts_at, ends_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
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
    const changed =
      existingRow.my_mr_before !== next.myMrBefore ||
      existingRow.my_mr_after !== next.myMrAfter ||
      existingRow.mr_delta !== next.mrDelta ||
      existingRow.my_lp_before !== next.myLpBefore ||
      existingRow.my_lp_after !== next.myLpAfter ||
      existingRow.lp_delta !== next.lpDelta;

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
            next.myLpBefore,
            next.myLpAfter,
            next.lpDelta,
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

  await executeBatched(db, statements);

  const totalRow = await db.prepare("SELECT COUNT(*) AS c FROM matches").first<{ c: number }>();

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
    tailSettlements,
  };
}
