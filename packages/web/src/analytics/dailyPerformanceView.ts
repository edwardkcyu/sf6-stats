import type { DailyPerformanceRow } from "@sf6-stats/shared";
import type { SortDirection } from "../types";

export type DailyChartMode = "net" | "pr" | "edge";

export type DailyTableSortKey =
  | "date"
  | "matches"
  | "winRatePct"
  | "netMr"
  | "netMrPerGame"
  | "eloEdgePct"
  | "performanceRating";

const SHORT_DATE_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
});

const WEEKDAY_DATE_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  weekday: "short",
  month: "short",
  day: "numeric",
});

function parseIsoDateUtcMs(dateStr: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const d = new Date(ms);
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

/** Formats `"YYYY-MM-DD"` as `"Dec 13"` in UTC so local calendar labels never shift. */
export function formatShortLocalDate(dateStr: string): string {
  const ms = parseIsoDateUtcMs(dateStr);
  if (ms === null) {
    return dateStr;
  }
  return SHORT_DATE_FMT.format(new Date(ms));
}

/** Formats `"YYYY-MM-DD"` as `"Sun, Dec 13"` in UTC so local calendar labels never shift. */
export function formatWeekdayLocalDate(dateStr: string): string {
  const ms = parseIsoDateUtcMs(dateStr);
  if (ms === null) {
    return dateStr;
  }
  return WEEKDAY_DATE_FMT.format(new Date(ms));
}

/** Formats a signed decimal with 1 decimal place (or `—` when null), avoiding `-0.0`. */
export function formatSignedDecimal(value: number | null, suffix = ""): string {
  if (value === null || !Number.isFinite(value)) {
    return "—";
  }
  const rounded = Math.round(value * 10) / 10;
  const normalized = rounded === 0 ? 0 : rounded;
  const prefix = normalized > 0 ? "+" : "";
  return `${prefix}${normalized.toFixed(1)}${suffix}`;
}

/**
 * Computes a trailing `window`-day moving average over daily values,
 * skipping `null` entries while returning `null` if the trailing window has no non-null values.
 */
export function computeRollingAverage(
  values: ReadonlyArray<number | null>,
  window = 7,
): Array<number | null> {
  if (window <= 0) {
    throw new RangeError(`window must be positive, received ${window}`);
  }
  const out: Array<number | null> = [];
  for (let i = 0; i < values.length; i += 1) {
    const start = Math.max(0, i - window + 1);
    let sum = 0;
    let count = 0;
    for (let j = start; j <= i; j += 1) {
      const val = values[j];
      if (val !== null && val !== undefined && Number.isFinite(val)) {
        sum += val;
        count += 1;
      }
    }
    if (count === 0) {
      out.push(null);
    } else {
      const avg = Math.round((sum / count) * 10) / 10;
      out.push(avg === 0 ? 0 : avg);
    }
  }
  return out;
}

/** Resolves the primary net rating delta for a day (`netLp` when LP-only, else MR-first with LP fallback). */
export function resolveDailyNetValue(row: DailyPerformanceRow, isLpOnly: boolean): number | null {
  if (isLpOnly) {
    return row.netLp;
  }
  return row.mrMatches > 0 ? row.netMr : row.netLp;
}

function getSortValue(
  row: DailyPerformanceRow,
  sortKey: DailyTableSortKey,
  isLpOnly: boolean,
): number | string | null {
  switch (sortKey) {
    case "date":
      return row.date;
    case "matches":
      return row.matches;
    case "winRatePct":
      return row.winRatePct;
    case "netMr":
      return resolveDailyNetValue(row, isLpOnly);
    case "netMrPerGame":
      return isLpOnly ? null : row.netMrPerGame;
    case "eloEdgePct":
      return row.eloEdgePct;
    case "performanceRating":
      return row.performanceRating;
  }
}

/**
 * Sorts daily breakdown rows by raw numeric/ISO values, keeping `null` values last
 * regardless of direction and tie-breaking equal values by `date` descending.
 */
export function sortDailyRows(
  rows: readonly DailyPerformanceRow[],
  sortKey: DailyTableSortKey,
  direction: SortDirection,
  isLpOnly = false,
): DailyPerformanceRow[] {
  const factor = direction === "ascending" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const aVal = getSortValue(a, sortKey, isLpOnly);
    const bVal = getSortValue(b, sortKey, isLpOnly);

    if (aVal === null && bVal === null) {
      return b.date.localeCompare(a.date);
    }
    if (aVal === null) {
      return 1;
    }
    if (bVal === null) {
      return -1;
    }

    if (typeof aVal === "string" && typeof bVal === "string") {
      if (aVal !== bVal) {
        return aVal < bVal ? -factor : factor;
      }
      return 0;
    }

    const numA = Number(aVal);
    const numB = Number(bVal);
    if (numA !== numB) {
      return (numA - numB) * factor;
    }
    return b.date.localeCompare(a.date);
  });
}
