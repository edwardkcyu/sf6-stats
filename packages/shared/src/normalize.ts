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
import {
  BATTLE_STATS_EXTRA_KEYS,
  parseRawBucklerBattleStats,
  type BattleStatsExtra,
  type BattleStatsPayload,
} from "./playStats";
import type {
  ArchiveMatch,
  BattleStatsSnapshot,
  BucklerPlayerInfo,
  BucklerRawMatch,
  PlayCharacterLeague,
  PlayLeagueInfo,
  PlaySnapshotPayload,
  RatingSnapshot,
} from "./schemas";

const CHAR_SLUG_RE = /^[a-z0-9_-]+$/;
const RAW_SOURCE_SET: ReadonlySet<string> = new Set(RAW_SOURCES);
const BATTLE_STATS_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "corner_time_sec",
  "cornered_time_sec",
  "rank_match_play_count",
  "casual_match_play_count",
  "battle_hub_match_play_count",
  "custom_room_match_play_count",
  "extra",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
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

function parseBucklerPlayerInfo(raw: unknown, prefix: string, path: string): BucklerPlayerInfo {
  if (!isPlainRecord(raw)) {
    throw validationError(prefix, path, "expected object");
  }

  const player = raw.player;
  if (!isPlainRecord(player)) {
    throw validationError(prefix, `${path}.player`, "expected object");
  }
  const shortId = player.short_id;
  if (!isPositiveInt(shortId)) {
    throw validationError(prefix, `${path}.player.short_id`, "expected positive integer");
  }
  const fighterId = player.fighter_id;
  if (typeof fighterId !== "string" || fighterId.length < 1) {
    throw validationError(prefix, `${path}.player.fighter_id`, "expected non-empty string");
  }

  const characterId = raw.character_id;
  if (!isPositiveInt(characterId)) {
    throw validationError(prefix, `${path}.character_id`, "expected positive integer");
  }

  const characterName = raw.character_name;
  if (characterName !== undefined && characterName !== null && typeof characterName !== "string") {
    throw validationError(prefix, `${path}.character_name`, "expected string, null, or undefined");
  }

  const characterToolName = raw.character_tool_name;
  if (
    characterToolName !== undefined &&
    characterToolName !== null &&
    (typeof characterToolName !== "string" || characterToolName.length < 1)
  ) {
    throw validationError(
      prefix,
      `${path}.character_tool_name`,
      "expected non-empty string, null, or undefined",
    );
  }

  const battleInputType = raw.battle_input_type;
  if (battleInputType !== 0 && battleInputType !== 1 && battleInputType !== 2) {
    throw validationError(prefix, `${path}.battle_input_type`, "expected 0, 1, or 2");
  }

  const masterRating = raw.master_rating;
  if (!isNonNegativeInt(masterRating)) {
    throw validationError(prefix, `${path}.master_rating`, "expected non-negative integer");
  }

  const masterRatingRanking = raw.master_rating_ranking;
  if (
    masterRatingRanking !== undefined &&
    masterRatingRanking !== null &&
    !isNonNegativeInt(masterRatingRanking)
  ) {
    throw validationError(
      prefix,
      `${path}.master_rating_ranking`,
      "expected non-negative integer, null, or undefined",
    );
  }

  const leaguePoint = raw.league_point;
  if (!isNonNegativeInt(leaguePoint)) {
    throw validationError(prefix, `${path}.league_point`, "expected non-negative integer");
  }

  const leagueRank = raw.league_rank;
  if (leagueRank !== undefined && leagueRank !== null && !isRankCodeInRange(leagueRank)) {
    throw validationError(
      prefix,
      `${path}.league_rank`,
      `expected integer in [${MIN_RANK_CODE}, ${MAX_RANK_CODE}], null, or undefined`,
    );
  }

  const roundResults = raw.round_results;
  if (!Array.isArray(roundResults)) {
    throw validationError(prefix, `${path}.round_results`, "expected array");
  }
  const validatedRounds: number[] = new Array<number>(roundResults.length);
  for (let i = 0; i < roundResults.length; i += 1) {
    const code: unknown = roundResults[i];
    if (!isNonNegativeInt(code)) {
      throw validationError(prefix, `${path}.round_results.${i}`, "expected non-negative integer");
    }
    validatedRounds[i] = code;
  }

  const parsed: BucklerPlayerInfo = {
    player: {
      short_id: shortId,
      fighter_id: fighterId,
    },
    character_id: characterId,
    battle_input_type: battleInputType,
    master_rating: masterRating,
    league_point: leaguePoint,
    round_results: validatedRounds,
  };
  if (characterName !== undefined) {
    parsed.character_name = characterName;
  }
  if (characterToolName !== undefined) {
    parsed.character_tool_name = characterToolName;
  }
  if (masterRatingRanking !== undefined) {
    parsed.master_rating_ranking = masterRatingRanking;
  }
  if (leagueRank !== undefined) {
    parsed.league_rank = leagueRank;
  }
  return parsed;
}

function parseBucklerRawMatch(input: unknown): BucklerRawMatch {
  const prefix = "Invalid Buckler match";
  if (!isPlainRecord(input)) {
    throw validationError(prefix, "root", "expected object");
  }

  const rawReplayId = input.replay_id;
  if (typeof rawReplayId !== "string") {
    throw validationError(prefix, "replay_id", "expected string");
  }
  const replayId = rawReplayId.trim();
  if (replayId.length < 1 || replayId.length > 64) {
    throw validationError(prefix, "replay_id", "expected trimmed length between 1 and 64");
  }

  const replayBattleType = input.replay_battle_type;
  if (
    replayBattleType !== undefined &&
    (typeof replayBattleType !== "number" || !Number.isInteger(replayBattleType))
  ) {
    throw validationError(prefix, "replay_battle_type", "expected integer or undefined");
  }

  const uploadedAt = input.uploaded_at;
  if (!isPositiveInt(uploadedAt)) {
    throw validationError(prefix, "uploaded_at", "expected positive integer");
  }

  const player1Info = parseBucklerPlayerInfo(input.player1_info, prefix, "player1_info");
  const player2Info = parseBucklerPlayerInfo(input.player2_info, prefix, "player2_info");

  if (player1Info.player.short_id === player2Info.player.short_id) {
    throw validationError(
      prefix,
      "player2_info.player.short_id",
      "player1_info and player2_info must have distinct short_id values",
    );
  }

  const parsed: BucklerRawMatch = {
    replay_id: replayId,
    uploaded_at: uploadedAt,
    player1_info: player1Info,
    player2_info: player2Info,
  };
  if (replayBattleType !== undefined) {
    parsed.replay_battle_type = replayBattleType;
  }
  return parsed;
}

function parseBattleStatsPayloadStrict(raw: unknown, prefix: string): BattleStatsPayload {
  if (!isPlainRecord(raw)) {
    throw validationError(prefix, "battleStats", "expected object");
  }

  for (const key of Object.keys(raw)) {
    if (!BATTLE_STATS_ALLOWED_KEYS.has(key)) {
      throw validationError(prefix, `battleStats.${key}`, "unrecognized key");
    }
  }

  const cornerTimeSec = raw.corner_time_sec;
  if (!isNonNegativeFinite(cornerTimeSec)) {
    throw validationError(
      prefix,
      "battleStats.corner_time_sec",
      "expected non-negative finite number",
    );
  }

  const corneredTimeSec = raw.cornered_time_sec;
  if (!isNonNegativeFinite(corneredTimeSec)) {
    throw validationError(
      prefix,
      "battleStats.cornered_time_sec",
      "expected non-negative finite number",
    );
  }

  const rankMatchPlayCount = raw.rank_match_play_count;
  if (!isNonNegativeInt(rankMatchPlayCount)) {
    throw validationError(
      prefix,
      "battleStats.rank_match_play_count",
      "expected non-negative integer",
    );
  }

  const casualMatchPlayCount = raw.casual_match_play_count;
  if (!isNonNegativeInt(casualMatchPlayCount)) {
    throw validationError(
      prefix,
      "battleStats.casual_match_play_count",
      "expected non-negative integer",
    );
  }

  const battleHubMatchPlayCount = raw.battle_hub_match_play_count;
  if (!isNonNegativeInt(battleHubMatchPlayCount)) {
    throw validationError(
      prefix,
      "battleStats.battle_hub_match_play_count",
      "expected non-negative integer",
    );
  }

  const customRoomMatchPlayCount = raw.custom_room_match_play_count;
  if (!isNonNegativeInt(customRoomMatchPlayCount)) {
    throw validationError(
      prefix,
      "battleStats.custom_room_match_play_count",
      "expected non-negative integer",
    );
  }

  const rawExtra = raw.extra;
  if (!isPlainRecord(rawExtra)) {
    throw validationError(prefix, "battleStats.extra", "expected object");
  }
  const extraKeys = Object.keys(rawExtra);
  if (extraKeys.length !== BATTLE_STATS_EXTRA_KEYS.length) {
    throw validationError(
      prefix,
      "battleStats.extra",
      `expected exactly ${BATTLE_STATS_EXTRA_KEYS.length} keys`,
    );
  }
  const extra = {} as BattleStatsExtra;
  for (const key of BATTLE_STATS_EXTRA_KEYS) {
    if (!Object.hasOwn(rawExtra, key)) {
      throw validationError(prefix, `battleStats.extra.${key}`, "missing required key");
    }
    const val = rawExtra[key];
    if (!isNonNegativeFinite(val)) {
      throw validationError(
        prefix,
        `battleStats.extra.${key}`,
        "expected non-negative finite number",
      );
    }
    extra[key] = val;
  }

  return {
    corner_time_sec: cornerTimeSec,
    cornered_time_sec: corneredTimeSec,
    rank_match_play_count: rankMatchPlayCount,
    casual_match_play_count: casualMatchPlayCount,
    battle_hub_match_play_count: battleHubMatchPlayCount,
    custom_room_match_play_count: customRoomMatchPlayCount,
    extra,
  };
}

function parsePlaySnapshotPayload(input: unknown): PlaySnapshotPayload {
  const prefix = "Invalid playSnapshot";
  if (!isPlainRecord(input)) {
    throw validationError(prefix, "root", "expected object");
  }

  const capturedAt = input.capturedAt;
  if (!(
    isNonNegativeInt(capturedAt) ||
    (typeof capturedAt === "string" && capturedAt.length >= 1)
  )) {
    throw validationError(
      prefix,
      "capturedAt",
      "expected non-negative integer or non-empty string",
    );
  }

  const cfnId = input.cfnId;
  if (cfnId !== undefined && !isPositiveInt(cfnId)) {
    throw validationError(prefix, "cfnId", "expected positive integer or undefined");
  }

  const seasonId = input.seasonId;
  if (seasonId !== undefined && seasonId !== null && !isNonNegativeInt(seasonId)) {
    throw validationError(prefix, "seasonId", "expected non-negative integer, null, or undefined");
  }

  const rawCharacters = input.characters;
  if (!Array.isArray(rawCharacters)) {
    throw validationError(prefix, "characters", "expected array");
  }
  const characters: PlayCharacterLeague[] = new Array<PlayCharacterLeague>(rawCharacters.length);
  for (let i = 0; i < rawCharacters.length; i += 1) {
    const item: unknown = rawCharacters[i];
    const path = `characters.${i}`;
    if (!isPlainRecord(item)) {
      throw validationError(prefix, path, "expected object");
    }

    const characterId = item.character_id;
    if (!isPositiveInt(characterId)) {
      throw validationError(prefix, `${path}.character_id`, "expected positive integer");
    }

    const characterToolName = item.character_tool_name;
    if (
      characterToolName !== undefined &&
      characterToolName !== null &&
      (typeof characterToolName !== "string" || characterToolName.length < 1)
    ) {
      throw validationError(
        prefix,
        `${path}.character_tool_name`,
        "expected non-empty string, null, or undefined",
      );
    }

    const characterName = item.character_name;
    if (
      characterName !== undefined &&
      characterName !== null &&
      typeof characterName !== "string"
    ) {
      throw validationError(
        prefix,
        `${path}.character_name`,
        "expected string, null, or undefined",
      );
    }

    const isPlayed = item.is_played;
    if (isPlayed !== undefined && typeof isPlayed !== "boolean") {
      throw validationError(prefix, `${path}.is_played`, "expected boolean or undefined");
    }

    const rawLeague = item.league_info;
    if (!isPlainRecord(rawLeague)) {
      throw validationError(prefix, `${path}.league_info`, "expected object");
    }
    const leaguePoint = rawLeague.league_point;
    if (typeof leaguePoint !== "number" || !Number.isInteger(leaguePoint)) {
      throw validationError(prefix, `${path}.league_info.league_point`, "expected integer");
    }
    const leagueRank = rawLeague.league_rank;
    if (!isRankCodeInRange(leagueRank)) {
      throw validationError(
        prefix,
        `${path}.league_info.league_rank`,
        `expected integer in [${MIN_RANK_CODE}, ${MAX_RANK_CODE}]`,
      );
    }
    const masterLeague = rawLeague.master_league;
    if (
      masterLeague !== undefined &&
      (typeof masterLeague !== "number" ||
        !Number.isInteger(masterLeague) ||
        masterLeague < 0 ||
        masterLeague > MAX_RANK_CODE)
    ) {
      throw validationError(
        prefix,
        `${path}.league_info.master_league`,
        `expected integer in [0, ${MAX_RANK_CODE}] or undefined`,
      );
    }
    const masterRating = rawLeague.master_rating;
    if (!isNonNegativeInt(masterRating)) {
      throw validationError(
        prefix,
        `${path}.league_info.master_rating`,
        "expected non-negative integer",
      );
    }
    const masterRatingRanking = rawLeague.master_rating_ranking;
    if (masterRatingRanking !== undefined && !isNonNegativeInt(masterRatingRanking)) {
      throw validationError(
        prefix,
        `${path}.league_info.master_rating_ranking`,
        "expected non-negative integer or undefined",
      );
    }

    const leagueInfo: PlayLeagueInfo = {
      league_point: leaguePoint,
      league_rank: leagueRank,
      master_rating: masterRating,
    };
    if (masterLeague !== undefined) {
      leagueInfo.master_league = masterLeague;
    }
    if (masterRatingRanking !== undefined) {
      leagueInfo.master_rating_ranking = masterRatingRanking;
    }

    const charEntry: PlayCharacterLeague = {
      character_id: characterId,
      league_info: leagueInfo,
    };
    if (characterToolName !== undefined) {
      charEntry.character_tool_name = characterToolName;
    }
    if (characterName !== undefined) {
      charEntry.character_name = characterName;
    }
    if (isPlayed !== undefined) {
      charEntry.is_played = isPlayed;
    }
    characters[i] = charEntry;
  }

  const parsed: PlaySnapshotPayload = {
    capturedAt,
    characters,
  };
  if (cfnId !== undefined) {
    parsed.cfnId = cfnId;
  }
  if (seasonId !== undefined) {
    parsed.seasonId = seasonId;
  }
  if (input.battleStats !== undefined) {
    parsed.battleStats = parseBattleStatsPayloadStrict(input.battleStats, prefix);
  }
  return parsed;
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
  const raw = parseBucklerRawMatch(rawInput);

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
  const parsed = parsePlaySnapshotPayload(rawInput);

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
