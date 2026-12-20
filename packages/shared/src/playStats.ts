/** Sorted list of the 27 numeric sibling telemetry keys captured in `extra_stats_json`. */
export const BATTLE_STATS_EXTRA_KEYS = [
  "drive_impact",
  "drive_impact_to_drive_impact",
  "drive_parry",
  "drive_reversal",
  "gauge_rate_ca",
  "gauge_rate_drive_arts",
  "gauge_rate_drive_guard",
  "gauge_rate_drive_impact",
  "gauge_rate_drive_other",
  "gauge_rate_drive_reversal",
  "gauge_rate_drive_rush_from_cancel",
  "gauge_rate_drive_rush_from_parry",
  "gauge_rate_sa_lv1",
  "gauge_rate_sa_lv2",
  "gauge_rate_sa_lv3",
  "just_parry",
  "punish_counter",
  "received_drive_impact",
  "received_drive_impact_to_drive_impact",
  "received_punish_counter",
  "received_stun",
  "received_throw_count",
  "received_throw_drive_parry",
  "stun",
  "throw_count",
  "throw_drive_parry",
  "throw_tech",
] as const;

export type BattleStatsExtraKey = (typeof BATTLE_STATS_EXTRA_KEYS)[number];
export type BattleStatsExtra = Record<BattleStatsExtraKey, number>;

/** Sanitized Buckler `/play.json` `battle_stats` payload attached to `playSnapshot`. */
export interface BattleStatsPayload {
  corner_time_sec: number;
  cornered_time_sec: number;
  rank_match_play_count: number;
  casual_match_play_count: number;
  battle_hub_match_play_count: number;
  custom_room_match_play_count: number;
  extra: BattleStatsExtra;
}

/** Derived Corner Pressure summary metrics for a single rolling 100-match snapshot. */
export interface CornerMetrics {
  cornerDiffSec: number;
  cornerSharePct: number | null;
}

/** Minimal snapshot fields needed to compute mode-mix and corner deltas between captures. */
export interface SnapshotModeCounts {
  corner_time_sec: number;
  cornered_time_sec: number;
  rank_match_play_count: number;
  casual_match_play_count: number;
  battle_hub_match_play_count: number;
  custom_room_match_play_count: number;
}

/** Per-snapshot deltas relative to the immediately preceding captured snapshot. */
export interface SnapshotModeDeltas {
  totalDelta: number | null;
  rankDelta: number | null;
  casualDelta: number | null;
  battleHubDelta: number | null;
  customRoomDelta: number | null;
  cornerTimeDelta: number | null;
  corneredTimeDelta: number | null;
  cornerDiffDelta: number | null;
}

const MODE_COUNT_KEYS = [
  "rank_match_play_count",
  "casual_match_play_count",
  "battle_hub_match_play_count",
  "custom_room_match_play_count",
] as const;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function round1(value: number): number {
  return normalizeZero(Math.round(value * 10) / 10);
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function clampNonNegativeDelta(curr: number, prev: number): number | null {
  const diff = curr - prev;
  return diff >= 0 ? normalizeZero(diff) : null;
}

/**
 * Computes net corner differential (`corner - cornered`, rounded to 1 decimal) and
 * corner share percentage (`corner / (corner + cornered) * 100`, `null` when sum is 0).
 */
export function computeCornerMetrics(
  cornerTimeSec: number,
  corneredTimeSec: number,
): CornerMetrics {
  if (!isNonNegativeFiniteNumber(cornerTimeSec) || !isNonNegativeFiniteNumber(corneredTimeSec)) {
    throw new RangeError(
      `Corner times must be non-negative finite numbers, received (${String(cornerTimeSec)}, ${String(corneredTimeSec)})`,
    );
  }
  const total = cornerTimeSec + corneredTimeSec;
  return {
    cornerDiffSec: round1(cornerTimeSec - corneredTimeSec),
    cornerSharePct: total > 0 ? round1((cornerTimeSec / total) * 100) : null,
  };
}

/**
 * Computes match-count and Corner Pressure deltas between `curr` and `prev`.
 * Returns all `null` when `prev` is `null`; clamps negative mode-count diffs to `null`.
 */
export function computeSnapshotModeDeltas(
  curr: SnapshotModeCounts,
  prev: SnapshotModeCounts | null,
): SnapshotModeDeltas {
  if (prev === null) {
    return {
      totalDelta: null,
      rankDelta: null,
      casualDelta: null,
      battleHubDelta: null,
      customRoomDelta: null,
      cornerTimeDelta: null,
      corneredTimeDelta: null,
      cornerDiffDelta: null,
    };
  }

  const rankDelta = clampNonNegativeDelta(curr.rank_match_play_count, prev.rank_match_play_count);
  const casualDelta = clampNonNegativeDelta(
    curr.casual_match_play_count,
    prev.casual_match_play_count,
  );
  const battleHubDelta = clampNonNegativeDelta(
    curr.battle_hub_match_play_count,
    prev.battle_hub_match_play_count,
  );
  const customRoomDelta = clampNonNegativeDelta(
    curr.custom_room_match_play_count,
    prev.custom_room_match_play_count,
  );

  const totalDelta =
    rankDelta !== null &&
    casualDelta !== null &&
    battleHubDelta !== null &&
    customRoomDelta !== null
      ? rankDelta + casualDelta + battleHubDelta + customRoomDelta
      : null;

  const currDiff = curr.corner_time_sec - curr.cornered_time_sec;
  const prevDiff = prev.corner_time_sec - prev.cornered_time_sec;

  return {
    totalDelta,
    rankDelta,
    casualDelta,
    battleHubDelta,
    customRoomDelta,
    cornerTimeDelta: round1(curr.corner_time_sec - prev.corner_time_sec),
    corneredTimeDelta: round1(curr.cornered_time_sec - prev.cornered_time_sec),
    cornerDiffDelta: round1(currDiff - prevDiff),
  };
}

/** Serializes `extra` into a deterministic key-sorted JSON string with `-0` normalized to `0`. */
export function canonicalizeBattleStatsExtra(extra: BattleStatsExtra): string {
  const ordered = {} as BattleStatsExtra;
  for (const key of BATTLE_STATS_EXTRA_KEYS) {
    ordered[key] = normalizeZero(extra[key]);
  }
  return JSON.stringify(ordered);
}

/**
 * Validates and sanitizes raw Buckler `pageProps.play.battle_stats` into a strict
 * `BattleStatsPayload`, stripping cosmetic, AI, and text fields.
 * Returns `null` when missing or malformed so MR snapshot ingestion remains non-fatal.
 */
export function parseRawBucklerBattleStats(raw: unknown): BattleStatsPayload | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;

  const cornerTime = record.corner_time;
  const corneredTime = record.cornered_time;
  if (!isNonNegativeFiniteNumber(cornerTime) || !isNonNegativeFiniteNumber(corneredTime)) {
    return null;
  }

  for (const key of MODE_COUNT_KEYS) {
    if (!isNonNegativeSafeInteger(record[key])) {
      return null;
    }
  }

  const extra = {} as BattleStatsExtra;
  for (const key of BATTLE_STATS_EXTRA_KEYS) {
    const value = record[key];
    if (!isNonNegativeFiniteNumber(value)) {
      return null;
    }
    extra[key] = normalizeZero(value);
  }

  return {
    corner_time_sec: normalizeZero(cornerTime),
    cornered_time_sec: normalizeZero(corneredTime),
    rank_match_play_count: normalizeZero(record.rank_match_play_count as number),
    casual_match_play_count: normalizeZero(record.casual_match_play_count as number),
    battle_hub_match_play_count: normalizeZero(record.battle_hub_match_play_count as number),
    custom_room_match_play_count: normalizeZero(record.custom_room_match_play_count as number),
    extra,
  };
}
