import { MATCH_RESULT, type MatchResult } from "./constants";
import { SF6_MR_ELO_SCALE, eloAdjustedEdge, expectedWinRate } from "./elo";

const DATE_YYYY_MM_DD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Minimal MR match input compatible with `MrTrajectoryPoint` for daily aggregation. */
export interface DailyMatchInput {
  replayId?: string;
  playedAt: number;
  phaseId: number;
  myCharId: string;
  mr: number;
  mrBefore: number | null;
  mrDelta: number | null;
  result: MatchResult;
  oppMr: number | null;
}

/** Minimal LP match input compatible with `LpTrajectoryPoint` for daily aggregation. */
export interface DailyLpMatchInput {
  replayId?: string;
  playedAt: number;
  phaseId: number;
  myCharId: string;
  lp: number;
  lpBefore: number | null;
  lpDelta: number | null;
  result: MatchResult;
  oppLp?: number | null;
}

/** Options controlling local-timezone day bucketing and "today" comparison. */
export interface DailyPerformanceOptions {
  timeZone?: string;
  nowMs?: number;
}

/** Aggregated performance metrics for a single local calendar day. */
export interface DailyPerformanceRow {
  date: string;
  matches: number;
  mrMatches: number;
  lpMatches: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  netMr: number | null;
  settledMrMatches: number;
  unsettledMrMatches: number;
  netMrPerGame: number | null;
  startMr: number | null;
  endMr: number | null;
  peakMr: number | null;
  lowMr: number | null;
  hasPhaseBoundary: boolean;
  hasMultiChar: boolean;
  netLp: number | null;
  settledLpMatches: number;
  startLp: number | null;
  endLp: number | null;
  eloEligibleMatches: number;
  expectedWinRatePct: number | null;
  eloEdgePct: number | null;
  avgOppMr: number | null;
  performanceRating: number | null;
  isLowSample: boolean;
  phaseIds: number[];
  charIds: string[];
}

/** Cross-day rollup metrics computed across all active days in scope. */
export interface DailyPerformanceSummary {
  activeDays: number;
  greenDays: number;
  redDays: number;
  flatDays: number;
  avgGamesPerDay: number | null;
  avgNetMrPerDay: number | null;
  bestDay: DailyPerformanceRow | null;
  worstDay: DailyPerformanceRow | null;
  currentGreenStreak: number;
  bestGreenStreak: number;
}

/** Complete daily performance breakdown and summary for the active filter scope. */
export interface DailyPerformanceResult {
  timeZone: string;
  todayDate: string;
  days: DailyPerformanceRow[];
  latestDay: DailyPerformanceRow | null;
  latestDayIsToday: boolean;
  summary: DailyPerformanceSummary;
}

const dateFormatterCache = new Map<string, Intl.DateTimeFormat>();
const dateTimeFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getDateFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = dateFormatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dateFormatterCache.set(timeZone, formatter);
  }
  return formatter;
}

function getDateTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = dateTimeFormatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    dateTimeFormatterCache.set(timeZone, formatter);
  }
  return formatter;
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function round1(value: number): number {
  return normalizeZero(Math.round(value * 10) / 10);
}

function roundInt(value: number): number {
  return normalizeZero(Math.round(value));
}

function parsePartNumber(parts: readonly Intl.DateTimeFormatPart[], type: string): number {
  const part = parts.find((entry) => entry.type === type);
  if (!part) {
    throw new Error(`Missing Intl date part '${type}'`);
  }
  return Number(part.value);
}

function parseDateParts(dateStr: string): { year: number; month: number; day: number } {
  const trimmed = dateStr.trim();
  const match = DATE_YYYY_MM_DD_RE.exec(trimmed);
  if (!match) {
    throw new RangeError(`dateStr must be YYYY-MM-DD, received '${dateStr}'`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) {
    throw new RangeError(`dateStr is not a valid calendar date: '${dateStr}'`);
  }
  return { year, month, day };
}

function resolveZonedMidnightEpochSec(
  year: number,
  month: number,
  day: number,
  timeZone: string,
): number {
  const formatter = getDateTimeFormatter(timeZone);
  const targetUtcMs = Date.UTC(year, month - 1, day, 0, 0, 0);
  let guessMs = targetUtcMs;

  for (let i = 0; i < 4; i += 1) {
    const parts = formatter.formatToParts(new Date(guessMs));
    const zy = parsePartNumber(parts, "year");
    const zm = parsePartNumber(parts, "month");
    const zd = parsePartNumber(parts, "day");
    const zh = parsePartNumber(parts, "hour");
    const zmin = parsePartNumber(parts, "minute");
    const zsec = parsePartNumber(parts, "second");
    const zonedAsUtcMs = Date.UTC(zy, zm - 1, zd, zh, zmin, zsec);
    const diffMs = targetUtcMs - zonedAsUtcMs;
    if (diffMs === 0) {
      break;
    }
    guessMs += diffMs;
  }

  // Guard rare DST zones where midnight itself is skipped forward (00:00 -> 01:00).
  const targetDateKey = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  if (formatLocalDateKey(Math.floor(guessMs / 1000), timeZone) < targetDateKey) {
    guessMs += 3_600_000;
  }

  return Math.floor(guessMs / 1000);
}

/**
 * Resolves and validates an IANA time zone name, falling back to the runtime's local time zone.
 */
export function resolveLocalTimeZone(timeZone?: string): string {
  if (timeZone !== undefined) {
    const trimmed = timeZone.trim();
    if (trimmed.length === 0) {
      throw new RangeError("timeZone must be a non-empty IANA time zone name");
    }
    getDateFormatter(trimmed);
    return trimmed;
  }

  const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (resolved && resolved.trim().length > 0) {
    getDateFormatter(resolved);
    return resolved;
  }
  return "UTC";
}

/**
 * Formats a Unix UTC timestamp (seconds) into a `"YYYY-MM-DD"` calendar key in the target local timezone.
 */
export function formatLocalDateKey(playedAtSec: number, timeZone?: string): string {
  if (!Number.isFinite(playedAtSec)) {
    throw new RangeError(`playedAtSec must be a finite number, received ${playedAtSec}`);
  }
  const tz = resolveLocalTimeZone(timeZone);
  const parts = getDateFormatter(tz).formatToParts(new Date(playedAtSec * 1000));
  const year = parts.find((p) => p.type === "year")?.value;
  const month = parts.find((p) => p.type === "month")?.value;
  const day = parts.find((p) => p.type === "day")?.value;
  if (!year || !month || !day) {
    throw new Error(`Unable to format local date key for time zone '${tz}'`);
  }
  return `${year}-${month}-${day}`;
}

/**
 * Computes midnight-to-midnight Unix epoch second bounds (`[fromTs, toTs]`, inclusive)
 * for a `"YYYY-MM-DD"` local calendar date, handling DST spring-forward and fall-back transitions.
 */
export function localDayEpochBounds(
  dateStr: string,
  timeZone?: string,
): { fromTs: number; toTs: number } {
  const { year, month, day } = parseDateParts(dateStr);

  if (timeZone === undefined) {
    const startMs = new Date(year, month - 1, day, 0, 0, 0, 0).getTime();
    const nextStartMs = new Date(year, month - 1, day + 1, 0, 0, 0, 0).getTime();
    return {
      fromTs: Math.floor(startMs / 1000),
      toTs: Math.floor(nextStartMs / 1000) - 1,
    };
  }

  const tz = resolveLocalTimeZone(timeZone);
  const nextUtc = new Date(Date.UTC(year, month - 1, day + 1));
  const fromTs = resolveZonedMidnightEpochSec(year, month, day, tz);
  const nextMidnightTs = resolveZonedMidnightEpochSec(
    nextUtc.getUTCFullYear(),
    nextUtc.getUTCMonth() + 1,
    nextUtc.getUTCDate(),
    tz,
  );
  return {
    fromTs,
    toTs: nextMidnightTs - 1,
  };
}

function compareByPlayedAt(
  a: { playedAt: number; replayId?: string },
  b: { playedAt: number; replayId?: string },
): number {
  if (a.playedAt !== b.playedAt) {
    return a.playedAt - b.playedAt;
  }
  const aId = a.replayId ?? "";
  const bId = b.replayId ?? "";
  if (aId < bId) return -1;
  if (aId > bId) return 1;
  return 0;
}

interface DayBucket {
  mr: DailyMatchInput[];
  lp: DailyLpMatchInput[];
}

function getBucket(buckets: Map<string, DayBucket>, dateKey: string): DayBucket {
  let bucket = buckets.get(dateKey);
  if (!bucket) {
    bucket = { mr: [], lp: [] };
    buckets.set(dateKey, bucket);
  }
  return bucket;
}

function summarizeDayBucket(date: string, bucket: DayBucket): DailyPerformanceRow {
  const mrMatchesList = [...bucket.mr].sort(compareByPlayedAt);
  const lpMatchesList = [...bucket.lp].sort(compareByPlayedAt);

  let wins = 0;
  let losses = 0;
  let draws = 0;

  let settledMrMatches = 0;
  let unsettledMrMatches = 0;
  let netMrSum = 0;

  let eloEligibleMatches = 0;
  let eloWins = 0;
  let eloLosses = 0;
  let eloDraws = 0;
  let sumExpectedWinRate = 0;
  let sumOppMr = 0;

  const mrPhaseIds = new Set<number>();
  const mrCharIds = new Set<string>();
  const allPhaseIds = new Set<number>();
  const allCharIds = new Set<string>();

  for (const match of mrMatchesList) {
    allPhaseIds.add(match.phaseId);
    allCharIds.add(match.myCharId);
    mrPhaseIds.add(match.phaseId);
    mrCharIds.add(match.myCharId);

    if (match.result === MATCH_RESULT.WIN) {
      wins += 1;
    } else if (match.result === MATCH_RESULT.LOSS) {
      losses += 1;
    } else if (match.result === MATCH_RESULT.DRAW) {
      draws += 1;
    }

    if (match.mrDelta !== null && Number.isFinite(match.mrDelta)) {
      settledMrMatches += 1;
      netMrSum += match.mrDelta;
    } else {
      unsettledMrMatches += 1;
    }

    if (
      match.mrBefore !== null &&
      Number.isFinite(match.mrBefore) &&
      match.mrBefore > 0 &&
      match.oppMr !== null &&
      Number.isFinite(match.oppMr) &&
      match.oppMr > 0
    ) {
      eloEligibleMatches += 1;
      sumExpectedWinRate += expectedWinRate(match.mrBefore, match.oppMr);
      sumOppMr += match.oppMr;
      if (match.result === MATCH_RESULT.WIN) {
        eloWins += 1;
      } else if (match.result === MATCH_RESULT.LOSS) {
        eloLosses += 1;
      } else if (match.result === MATCH_RESULT.DRAW) {
        eloDraws += 1;
      }
    }
  }

  let settledLpMatches = 0;
  let netLpSum = 0;
  const lpCharIds = new Set<string>();

  for (const match of lpMatchesList) {
    allPhaseIds.add(match.phaseId);
    allCharIds.add(match.myCharId);
    lpCharIds.add(match.myCharId);

    if (match.result === MATCH_RESULT.WIN) {
      wins += 1;
    } else if (match.result === MATCH_RESULT.LOSS) {
      losses += 1;
    } else if (match.result === MATCH_RESULT.DRAW) {
      draws += 1;
    }

    if (match.lpDelta !== null && Number.isFinite(match.lpDelta)) {
      settledLpMatches += 1;
      netLpSum += match.lpDelta;
    }
  }

  const mrMatches = mrMatchesList.length;
  const lpMatches = lpMatchesList.length;
  const matches = mrMatches + lpMatches;
  const winRatePct = matches > 0 ? round1((wins / matches) * 100) : null;

  const netMr = settledMrMatches > 0 ? normalizeZero(netMrSum) : null;
  const netMrPerGame =
    settledMrMatches > 0 && netMr !== null ? round1(netMr / settledMrMatches) : null;

  const hasPhaseBoundary = mrPhaseIds.size > 1;
  const hasMultiChar = mrCharIds.size > 1;

  let startMr: number | null = null;
  let endMr: number | null = null;
  let peakMr: number | null = null;
  let lowMr: number | null = null;

  if (mrMatches > 0 && !hasPhaseBoundary && !hasMultiChar) {
    const first = mrMatchesList[0]!;
    const last = mrMatchesList[mrMatchesList.length - 1]!;
    startMr =
      first.mrBefore !== null && Number.isFinite(first.mrBefore)
        ? first.mrBefore
        : Number.isFinite(first.mr)
          ? first.mr
          : null;
    endMr = Number.isFinite(last.mr) ? last.mr : null;

    let minMr = Infinity;
    let maxMr = -Infinity;
    for (const match of mrMatchesList) {
      if (match.mrBefore !== null && Number.isFinite(match.mrBefore)) {
        if (match.mrBefore < minMr) minMr = match.mrBefore;
        if (match.mrBefore > maxMr) maxMr = match.mrBefore;
      }
      if (Number.isFinite(match.mr)) {
        if (match.mr < minMr) minMr = match.mr;
        if (match.mr > maxMr) maxMr = match.mr;
      }
    }
    if (Number.isFinite(minMr) && Number.isFinite(maxMr)) {
      lowMr = minMr;
      peakMr = maxMr;
    }
  }

  const netLp = settledLpMatches > 0 ? normalizeZero(netLpSum) : null;
  let startLp: number | null = null;
  let endLp: number | null = null;
  if (lpMatches > 0 && lpCharIds.size === 1) {
    const firstLp = lpMatchesList[0]!;
    const lastLp = lpMatchesList[lpMatchesList.length - 1]!;
    startLp =
      firstLp.lpBefore !== null && Number.isFinite(firstLp.lpBefore)
        ? firstLp.lpBefore
        : Number.isFinite(firstLp.lp)
          ? firstLp.lp
          : null;
    endLp = Number.isFinite(lastLp.lp) ? lastLp.lp : null;
  }

  let expectedWinRatePct: number | null = null;
  let eloEdgePct: number | null = null;
  let avgOppMr: number | null = null;
  let performanceRating: number | null = null;
  const isLowSample = eloEligibleMatches > 0 && eloEligibleMatches < 5;

  if (eloEligibleMatches > 0) {
    const actualScoreRate = Math.min(
      1,
      Math.max(0, (eloWins + 0.5 * eloDraws) / eloEligibleMatches),
    );
    const expectedAvg = Math.min(1, Math.max(0, sumExpectedWinRate / eloEligibleMatches));
    expectedWinRatePct = round1(expectedAvg * 100);
    eloEdgePct = round1(eloAdjustedEdge(actualScoreRate, expectedAvg) * 100);
    avgOppMr = roundInt(sumOppMr / eloEligibleMatches);
    performanceRating = roundInt(
      avgOppMr + SF6_MR_ELO_SCALE * ((eloWins - eloLosses) / eloEligibleMatches),
    );
  }

  return {
    date,
    matches,
    mrMatches,
    lpMatches,
    wins,
    losses,
    draws,
    winRatePct,
    netMr,
    settledMrMatches,
    unsettledMrMatches,
    netMrPerGame,
    startMr,
    endMr,
    peakMr,
    lowMr,
    hasPhaseBoundary,
    hasMultiChar,
    netLp,
    settledLpMatches,
    startLp,
    endLp,
    eloEligibleMatches,
    expectedWinRatePct,
    eloEdgePct,
    avgOppMr,
    performanceRating,
    isLowSample,
    phaseIds: Array.from(allPhaseIds).sort((a, b) => a - b),
    charIds: Array.from(allCharIds).sort(),
  };
}

function compareBestDayCandidate(
  candidate: DailyPerformanceRow,
  currentBest: DailyPerformanceRow,
  metricKey: "netMr" | "netLp",
): number {
  const candVal = candidate[metricKey] ?? -Infinity;
  const bestVal = currentBest[metricKey] ?? -Infinity;
  if (candVal !== bestVal) {
    return candVal - bestVal;
  }
  const candEdge = candidate.eloEdgePct ?? -Infinity;
  const bestEdge = currentBest.eloEdgePct ?? -Infinity;
  if (candEdge !== bestEdge) {
    return candEdge - bestEdge;
  }
  return candidate.date > currentBest.date ? 1 : candidate.date < currentBest.date ? -1 : 0;
}

function compareWorstDayCandidate(
  candidate: DailyPerformanceRow,
  currentWorst: DailyPerformanceRow,
  metricKey: "netMr" | "netLp",
): number {
  const candVal = candidate[metricKey] ?? Infinity;
  const worstVal = currentWorst[metricKey] ?? Infinity;
  if (candVal !== worstVal) {
    return candVal - worstVal;
  }
  const candEdge = candidate.eloEdgePct ?? Infinity;
  const worstEdge = currentWorst.eloEdgePct ?? Infinity;
  if (candEdge !== worstEdge) {
    return candEdge - worstEdge;
  }
  return candidate.date > currentWorst.date ? -1 : candidate.date < currentWorst.date ? 1 : 0;
}

/**
 * Aggregates chronological MR and LP matches into browser-local calendar day metrics,
 * including Net MR/LP, win rate, Elo-adjusted win edge, and implied Elo Performance Rating.
 */
export function computeDailyPerformance(
  mrPoints: readonly DailyMatchInput[],
  lpPoints: readonly DailyLpMatchInput[] = [],
  options: DailyPerformanceOptions = {},
): DailyPerformanceResult {
  const timeZone = resolveLocalTimeZone(options.timeZone);
  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new RangeError(`nowMs must be a finite number, received ${nowMs}`);
  }
  const todayDate = formatLocalDateKey(Math.floor(nowMs / 1000), timeZone);

  let cachedFromTs = Infinity;
  let cachedNextMidnightTs = -Infinity;
  let cachedDateKey = "";

  // Reuse the previous day's [fromTs, nextMidnightTs) window so chronological
  // streams avoid per-match Intl.DateTimeFormat.formatToParts allocations.
  const resolveBucketKey = (playedAtSec: number): string => {
    if (!Number.isFinite(playedAtSec)) {
      throw new RangeError(`playedAtSec must be a finite number, received ${playedAtSec}`);
    }
    if (playedAtSec >= cachedFromTs && playedAtSec < cachedNextMidnightTs) {
      return cachedDateKey;
    }
    const key = formatLocalDateKey(playedAtSec, timeZone);
    const bounds = localDayEpochBounds(key, timeZone);
    cachedFromTs = bounds.fromTs;
    cachedNextMidnightTs = bounds.toTs + 1;
    cachedDateKey = key;
    return key;
  };

  const buckets = new Map<string, DayBucket>();
  for (const point of mrPoints) {
    const key = resolveBucketKey(point.playedAt);
    getBucket(buckets, key).mr.push(point);
  }
  for (const point of lpPoints) {
    const key = resolveBucketKey(point.playedAt);
    getBucket(buckets, key).lp.push(point);
  }

  const sortedDates = Array.from(buckets.keys()).sort();
  const days = sortedDates.map((date) => summarizeDayBucket(date, buckets.get(date)!));

  const activeDays = days.length;
  let greenDays = 0;
  let redDays = 0;
  let flatDays = 0;
  let totalMatches = 0;
  let settledMrDays = 0;
  let sumSettledDayNetMr = 0;
  let currentGreenStreak = 0;
  let bestGreenStreak = 0;

  for (const day of days) {
    totalMatches += day.matches;
    if (day.netMr !== null) {
      settledMrDays += 1;
      sumSettledDayNetMr += day.netMr;
    }

    const signal = day.mrMatches > 0 ? day.netMr : day.netLp;
    if (signal === null) {
      continue;
    }
    if (signal > 0) {
      greenDays += 1;
      currentGreenStreak += 1;
      if (currentGreenStreak > bestGreenStreak) {
        bestGreenStreak = currentGreenStreak;
      }
    } else if (signal < 0) {
      redDays += 1;
      currentGreenStreak = 0;
    } else {
      flatDays += 1;
      currentGreenStreak = 0;
    }
  }

  const mrRankedDays = days.filter((day) => day.netMr !== null);
  const lpRankedDays = days.filter((day) => day.netLp !== null);
  const rankMetric: "netMr" | "netLp" | null =
    mrRankedDays.length > 0 ? "netMr" : lpRankedDays.length > 0 ? "netLp" : null;
  const rankedDays = rankMetric === "netMr" ? mrRankedDays : lpRankedDays;

  let bestDay: DailyPerformanceRow | null = null;
  let worstDay: DailyPerformanceRow | null = null;
  if (rankMetric !== null && rankedDays.length > 0) {
    bestDay = rankedDays[0]!;
    worstDay = rankedDays[0]!;
    for (let i = 1; i < rankedDays.length; i += 1) {
      const candidate = rankedDays[i]!;
      if (compareBestDayCandidate(candidate, bestDay, rankMetric) > 0) {
        bestDay = candidate;
      }
      if (compareWorstDayCandidate(candidate, worstDay, rankMetric) < 0) {
        worstDay = candidate;
      }
    }
  }

  const latestDay = days.length > 0 ? days[days.length - 1]! : null;
  const latestDayIsToday = latestDay !== null && latestDay.date === todayDate;

  return {
    timeZone,
    todayDate,
    days,
    latestDay,
    latestDayIsToday,
    summary: {
      activeDays,
      greenDays,
      redDays,
      flatDays,
      avgGamesPerDay: activeDays > 0 ? round1(totalMatches / activeDays) : null,
      avgNetMrPerDay: settledMrDays > 0 ? round1(sumSettledDayNetMr / settledMrDays) : null,
      bestDay,
      worstDay,
      currentGreenStreak,
      bestGreenStreak,
    },
  };
}
