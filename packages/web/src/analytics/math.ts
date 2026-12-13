import {
  CHARACTER_DISPLAY_NAMES,
  MASTER_MR_BANDS,
  type CharacterSlug,
} from "@sf6-stats/shared/constants";
import { estimatedMrDelta, expectedWinRate } from "@sf6-stats/shared/elo";
import type {
  DashboardFilters,
  GameHistoryRow,
  LatestProfileRating,
  LpTrajectoryPoint,
  LpTrajectoryWithEma,
  MrTrajectoryPoint,
  MrTrajectoryWithEma,
} from "../types";

/**
 * Computes 25-match and 100-match Exponential Moving Averages (EMA) over chronological MR points.
 * Isolates EMA state per `(myCharId, phaseId)` so averages never blend across characters
 * or across 3-month SF6 Phase resets.
 */
export function computeEmaSeries(
  points: readonly MrTrajectoryPoint[],
  shortWindow = 25,
  longWindow = 100,
): MrTrajectoryWithEma[] {
  if (points.length === 0) {
    return [];
  }

  const alphaShort = 2 / (shortWindow + 1);
  const alphaLong = 2 / (longWindow + 1);
  const stateByScope = new Map<string, { emaShort: number; emaLong: number }>();

  return points.map((point, index) => {
    const scopeKey = `${point.myCharId}:${point.phaseId}`;
    const existing = stateByScope.get(scopeKey);
    let emaShort: number;
    let emaLong: number;

    if (!existing) {
      emaShort = point.mr;
      emaLong = point.mr;
    } else {
      emaShort = point.mr * alphaShort + existing.emaShort * (1 - alphaShort);
      emaLong = point.mr * alphaLong + existing.emaLong * (1 - alphaLong);
    }
    stateByScope.set(scopeKey, { emaShort, emaLong });

    return {
      ...point,
      matchIndex: index + 1,
      ema25: Math.round(emaShort * 10) / 10,
      ema100: Math.round(emaLong * 10) / 10,
    };
  });
}

/**
 * Computes 25-match Exponential Moving Average (EMA) over chronological LP points.
 * Isolates EMA state per `myCharId` (LP is cumulative across phases).
 */
export function computeLpEmaSeries(
  points: readonly LpTrajectoryPoint[],
  window = 25,
): LpTrajectoryWithEma[] {
  if (points.length === 0) {
    return [];
  }

  const alpha = 2 / (window + 1);
  const emaByChar = new Map<string, number>();

  return points.map((point, index) => {
    const existing = emaByChar.get(point.myCharId);
    const ema = existing === undefined ? point.lp : point.lp * alpha + existing * (1 - alpha);
    emaByChar.set(point.myCharId, ema);

    return {
      ...point,
      matchIndex: index + 1,
      ema25: Math.round(ema * 10) / 10,
    };
  });
}

/**
 * Computes clean 25-MR-step Y-axis bounds for the MR Trajectory chart.
 * Frames tightly around sub-1500 data by default so trends remain legible, or expands
 * to show all Master League milestone bands (`1500`–`1800`) when requested.
 */
export function computeMrYAxisBounds(
  mrValues: readonly number[],
  showAllMasterBands: boolean,
): { min: number; max: number } {
  if (mrValues.length === 0) {
    return { min: 1450, max: 1850 };
  }

  let dataMin = Infinity;
  let dataMax = -Infinity;
  for (const val of mrValues) {
    if (Number.isFinite(val)) {
      if (val < dataMin) dataMin = val;
      if (val > dataMax) dataMax = val;
    }
  }

  if (!Number.isFinite(dataMin) || !Number.isFinite(dataMax)) {
    return { min: 1450, max: 1850 };
  }

  const rawMin = showAllMasterBands ? Math.min(dataMin, 1450) : dataMin - 25;
  const rawMax = showAllMasterBands ? Math.max(dataMax, 1850) : dataMax + 25;

  const min = Math.floor(rawMin / 25) * 25;
  const max = Math.ceil(rawMax / 25) * 25;

  return min === max ? { min: min - 25, max: max + 25 } : { min, max };
}

/** Computes clean 500-LP-step Y-axis bounds for the LP Trajectory chart. */
export function computeLpYAxisBounds(lpValues: readonly number[]): { min: number; max: number } {
  if (lpValues.length === 0) {
    return { min: 0, max: 25000 };
  }

  let dataMin = Infinity;
  let dataMax = -Infinity;
  for (const val of lpValues) {
    if (Number.isFinite(val)) {
      if (val < dataMin) dataMin = val;
      if (val > dataMax) dataMax = val;
    }
  }

  if (!Number.isFinite(dataMin) || !Number.isFinite(dataMax)) {
    return { min: 0, max: 25000 };
  }

  const min = Math.max(0, Math.floor((dataMin - 500) / 500) * 500);
  const max = Math.ceil((dataMax + 500) / 500) * 500;
  return min === max ? { min: Math.max(0, min - 500), max: max + 500 } : { min, max };
}

/** Next Master League milestone band above `currentMr`, or `null` if >= 1800 or unavailable. */
export function getNextMilestone(
  currentMr: number | null,
): { label: string; target: number; remaining: number } | null {
  if (currentMr === null || !Number.isFinite(currentMr)) {
    return null;
  }
  const bands: ReadonlyArray<{ label: string; target: number }> = [
    { label: "Master", target: MASTER_MR_BANDS.MASTER },
    { label: "High Master", target: MASTER_MR_BANDS.HIGH_MASTER },
    { label: "Grand Master", target: MASTER_MR_BANDS.GRAND_MASTER },
    { label: "Ultimate Master", target: MASTER_MR_BANDS.ULTIMATE_MASTER },
  ];
  for (const band of bands) {
    if (currentMr < band.target) {
      return {
        label: band.label,
        target: band.target,
        remaining: Math.ceil(band.target - currentMr),
      };
    }
  }
  return null;
}

/** Resolves a canonical character slug into a human-readable display name. */
export function formatCharacterName(slug: string): string {
  const normalized = slug.trim().toLowerCase();
  if (Object.hasOwn(CHARACTER_DISPLAY_NAMES, normalized)) {
    return CHARACTER_DISPLAY_NAMES[normalized as CharacterSlug];
  }
  return slug;
}

/** Formats a signed integer with explicit `+` for positive values. */
export function formatSigned(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return "—";
  }
  if (value > 0) {
    return `+${value}`;
  }
  return String(value);
}

/** Formats a percentage with one decimal place (or `—` when null). */
export function formatPct(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return "—";
  }
  return `${value.toFixed(1)}%`;
}

/** Formats a Unix UTC timestamp (seconds) as a compact `YYYY-MM-DD` date. */
export function formatUnixDate(epochSec: number): string {
  const date = new Date(epochSec * 1000);
  return date.toISOString().slice(0, 10);
}

/** Formats a Unix UTC timestamp (seconds) for chart tooltips and hover titles. */
export function formatUnixDateTime(epochSec: number): string {
  const date = new Date(epochSec * 1000);
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const RELATIVE_TIME_FORMATTER = new Intl.RelativeTimeFormat(undefined, {
  numeric: "auto",
});

/** Formats a millisecond timestamp as a human-readable relative age using `Intl.RelativeTimeFormat`. */
export function formatRelativeTimeAgo(timestampMs: number | null, nowMs = Date.now()): string {
  if (timestampMs === null || !Number.isFinite(timestampMs)) {
    return "Never";
  }
  const diffMs = Math.max(0, nowMs - timestampMs);
  if (diffMs < 45_000) {
    return "just now";
  }
  if (diffMs < 3_600_000) {
    return RELATIVE_TIME_FORMATTER.format(-Math.round(diffMs / 60_000), "minute");
  }
  if (diffMs < 86_400_000) {
    return RELATIVE_TIME_FORMATTER.format(-Math.round(diffMs / 3_600_000), "hour");
  }
  if (diffMs < 30 * 86_400_000) {
    return RELATIVE_TIME_FORMATTER.format(-Math.round(diffMs / 86_400_000), "day");
  }
  return formatUnixDate(Math.floor(timestampMs / 1000));
}

/** Escapes HTML special characters for safe interpolation inside ECharts HTML tooltips. */
export function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Returns `latestProfileMr` only when it is unlinked from the latest exported match
 * and matches the active dashboard filters.
 */
export function selectUnlinkedProfileMr(
  latestProfileMr: LatestProfileRating | null | undefined,
  filters: DashboardFilters,
): LatestProfileRating | null {
  if (!latestProfileMr || latestProfileMr.linkedToLatestMatch) {
    return null;
  }
  if (filters.charId !== "all" && filters.charId !== latestProfileMr.charId) {
    return null;
  }
  if (filters.phaseId !== "all" && filters.phaseId !== latestProfileMr.phaseId) {
    return null;
  }
  if (
    filters.patchVersion !== "all" ||
    filters.oppControlType !== "all" ||
    filters.dateFrom !== "" ||
    filters.dateTo !== ""
  ) {
    return null;
  }
  return latestProfileMr;
}

/** Formats serialized `round_finishes` JSON tokens (e.g. `["W:KO","W:SA3"]`) into `"W:KO · W:SA3"`. */
export function formatRoundFinishesSummary(raw: string | null): string {
  if (raw === null || raw.trim().length === 0) {
    return "";
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return "";
    }
    return parsed
      .filter((item): item is string => typeof item === "string")
      .map((token) => token.trim())
      .filter((token) => token.length > 0)
      .join(" · ");
  } catch {
    return "";
  }
}

/**
 * Formats an Elo expectation tooltip for a Game History MR cell, or a pending message
 * when the newest tail match has not yet settled (`myMrAfter === null`).
 */
export function formatExpectedMrDeltaTooltip(
  match: Pick<
    GameHistoryRow,
    "ratingType" | "myMrBefore" | "myMrAfter" | "mrDelta" | "oppMr" | "result"
  >,
): string | null {
  if (match.ratingType === "LP") {
    return null;
  }
  if (match.myMrAfter === null) {
    return "Awaiting next match or Buckler /play capture";
  }
  if (match.myMrBefore === null || match.oppMr === null || match.oppMr <= 0) {
    return null;
  }
  const expected = estimatedMrDelta(match.myMrBefore, match.oppMr, match.result);
  const winProbPct = Math.round(expectedWinRate(match.myMrBefore, match.oppMr) * 1000) / 10;
  return `Expected: ${formatSigned(expected)} MR (${winProbPct.toFixed(1)}% win prob)`;
}
