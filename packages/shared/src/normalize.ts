import {
  BUCKLER_UNRANKED_LEAGUE_RANK,
  DEFAULT_CFN_ID,
  LEGEND_MAX_RANKING,
  MATCH_RESULT,
  MAX_RANK_CODE,
  MIN_RANK_CODE,
  RANK_CODE,
  RAW_SOURCES,
  controlTypeFromBucklerInput,
  isMasterRankCode,
  isSyntheticBucklerCharacterId,
  resolveCharacterSlug,
  resolveMasterRankCode,
  type MatchResult,
  type PlayerSide,
  type RankedControlType,
  type RawSource,
  type RoundFinishTag,
} from "./constants";
import { resolvePhaseForTimestamp, type PhaseDefinition } from "./phases";
import { parseRawBucklerBattleStats } from "./playStats";
import {
  BucklerRawMatchSchema,
  PlaySnapshotPayloadSchema,
  type ArchiveMatch,
  type BattleStatsSnapshot,
  type BucklerPlayerInfo,
  type BucklerRawMatch,
  type PlaySnapshotPayload,
  type RatingSnapshot,
} from "./schemas";

interface ZodIssueLike {
  path: Array<string | number>;
  message: string;
}

function formatValidationError(error: unknown): string {
  if (
    error !== null &&
    typeof error === "object" &&
    "issues" in error &&
    Array.isArray(error.issues)
  ) {
    const issues = error.issues as ZodIssueLike[];
    return issues.map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`).join("; ");
  }
  return error instanceof Error ? error.message : String(error);
}

const CHAR_SLUG_RE = /^[a-z0-9_-]+$/;
const RAW_SOURCE_SET: ReadonlySet<string> = new Set(RAW_SOURCES);

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isRankCodeInRange(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_RANK_CODE &&
    value <= MAX_RANK_CODE
  );
}

function validationError(prefix: string, path: string, message: string): NormalizationError {
  return new NormalizationError("schema_validation", `${prefix}: ${path}: ${message}`);
}

/** Buckler `replay_battle_type` integer for Ranked Matches. */
export const BUCKLER_RANKED_BATTLE_TYPE = 1 as const;

/** Maps Buckler `round_results` integer codes to canonical `RoundFinishTag` values. */
export const BUCKLER_ROUND_RESULT_TO_FINISH: Readonly<Record<number, RoundFinishTag>> = {
  1: "KO",
  2: "CHIP",
  3: "TO",
  4: "DRAW",
  5: "OD",
  6: "SA3",
  7: "CA",
  8: "P",
};

/** Discriminated error codes thrown during Buckler payload normalization. */
export type NormalizationErrorCode =
  | "non_ranked"
  | "player_not_found"
  | "invalid_control_type"
  | "invalid_round_results"
  | "unknown_phase"
  | "invalid_payload"
  | "schema_validation";

/** Typed error thrown when a Buckler raw match or payload fails normalization. */
export class NormalizationError extends Error {
  readonly code: NormalizationErrorCode;

  constructor(code: NormalizationErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NormalizationError";
    this.code = code;
  }
}

/** Decoded match result, round counts, and formatted `round_finishes` array. */
export interface DecodedRoundResults {
  result: MatchResult;
  roundsWon: number;
  roundsLost: number;
  roundFinishes: string[] | null;
}

/** Decodes `player1_info.round_results` and `player2_info.round_results` from Buckler perspective. */
export function decodeRoundResults(
  myRounds: readonly number[],
  oppRounds: readonly number[],
): DecodedRoundResults {
  const totalRounds = Math.max(myRounds.length, oppRounds.length);
  if (totalRounds === 0) {
    return {
      result: MATCH_RESULT.DRAW,
      roundsWon: 0,
      roundsLost: 0,
      roundFinishes: null,
    };
  }

  let roundsWon = 0;
  let roundsLost = 0;
  const finishes: string[] = [];

  for (let i = 0; i < totalRounds; i += 1) {
    const myCode = myRounds[i] ?? 0;
    const oppCode = oppRounds[i] ?? 0;

    if (myCode === 4 || oppCode === 4 || (myCode === 0 && oppCode === 0)) {
      finishes.push("D:DRAW");
      continue;
    }

    if (myCode > 0 && oppCode === 0) {
      roundsWon += 1;
      const tag = BUCKLER_ROUND_RESULT_TO_FINISH[myCode] ?? "KO";
      finishes.push(`W:${tag}`);
      continue;
    }

    if (oppCode > 0 && myCode === 0) {
      roundsLost += 1;
      const tag = BUCKLER_ROUND_RESULT_TO_FINISH[oppCode] ?? "KO";
      finishes.push(`L:${tag}`);
      continue;
    }

    throw new NormalizationError(
      "invalid_round_results",
      `Contradictory round_results at round ${i + 1}: myCode=${myCode}, oppCode=${oppCode}`,
    );
  }

  let result: MatchResult = MATCH_RESULT.DRAW;
  if (roundsWon > roundsLost) {
    result = MATCH_RESULT.WIN;
  } else if (roundsLost > roundsWon) {
    result = MATCH_RESULT.LOSS;
  }

  return {
    result,
    roundsWon,
    roundsLost,
    roundFinishes: finishes.length > 0 && finishes.length <= 7 ? finishes : null,
  };
}

/** Options controlling `normalizeBucklerMatch` and `normalizeBucklerPayload`. */
export interface NormalizeBucklerMatchOptions {
  phases: readonly PhaseDefinition[];
  trackedCfnId?: number;
  rawSource?: RawSource;
  ingestedAt?: number;
}

function resolveMyAndOppInfo(
  raw: BucklerRawMatch,
  trackedCfnId: number,
): { mySide: PlayerSide; myInfo: BucklerPlayerInfo; oppInfo: BucklerPlayerInfo } {
  if (raw.player1_info.player.short_id === trackedCfnId) {
    return {
      mySide: 1,
      myInfo: raw.player1_info,
      oppInfo: raw.player2_info,
    };
  }
  if (raw.player2_info.player.short_id === trackedCfnId) {
    return {
      mySide: 2,
      myInfo: raw.player2_info,
      oppInfo: raw.player1_info,
    };
  }
  throw new NormalizationError(
    "player_not_found",
    `Match ${raw.replay_id} does not include tracked CFN ID ${trackedCfnId}`,
  );
}

/**
 * Normalizes a single raw Buckler battlelog match into a canonical, strictly validated
 * `ArchiveMatch` record ready for SQLite/D1 and `data/archive/phase_XX.jsonl`.
 */
export function normalizeBucklerMatch(
  rawInput: unknown,
  options: NormalizeBucklerMatchOptions,
): ArchiveMatch {
  let raw: BucklerRawMatch;
  try {
    raw = BucklerRawMatchSchema.parse(rawInput);
  } catch (error) {
    const message = formatValidationError(error);
    throw new NormalizationError("schema_validation", `Invalid Buckler match: ${message}`, {
      cause: error,
    });
  }

  if (
    raw.replay_battle_type !== undefined &&
    raw.replay_battle_type !== BUCKLER_RANKED_BATTLE_TYPE
  ) {
    throw new NormalizationError(
      "non_ranked",
      `Match ${raw.replay_id} has replay_battle_type=${raw.replay_battle_type} (expected ${BUCKLER_RANKED_BATTLE_TYPE})`,
    );
  }

  const trackedCfnId = options.trackedCfnId ?? DEFAULT_CFN_ID;
  const rawSource = options.rawSource ?? "buckler-ext";
  const ingestedAt = options.ingestedAt ?? Math.floor(Date.now() / 1000);

  const { mySide, myInfo, oppInfo } = resolveMyAndOppInfo(raw, trackedCfnId);

  const phase = resolvePhaseForTimestamp(options.phases, raw.uploaded_at);
  if (phase === null) {
    throw new NormalizationError(
      "unknown_phase",
      `Match ${raw.replay_id} timestamp ${raw.uploaded_at} does not fall within any configured phase`,
    );
  }

  const myControl = controlTypeFromBucklerInput(myInfo.battle_input_type);
  if (myControl !== "classic" && myControl !== "modern") {
    throw new NormalizationError(
      "invalid_control_type",
      `Match ${raw.replay_id} has unsupported ranked my_control_type=${String(myControl)} (input=${myInfo.battle_input_type})`,
    );
  }
  const myControlType: RankedControlType = myControl;

  const oppControlType = controlTypeFromBucklerInput(oppInfo.battle_input_type);
  if (oppControlType === null) {
    throw new NormalizationError(
      "invalid_control_type",
      `Match ${raw.replay_id} has unknown opp battle_input_type=${oppInfo.battle_input_type}`,
    );
  }

  const myCharId = resolveCharacterSlug(myInfo.character_id, myInfo.character_tool_name);
  const oppCharId = resolveCharacterSlug(oppInfo.character_id, oppInfo.character_tool_name);

  const { result, roundsWon, roundsLost, roundFinishes } = decodeRoundResults(
    myInfo.round_results,
    oppInfo.round_results,
  );

  const isMaster = myInfo.master_rating > 0;
  const myIsLegend = (myInfo.master_rating_ranking ?? 0) > 0;
  const ratingType = isMaster ? "MR" : "LP";
  const myMrReported = isMaster ? myInfo.master_rating : null;
  const myLpReported = isMaster
    ? myInfo.league_point > 0
      ? myInfo.league_point
      : null
    : myInfo.league_point;
  const myRankCode = isMaster
    ? myInfo.league_rank != null && isMasterRankCode(myInfo.league_rank)
      ? myInfo.league_rank
      : resolveMasterRankCode(myInfo.master_rating, myIsLegend)
    : (myInfo.league_rank ?? RANK_CODE.UNRANKED);

  const oppMr = oppInfo.master_rating > 0 ? oppInfo.master_rating : null;
  const oppLp = oppInfo.league_point > 0 || oppMr === null ? oppInfo.league_point : null;
  const oppIsLegend = (oppInfo.master_rating_ranking ?? 0) > 0;
  const oppRankCode =
    oppInfo.league_rank ?? (oppMr !== null ? resolveMasterRankCode(oppMr, oppIsLegend) : null);

  const oppName = oppInfo.player.fighter_id;
  if (oppName.length > 64) {
    throw validationError(
      `Normalized match ${raw.replay_id} failed ArchiveMatchSchema validation`,
      "opp_name",
      "expected length <= 64",
    );
  }
  if (roundsWon < 0 || roundsWon > 5 || roundsLost < 0 || roundsLost > 5) {
    throw validationError(
      `Normalized match ${raw.replay_id} failed ArchiveMatchSchema validation`,
      "rounds",
      "expected rounds_won and rounds_lost in [0, 5]",
    );
  }
  if (!isPositiveInt(trackedCfnId)) {
    throw validationError(
      `Normalized match ${raw.replay_id} failed ArchiveMatchSchema validation`,
      "my_cfn_id",
      "expected positive integer",
    );
  }
  if (!isNonNegativeInt(phase.phaseId)) {
    throw validationError(
      `Normalized match ${raw.replay_id} failed ArchiveMatchSchema validation`,
      "phase_id",
      "expected non-negative integer",
    );
  }
  if (!isNonNegativeInt(ingestedAt)) {
    throw validationError(
      `Normalized match ${raw.replay_id} failed ArchiveMatchSchema validation`,
      "ingested_at",
      "expected non-negative integer",
    );
  }
  if (!RAW_SOURCE_SET.has(rawSource)) {
    throw validationError(
      `Normalized match ${raw.replay_id} failed ArchiveMatchSchema validation`,
      "raw_source",
      "invalid raw_source",
    );
  }
  if (!isRankCodeInRange(myRankCode)) {
    throw validationError(
      `Normalized match ${raw.replay_id} failed ArchiveMatchSchema validation`,
      "my_rank_code",
      `expected integer in [${MIN_RANK_CODE}, ${MAX_RANK_CODE}]`,
    );
  }
  if (oppRankCode !== null && !isRankCodeInRange(oppRankCode)) {
    throw validationError(
      `Normalized match ${raw.replay_id} failed ArchiveMatchSchema validation`,
      "opp_rank_code",
      `expected integer in [${MIN_RANK_CODE}, ${MAX_RANK_CODE}] or null`,
    );
  }
  if (!CHAR_SLUG_RE.test(myCharId) || !CHAR_SLUG_RE.test(oppCharId)) {
    throw validationError(
      `Normalized match ${raw.replay_id} failed ArchiveMatchSchema validation`,
      "char_id",
      "expected slug matching /^[a-z0-9_-]+$/",
    );
  }
  if (ratingType === "MR" && (myMrReported === null || myMrReported <= 0)) {
    throw validationError(
      `Normalized match ${raw.replay_id} failed ArchiveMatchSchema validation`,
      "my_mr_reported",
      "my_mr_reported must be a positive integer when rating_type is MR",
    );
  }

  return {
    v: 1,
    replay_id: raw.replay_id,
    played_at: raw.uploaded_at,
    phase_id: phase.phaseId,
    my_cfn_id: trackedCfnId,
    my_char_id: myCharId,
    my_control_type: myControlType,
    my_side: mySide,
    result,
    rounds_won: roundsWon,
    rounds_lost: roundsLost,
    round_finishes: roundFinishes,
    rating_type: ratingType,
    my_mr_reported: myMrReported,
    my_lp_reported: myLpReported,
    my_rank_code: myRankCode,
    opp_cfn_id: oppInfo.player.short_id,
    opp_name: oppName,
    opp_char_id: oppCharId,
    opp_control_type: oppControlType,
    opp_mr: oppMr,
    opp_lp: oppLp,
    opp_rank_code: oppRankCode,
    raw_source: rawSource,
    ingested_at: ingestedAt,
  };
}

/**
 * Extracts raw Buckler match entries from any supported capture shape:
 * - Direct array `[...]`
 * - Extension batch object `{ matches: [...] }`
 * - Next.js `_next/data` JSON `{ pageProps: { replay_list: [...] } }`
 * - Full `__NEXT_DATA__` dump `{ props: { pageProps: { replay_list: [...] } } }`
 */
export function extractBucklerRawMatches(payload: unknown): unknown[] {
  if (Array.isArray(payload)) {
    return payload;
  }

  if (typeof payload === "object" && payload !== null) {
    const record = payload as Record<string, unknown>;
    if (Array.isArray(record.matches)) {
      return record.matches;
    }

    const pageProps = record.pageProps;
    if (typeof pageProps === "object" && pageProps !== null) {
      const replayList = (pageProps as Record<string, unknown>).replay_list;
      if (Array.isArray(replayList)) {
        return replayList;
      }
    }

    const props = record.props;
    if (typeof props === "object" && props !== null) {
      const nestedPageProps = (props as Record<string, unknown>).pageProps;
      if (typeof nestedPageProps === "object" && nestedPageProps !== null) {
        const replayList = (nestedPageProps as Record<string, unknown>).replay_list;
        if (Array.isArray(replayList)) {
          return replayList;
        }
      }
    }
  }

  throw new NormalizationError(
    "invalid_payload",
    "Expected an array of matches, { matches: [...] }, or Buckler pageProps.replay_list payload",
  );
}

/** Structured per-item normalization error inside a batch payload. */
export interface NormalizationItemError {
  index: number;
  replayId?: string;
  code: NormalizationErrorCode | "unexpected";
  message: string;
}

/** Result of normalizing a full Buckler payload batch. */
export interface NormalizePayloadResult {
  receivedCount: number;
  matches: ArchiveMatch[];
  skippedNonRanked: number;
  skippedOtherPlayer: number;
  errors: NormalizationItemError[];
}

/**
 * Extracts and normalizes all matches from a Buckler capture payload, separating expected
 * skips (non-ranked matches, matches not involving `trackedCfnId`) from validation errors.
 */
export function normalizeBucklerPayload(
  payload: unknown,
  options: NormalizeBucklerMatchOptions,
): NormalizePayloadResult {
  const rawItems = extractBucklerRawMatches(payload);
  const matches: ArchiveMatch[] = [];
  const errors: NormalizationItemError[] = [];
  let skippedNonRanked = 0;
  let skippedOtherPlayer = 0;

  for (let i = 0; i < rawItems.length; i += 1) {
    const item = rawItems[i];
    const replayId =
      typeof item === "object" &&
      item !== null &&
      typeof (item as Record<string, unknown>).replay_id === "string"
        ? ((item as Record<string, unknown>).replay_id as string)
        : undefined;

    try {
      const normalized = normalizeBucklerMatch(item, options);
      matches.push(normalized);
    } catch (error) {
      if (error instanceof NormalizationError) {
        if (error.code === "non_ranked") {
          skippedNonRanked += 1;
          continue;
        }
        if (error.code === "player_not_found") {
          skippedOtherPlayer += 1;
          continue;
        }
        errors.push({
          index: i,
          ...(replayId !== undefined ? { replayId } : {}),
          code: error.code,
          message: error.message,
        });
      } else {
        errors.push({
          index: i,
          ...(replayId !== undefined ? { replayId } : {}),
          code: "unexpected",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  return {
    receivedCount: rawItems.length,
    matches,
    skippedNonRanked,
    skippedOtherPlayer,
    errors,
  };
}

/** Options controlling `normalizePlaySnapshot`. */
export interface NormalizePlaySnapshotOptions {
  phases: readonly PhaseDefinition[];
  trackedCfnId?: number;
  defaultCapturedAt?: number;
}

/** Result of normalizing a Buckler `/play` per-character rating snapshot. */
export interface NormalizePlaySnapshotResult {
  snapshots: RatingSnapshot[];
  skippedUnranked: number;
  skippedSynthetic: number;
  battleStatsSnapshot: BattleStatsSnapshot | null;
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseCapturedAtSeconds(value: number | string | undefined, fallbackSec: number): number {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0) {
      throw new NormalizationError(
        "schema_validation",
        `Invalid capturedAt unix timestamp: ${value}`,
      );
    }
    return value;
  }
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms) || ms < 0) {
      throw new NormalizationError(
        "schema_validation",
        `Invalid capturedAt ISO timestamp: ${value}`,
      );
    }
    return Math.floor(ms / 1000);
  }
  return fallbackSec;
}

/**
 * Extracts a normalized or raw Buckler `/play` snapshot from:
 * - Capture batch `{ playSnapshot: { ... } }`
 * - Direct `{ capturedAt, characters: [...] }`
 * - Next.js `_next/data/.../play.json` `{ pageProps: { play: { character_league_infos, ... } } }`
 * - Full `__NEXT_DATA__` `{ props: { pageProps: { play: { character_league_infos, ... } } } }`
 */
export function extractPlaySnapshotFromPayload(payload: unknown): unknown {
  const root = asPlainObject(payload);
  if (root === null) {
    return null;
  }

  if (root.playSnapshot !== undefined && root.playSnapshot !== null) {
    return root.playSnapshot;
  }

  if (Array.isArray(root.characters)) {
    return root;
  }

  const pageProps =
    asPlainObject(root.pageProps) ?? asPlainObject(asPlainObject(root.props)?.pageProps);
  if (pageProps !== null) {
    const play = asPlainObject(pageProps.play);
    if (play !== null && Array.isArray(play.character_league_infos)) {
      const rawSid = pageProps.sid;
      const numericSid = typeof rawSid === "string" ? Number(rawSid) : rawSid;
      const cfnId =
        typeof numericSid === "number" && Number.isInteger(numericSid) && numericSid > 0
          ? numericSid
          : undefined;
      const seasonId =
        typeof play.current_season_id === "number" && Number.isInteger(play.current_season_id)
          ? play.current_season_id
          : undefined;
      const capturedAt =
        typeof root.capturedAt === "number" || typeof root.capturedAt === "string"
          ? root.capturedAt
          : undefined;
      const battleStats = parseRawBucklerBattleStats(play.battle_stats);

      return {
        ...(capturedAt !== undefined ? { capturedAt } : {}),
        ...(cfnId !== undefined ? { cfnId } : {}),
        ...(seasonId !== undefined ? { seasonId } : {}),
        characters: play.character_league_infos,
        ...(battleStats !== null ? { battleStats } : {}),
      };
    }
  }

  return null;
}

/**
 * Normalizes a Buckler `/play` per-character league snapshot into canonical `RatingSnapshot[]`
 * records, filtering out synthetic roster entries (`253`/`254`), unranked sentinels
 * (`league_point: -1`, `league_rank: 39`, `master_rating: 0`), and enforcing Legend (`1..500`)
 * ranking semantics.
 */
export function normalizePlaySnapshot(
  rawInput: unknown,
  options: NormalizePlaySnapshotOptions,
): NormalizePlaySnapshotResult {
  let parsed: PlaySnapshotPayload;
  try {
    parsed = PlaySnapshotPayloadSchema.parse(rawInput);
  } catch (error) {
    const message = formatValidationError(error);
    throw new NormalizationError("schema_validation", `Invalid playSnapshot: ${message}`, {
      cause: error,
    });
  }

  const fallbackSec = options.defaultCapturedAt ?? Math.floor(Date.now() / 1000);
  const capturedAt = parseCapturedAtSeconds(parsed.capturedAt, fallbackSec);
  const phase = resolvePhaseForTimestamp(options.phases, capturedAt);
  if (phase === null) {
    throw new NormalizationError(
      "unknown_phase",
      `Play snapshot timestamp ${capturedAt} does not fall within any configured phase`,
    );
  }

  const myCfnId = parsed.cfnId ?? options.trackedCfnId ?? DEFAULT_CFN_ID;
  if (!isPositiveInt(myCfnId)) {
    throw validationError("Invalid playSnapshot", "cfnId", "expected positive integer");
  }
  if (!isNonNegativeInt(phase.phaseId)) {
    throw validationError("Invalid playSnapshot", "phase_id", "expected non-negative integer");
  }
  const snapshots: RatingSnapshot[] = [];
  let skippedUnranked = 0;
  let skippedSynthetic = 0;

  for (const item of parsed.characters) {
    if (isSyntheticBucklerCharacterId(item.character_id)) {
      skippedSynthetic += 1;
      continue;
    }

    const info = item.league_info;
    if (info.master_rating <= 0 && info.league_point < 0) {
      skippedUnranked += 1;
      continue;
    }

    const myCharId = resolveCharacterSlug(item.character_id, item.character_tool_name);
    if (!CHAR_SLUG_RE.test(myCharId)) {
      throw validationError(
        "Invalid playSnapshot",
        "my_char_id",
        "expected slug matching /^[a-z0-9_-]+$/",
      );
    }
    const ranking = info.master_rating_ranking ?? 0;
    const isLegend =
      (ranking > 0 && ranking <= LEGEND_MAX_RANKING) || info.master_league === RANK_CODE.LEGEND;

    let leagueRank: number;
    if (info.master_rating > 0) {
      if (isLegend) {
        leagueRank = RANK_CODE.LEGEND;
      } else if (info.master_league !== undefined && isMasterRankCode(info.master_league)) {
        leagueRank = info.master_league;
      } else {
        leagueRank = resolveMasterRankCode(info.master_rating, false);
      }
    } else {
      leagueRank =
        info.league_rank === BUCKLER_UNRANKED_LEAGUE_RANK ? RANK_CODE.UNRANKED : info.league_rank;
    }

    if (!isRankCodeInRange(leagueRank)) {
      throw validationError(
        "Invalid playSnapshot",
        "league_rank",
        `expected integer in [${MIN_RANK_CODE}, ${MAX_RANK_CODE}]`,
      );
    }

    const leaguePoint = info.league_point >= 0 ? info.league_point : null;

    snapshots.push({
      v: 1,
      captured_at: capturedAt,
      phase_id: phase.phaseId,
      my_cfn_id: myCfnId,
      my_char_id: myCharId,
      master_rating: info.master_rating,
      master_rating_ranking: ranking,
      league_point: leaguePoint,
      league_rank: leagueRank,
      ...(parsed.seasonId !== undefined && parsed.seasonId !== null
        ? { season_id: parsed.seasonId }
        : {}),
      raw_source: "buckler-play",
    });
  }

  const battleStatsSnapshot: BattleStatsSnapshot | null =
    parsed.battleStats !== undefined
      ? {
          v: 1,
          captured_at: capturedAt,
          phase_id: phase.phaseId,
          my_cfn_id: myCfnId,
          ...(parsed.seasonId !== undefined && parsed.seasonId !== null
            ? { season_id: parsed.seasonId }
            : {}),
          corner_time_sec: parsed.battleStats.corner_time_sec,
          cornered_time_sec: parsed.battleStats.cornered_time_sec,
          rank_match_play_count: parsed.battleStats.rank_match_play_count,
          casual_match_play_count: parsed.battleStats.casual_match_play_count,
          battle_hub_match_play_count: parsed.battleStats.battle_hub_match_play_count,
          custom_room_match_play_count: parsed.battleStats.custom_room_match_play_count,
          extra: parsed.battleStats.extra,
          raw_source: "buckler-play",
        }
      : null;

  return {
    snapshots,
    skippedUnranked,
    skippedSynthetic,
    battleStatsSnapshot,
  };
}
