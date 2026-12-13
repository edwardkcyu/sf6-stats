import { describe, expect, test } from "bun:test";
import type { DailyPerformanceRow } from "@sf6-stats/shared/daily";
import {
  computeRollingAverage,
  formatShortLocalDate,
  formatSignedDecimal,
  formatWeekdayLocalDate,
  resolveDailyNetValue,
  sortDailyRows,
} from "../src/analytics/dailyPerformanceView";

function makeRow(overrides: Partial<DailyPerformanceRow>): DailyPerformanceRow {
  return {
    date: "2026-12-10",
    matches: 5,
    mrMatches: 5,
    lpMatches: 0,
    wins: 3,
    losses: 2,
    draws: 0,
    winRatePct: 60,
    netMr: 8,
    settledMrMatches: 5,
    unsettledMrMatches: 0,
    netMrPerGame: 1.6,
    startMr: 1500,
    endMr: 1508,
    peakMr: 1516,
    lowMr: 1492,
    hasPhaseBoundary: false,
    hasMultiChar: false,
    netLp: null,
    settledLpMatches: 0,
    startLp: null,
    endLp: null,
    eloEligibleMatches: 5,
    expectedWinRatePct: 50,
    eloEdgePct: 10,
    avgOppMr: 1500,
    performanceRating: 1580,
    isLowSample: false,
    phaseIds: [14],
    charIds: ["ryu"],
    ...overrides,
  };
}

describe("dailyPerformanceView helpers", () => {
  test("formats short and weekday local dates without timezone drift", () => {
    expect(formatShortLocalDate("2026-12-13")).toBe("Dec 13");
    expect(formatWeekdayLocalDate("2026-12-13")).toBe("Sun, Dec 13");
    expect(formatShortLocalDate("2026-02-30")).toBe("2026-02-30");
    expect(formatWeekdayLocalDate("invalid")).toBe("invalid");
  });

  test("formats signed decimals cleanly and avoids -0.0", () => {
    expect(formatSignedDecimal(8.4, "%")).toBe("+8.4%");
    expect(formatSignedDecimal(-6.26, "%")).toBe("-6.3%");
    expect(formatSignedDecimal(0, "%")).toBe("0.0%");
    expect(formatSignedDecimal(-0.02, "%")).toBe("0.0%");
    expect(formatSignedDecimal(null, "%")).toBe("—");
  });

  test("computeRollingAverage handles empty, partial, full, and null-filled windows", () => {
    expect(computeRollingAverage([])).toEqual([]);
    expect(computeRollingAverage([null, null], 7)).toEqual([null, null]);
    expect(computeRollingAverage([10, null, 20, -10], 3)).toEqual([10, 10, 15, 5]);
    expect(computeRollingAverage([2, 4, 6, 8, 10, 12, 14, 16], 7)).toEqual([
      2, 3, 4, 5, 6, 7, 8, 10,
    ]);
  });

  test("resolveDailyNetValue keeps LP out of MR mode and returns netLp only in LP-only mode", () => {
    const mrRow = makeRow({ netMr: 12, netLp: 100 });
    const lpRow = makeRow({ mrMatches: 0, lpMatches: 2, netMr: null, netLp: 150 });
    expect(resolveDailyNetValue(mrRow, false)).toBe(12);
    expect(resolveDailyNetValue(mrRow, true)).toBe(100);
    expect(resolveDailyNetValue(lpRow, false)).toBeNull();
    expect(resolveDailyNetValue(lpRow, true)).toBe(150);
  });

  test("sortDailyRows sorts every column, keeps nulls last, and tie-breaks by date descending", () => {
    const rows: DailyPerformanceRow[] = [
      makeRow({
        date: "2026-12-08",
        matches: 4,
        winRatePct: 50,
        netMr: 0,
        netMrPerGame: 0,
        eloEdgePct: 2,
        performanceRating: 1500,
      }),
      makeRow({
        date: "2026-12-10",
        matches: 10,
        winRatePct: 70,
        netMr: 24,
        netMrPerGame: 2.4,
        eloEdgePct: 14.5,
        performanceRating: 1660,
      }),
      makeRow({
        date: "2026-12-09",
        matches: 1,
        winRatePct: 100,
        netMr: null,
        netMrPerGame: null,
        eloEdgePct: null,
        performanceRating: null,
      }),
      makeRow({
        date: "2026-12-11",
        matches: 4,
        winRatePct: 25,
        netMr: -16,
        netMrPerGame: -4,
        eloEdgePct: -18,
        performanceRating: 1320,
      }),
    ];

    expect(sortDailyRows(rows, "date", "descending").map((r) => r.date)).toEqual([
      "2026-12-11",
      "2026-12-10",
      "2026-12-09",
      "2026-12-08",
    ]);

    // Ties on matches=4 break by date descending (12-11 before 12-08)
    expect(sortDailyRows(rows, "matches", "descending").map((r) => r.date)).toEqual([
      "2026-12-10",
      "2026-12-11",
      "2026-12-08",
      "2026-12-09",
    ]);

    // Nulls stay last in both ascending and descending order
    expect(sortDailyRows(rows, "netMr", "descending").map((r) => r.date)).toEqual([
      "2026-12-10",
      "2026-12-08",
      "2026-12-11",
      "2026-12-09",
    ]);
    expect(sortDailyRows(rows, "netMr", "ascending").map((r) => r.date)).toEqual([
      "2026-12-11",
      "2026-12-08",
      "2026-12-10",
      "2026-12-09",
    ]);

    expect(sortDailyRows(rows, "performanceRating", "descending").map((r) => r.date)).toEqual([
      "2026-12-10",
      "2026-12-08",
      "2026-12-11",
      "2026-12-09",
    ]);

    expect(sortDailyRows(rows, "eloEdgePct", "ascending").map((r) => r.date)).toEqual([
      "2026-12-11",
      "2026-12-08",
      "2026-12-10",
      "2026-12-09",
    ]);

    // Mixed MR+LP scope (isLpOnly=false): LP-only rows (netMr: null, netLp: 150) stay after MR rows
    const mixedRows: DailyPerformanceRow[] = [
      makeRow({ date: "2026-12-07", mrMatches: 0, lpMatches: 3, netMr: null, netLp: 150 }),
      makeRow({ date: "2026-12-08", netMr: 24 }),
      makeRow({ date: "2026-12-09", netMr: -8 }),
    ];
    expect(sortDailyRows(mixedRows, "netMr", "descending", false).map((r) => r.date)).toEqual([
      "2026-12-08",
      "2026-12-09",
      "2026-12-07",
    ]);
  });
});
