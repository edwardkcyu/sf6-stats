import {
  CHARACTER_DISPLAY_NAMES,
  MASTER_MR_BANDS,
  estimatedMrDelta,
  expectedWinRate,
  type CharacterSlug,
} from "@sf6-stats/shared";
import type {
  DashboardFilters,
  GameHistoryPage,
  GameHistoryRow,
  GameHistorySessionMeta,
  GameHistorySummary,
  MatchupRow,
  MatchupSortKey,
  MrTrajectoryPoint,
  MrTrajectoryWithEma,
  RivalRow,
  RivalSortKey,
  SortDirection,
  StaminaBucket,
  SummaryJson,
  SummaryLatestProfileRating,
} from "../types";

const TEXT_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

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

/** Formats a Unix UTC timestamp (seconds) for chart tooltips. */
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

function getNumericSortValue(row: MatchupRow, key: MatchupSortKey): number | null {
  switch (key) {
    case "games":
      return row.games;
    case "winRatePct":
      return row.winRatePct;
    case "setWinRatePct":
      return row.setWinRatePct;
    case "netMr":
      return row.netMr;
    case "eloEdgePct":
      return row.eloEdgePct;
    default:
      return null;
  }
}

/**
 * Stably sorts Matchup Matrix rows using `Intl.Collator` for text columns and numeric
 * comparison for metrics, always placing `null` values last regardless of sort direction.
 */
export function sortMatchupRows(
  rows: readonly MatchupRow[],
  sortKey: MatchupSortKey,
  direction: SortDirection,
): MatchupRow[] {
  const factor = direction === "ascending" ? 1 : -1;

  return [...rows].sort((a, b) => {
    if (sortKey === "oppCharId") {
      const cmp = TEXT_COLLATOR.compare(
        formatCharacterName(a.oppCharId),
        formatCharacterName(b.oppCharId),
      );
      if (cmp !== 0) return cmp * factor;
      return TEXT_COLLATOR.compare(a.oppControlType, b.oppControlType);
    }

    if (sortKey === "oppControlType") {
      const cmp = TEXT_COLLATOR.compare(a.oppControlType, b.oppControlType);
      if (cmp !== 0) return cmp * factor;
      return TEXT_COLLATOR.compare(
        formatCharacterName(a.oppCharId),
        formatCharacterName(b.oppCharId),
      );
    }

    const valA = getNumericSortValue(a, sortKey);
    const valB = getNumericSortValue(b, sortKey);

    if (valA === null && valB === null) {
      return b.games - a.games;
    }
    if (valA === null) return 1;
    if (valB === null) return -1;

    if (valA !== valB) {
      return (valA - valB) * factor;
    }
    return b.games - a.games;
  });
}

/** Filters Matchup Matrix rows by character search query and minimum games played. */
export function filterMatchupRows(
  rows: readonly MatchupRow[],
  searchQuery: string,
  minGames: number,
): MatchupRow[] {
  const q = searchQuery.trim().toLowerCase();
  return rows.filter((row) => {
    if (row.games < minGames) {
      return false;
    }
    if (q.length === 0) {
      return true;
    }
    const displayName = formatCharacterName(row.oppCharId).toLowerCase();
    return (
      displayName.includes(q) ||
      row.oppCharId.toLowerCase().includes(q) ||
      row.oppControlType.toLowerCase().includes(q)
    );
  });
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

/** Formats a signed floating-point number with explicit `+` for positive values. */
export function formatSignedFloat(value: number | null, decimals = 1): string {
  if (value === null || !Number.isFinite(value)) {
    return "—";
  }
  const fixed = value.toFixed(decimals);
  return value > 0 ? `+${fixed}` : fixed;
}

/**
 * Detects the first session match-index bucket (`11-20`, `21-30`, `31+`) where win rate
 * drops by at least `dropThresholdPct` percentage points compared to the opening `1-10` bucket.
 */
export function detectFatigueCliff(
  buckets: readonly StaminaBucket[],
  minGames = 5,
  dropThresholdPct = 5,
): {
  bucketLabel: string;
  dropPct: number;
  baselineWinRatePct: number;
  bucketWinRatePct: number;
} | null {
  const baseline = buckets.find((b) => b.key === "1-10");
  if (
    !baseline ||
    baseline.games < minGames ||
    baseline.winRatePct === null
  ) {
    return null;
  }

  for (const bucket of buckets) {
    if (bucket.key === "1-10" || bucket.games < minGames || bucket.winRatePct === null) {
      continue;
    }
    const dropPct = Math.round((baseline.winRatePct - bucket.winRatePct) * 10) / 10;
    if (dropPct >= dropThresholdPct) {
      return {
        bucketLabel: bucket.label,
        dropPct,
        baselineWinRatePct: baseline.winRatePct,
        bucketWinRatePct: bucket.winRatePct,
      };
    }
  }
  return null;
}

function getRivalNumericSortValue(row: RivalRow, key: RivalSortKey): number | null {
  switch (key) {
    case "games":
      return row.games;
    case "winRatePct":
      return row.winRatePct;
    case "netMr":
      return row.netMr;
    case "lifeGames":
      return row.lifeGames;
    case "lifeNetMr":
      return row.lifeNetMr;
    case "lastSeenAt":
      return row.lastSeenAt;
    default:
      return null;
  }
}

/**
 * Stably sorts Regional Rival rows using `Intl.Collator` for text columns and numeric
 * comparison for metrics, always placing `null` values last regardless of sort direction.
 */
export function sortRivalRows(
  rows: readonly RivalRow[],
  sortKey: RivalSortKey,
  direction: SortDirection,
): RivalRow[] {
  const factor = direction === "ascending" ? 1 : -1;

  return [...rows].sort((a, b) => {
    if (sortKey === "latestName") {
      const cmp = TEXT_COLLATOR.compare(a.latestName, b.latestName);
      if (cmp !== 0) return cmp * factor;
      return b.games - a.games;
    }

    if (sortKey === "primaryCharId") {
      const cmp = TEXT_COLLATOR.compare(
        formatCharacterName(a.primaryCharId),
        formatCharacterName(b.primaryCharId),
      );
      if (cmp !== 0) return cmp * factor;
      const ctrlCmp = TEXT_COLLATOR.compare(a.primaryControlType, b.primaryControlType);
      if (ctrlCmp !== 0) return ctrlCmp * factor;
      return b.games - a.games;
    }

    const valA = getRivalNumericSortValue(a, sortKey);
    const valB = getRivalNumericSortValue(b, sortKey);

    if (valA === null && valB === null) {
      return b.games - a.games;
    }
    if (valA === null) return 1;
    if (valB === null) return -1;

    if (valA !== valB) {
      return (valA - valB) * factor;
    }
    return b.games - a.games;
  });
}

/** Filters Regional Rival rows by fighter name, CFN ID, character, or control type, and min games. */
export function filterRivalRows(
  rows: readonly RivalRow[],
  searchQuery: string,
  minGames: number,
): RivalRow[] {
  const q = searchQuery.trim().toLowerCase();
  return rows.filter((row) => {
    if (row.games < minGames) {
      return false;
    }
    if (q.length === 0) {
      return true;
    }
    const charName = formatCharacterName(row.primaryCharId).toLowerCase();
    return (
      row.latestName.toLowerCase().includes(q) ||
      String(row.cfnId).includes(q) ||
      charName.includes(q) ||
      row.primaryCharId.toLowerCase().includes(q) ||
      row.primaryControlType.toLowerCase().includes(q)
    );
  });
}

/**
 * Returns `summary.latestProfileMr` only when it is unlinked from the latest exported match
 * and matches the active dashboard filters.
 */
export function selectUnlinkedProfileMr(
  summary: Pick<SummaryJson, "latestProfileMr"> | null | undefined,
  filters: DashboardFilters,
): SummaryLatestProfileRating | null {
  const snap = summary?.latestProfileMr;
  if (!snap || snap.linkedToLatestMatch) {
    return null;
  }
  if (filters.charId !== "all" && filters.charId !== snap.charId) {
    return null;
  }
  if (filters.phaseId !== "all" && filters.phaseId !== snap.phaseId) {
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
  return snap;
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

/**
 * Hydrates initial Game History summary + first-page rows from `summary.json` (`recentMatches`)
 * before DuckDB-WASM finishes initializing `matches.parquet`.
 */
export function gameHistoryFromSummary(
  summary: SummaryJson,
): { summary: GameHistorySummary; page: GameHistoryPage } | null {
  if (!Array.isArray(summary.recentMatches)) {
    return null;
  }

  const rows: GameHistoryRow[] = [];
  const sessions: Record<string, GameHistorySessionMeta> = {};

  for (const m of summary.recentMatches) {
    rows.push({
      replayId: m.replayId,
      playedAt: m.playedAt,
      phaseId: m.phaseId,
      phaseName: m.phaseName,
      patchVersion: m.patchVersion,
      sessionId: m.sessionId,
      setId: m.setId,
      gameInSet: m.gameInSet,
      setOutcome: m.setOutcome,
      myCharId: m.myCharId,
      mySide: m.mySide,
      result: m.result,
      roundsWon: m.roundsWon,
      roundsLost: m.roundsLost,
      roundFinishes: m.roundFinishes,
      ratingType: m.ratingType,
      myMrBefore: m.myMrBefore,
      myMrAfter: m.myMrAfter,
      mrDelta: m.mrDelta,
      myLpBefore: m.myLpBefore,
      myLpAfter: m.myLpAfter,
      lpDelta: m.lpDelta,
      oppCfnId: m.oppCfnId,
      oppNameSnapshot: m.oppNameSnapshot,
      oppLatestName: m.oppLatestName,
      oppCharId: m.oppCharId,
      oppControlType: m.oppControlType,
      oppMr: m.oppMr,
      oppLp: m.oppLp,
      oppLifeGames: m.oppLifeGames,
      oppLifeWins: m.oppLifeWins,
      oppLifeLosses: m.oppLifeLosses,
      oppLifeDraws: m.oppLifeDraws,
      oppLifeNetMr: m.oppLifeNetMr,
      oppAliasCount: m.oppAliasCount,
    });

    if (m.sessionId.length > 0 && !Object.hasOwn(sessions, m.sessionId)) {
      sessions[m.sessionId] = {
        sessionId: m.sessionId,
        startedAt: m.sessionStartedAt,
        endedAt: m.sessionEndedAt,
        games: m.sessionGames,
        wins: m.sessionWins,
        losses: m.sessionLosses,
        draws: m.sessionDraws,
        netMr: m.sessionNetMr,
      };
    }
  }

  const active = summary.activePhase;
  return {
    summary: {
      totalMatches: active ? active.matchesPlayed : summary.totals.matches,
      wins: active ? active.wins : summary.totals.wins,
      losses: active ? active.losses : summary.totals.losses,
      draws: active ? active.draws : summary.totals.draws,
      netMr: active?.netMr ?? 0,
      pinnedRival: null,
    },
    page: {
      rows,
      sessions,
    },
  };
}
