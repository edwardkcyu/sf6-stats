import { describe, expect, test } from "bun:test";
import {
  computeEmaSeries,
  computeLpEmaSeries,
  computeLpYAxisBounds,
  computeMrYAxisBounds,
  escapeHtml,
  formatExpectedMrDeltaTooltip,
  formatRelativeTimeAgo,
  formatRoundFinishesSummary,
  getNextMilestone,
  selectUnlinkedProfileMr,
} from "../src/analytics/math";
import type { DashboardFilters, LpTrajectoryPoint, MrTrajectoryPoint } from "../src/types";

function makeMrPoint(overrides: Partial<MrTrajectoryPoint>): MrTrajectoryPoint {
  return {
    replayId: "R1",
    playedAt: 1795591272,
    phaseId: 14,
    phaseName: "Phase 14",
    patchVersion: "4.02",
    myCharId: "ryu",
    mr: 1500,
    mrBefore: 1492,
    mrDelta: 8,
    result: 1,
    oppCharId: "ken",
    oppControlType: "classic",
    oppMr: 1500,
    ...overrides,
  };
}

function makeLpPoint(overrides: Partial<LpTrajectoryPoint>): LpTrajectoryPoint {
  return {
    replayId: "L1",
    playedAt: 1795591272,
    phaseId: 14,
    phaseName: "Phase 14",
    patchVersion: "4.02",
    myCharId: "ryu",
    lp: 20000,
    lpBefore: 19950,
    lpDelta: 50,
    result: 1,
    oppCharId: "ken",
    oppControlType: "classic",
    oppLp: 20000,
    ...overrides,
  };
}

describe("computeEmaSeries", () => {
  test("returns empty array for empty input", () => {
    expect(computeEmaSeries([])).toEqual([]);
  });

  test("computes exact 25-match and 100-match EMA and resets at phase boundaries", () => {
    const points: MrTrajectoryPoint[] = [
      makeMrPoint({ replayId: "A1", phaseId: 13, mr: 1500 }),
      makeMrPoint({ replayId: "A2", phaseId: 13, mr: 1526 }),
      makeMrPoint({ replayId: "B1", phaseId: 14, mr: 1480 }),
      makeMrPoint({ replayId: "B2", phaseId: 14, mr: 1506 }),
    ];

    const result = computeEmaSeries(points, 25, 100);
    expect(result).toHaveLength(4);

    expect(result[0]!.ema25).toBe(1500);
    expect(result[0]!.ema100).toBe(1500);
    expect(result[0]!.matchIndex).toBe(1);

    expect(result[1]!.ema25).toBe(1502);
    expect(result[1]!.ema100).toBe(1500.5);

    expect(result[2]!.ema25).toBe(1480);
    expect(result[2]!.ema100).toBe(1480);

    expect(result[3]!.ema25).toBe(1482);
  });

  test("isolates EMA state per character when interleaved in the same phase", () => {
    const points: MrTrajectoryPoint[] = [
      makeMrPoint({ replayId: "R1", phaseId: 14, myCharId: "ryu", mr: 1600 }),
      makeMrPoint({ replayId: "K1", phaseId: 14, myCharId: "ken", mr: 1200 }),
      makeMrPoint({ replayId: "R2", phaseId: 14, myCharId: "ryu", mr: 1626 }),
    ];
    const result = computeEmaSeries(points, 25, 100);
    expect(result[0]!.ema25).toBe(1600);
    expect(result[1]!.ema25).toBe(1200);
    expect(result[2]!.ema25).toBe(1602);
  });
});

describe("computeLpEmaSeries & computeLpYAxisBounds", () => {
  test("computes 25-match LP EMA isolated per character", () => {
    expect(computeLpEmaSeries([])).toEqual([]);

    const points: LpTrajectoryPoint[] = [
      makeLpPoint({ replayId: "L1", myCharId: "ryu", lp: 20000 }),
      makeLpPoint({ replayId: "L2", myCharId: "ken", lp: 10000 }),
      makeLpPoint({ replayId: "L3", myCharId: "ryu", lp: 20130 }),
    ];
    const result = computeLpEmaSeries(points, 25);
    expect(result[0]!.ema25).toBe(20000);
    expect(result[1]!.ema25).toBe(10000);
    // alpha = 2/26 = 1/13 => 20000 + 130*(1/13) = 20010
    expect(result[2]!.ema25).toBe(20010);
  });

  test("frames LP Y-axis bounds in 500-LP steps with zero floor", () => {
    expect(computeLpYAxisBounds([])).toEqual({ min: 0, max: 25000 });
    expect(computeLpYAxisBounds([200, 400])).toEqual({ min: 0, max: 1000 });
    expect(computeLpYAxisBounds([19200, 20300])).toEqual({ min: 18500, max: 21000 });
  });
});

describe("computeMrYAxisBounds", () => {
  test("frames sub-1500 ranges tightly when showAllMasterBands is false", () => {
    expect(computeMrYAxisBounds([1239, 1277, 1322], false)).toEqual({
      min: 1200,
      max: 1350,
    });
  });

  test("expands to 1450..1850 when showAllMasterBands is true", () => {
    expect(computeMrYAxisBounds([1239, 1322], true)).toEqual({
      min: 1225,
      max: 1850,
    });
    expect(computeMrYAxisBounds([1550, 1760], true)).toEqual({
      min: 1450,
      max: 1850,
    });
  });

  test("handles empty input cleanly", () => {
    expect(computeMrYAxisBounds([], false)).toEqual({ min: 1450, max: 1850 });
  });
});

describe("getNextMilestone", () => {
  test("returns appropriate next Master League tier across all bands", () => {
    expect(getNextMilestone(null)).toBeNull();
    expect(getNextMilestone(1252)).toEqual({ label: "Master", target: 1500, remaining: 248 });
    expect(getNextMilestone(1550)).toEqual({ label: "High Master", target: 1600, remaining: 50 });
    expect(getNextMilestone(1650)).toEqual({ label: "Grand Master", target: 1700, remaining: 50 });
    expect(getNextMilestone(1799)).toEqual({
      label: "Ultimate Master",
      target: 1800,
      remaining: 1,
    });
    expect(getNextMilestone(1800)).toBeNull();
  });
});

describe("escapeHtml & formatRelativeTimeAgo", () => {
  test("escapes HTML special characters", () => {
    expect(escapeHtml(`<script>"a"&'b'</script>`)).toBe(
      "&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;",
    );
  });

  test("formats relative sync ages cleanly", () => {
    const now = 1_796_000_000_000;
    expect(formatRelativeTimeAgo(null, now)).toBe("Never");
    expect(formatRelativeTimeAgo(Number.NaN, now)).toBe("Never");
    expect(formatRelativeTimeAgo(now - 10_000, now)).toBe("just now");
    expect(formatRelativeTimeAgo(now + 5_000, now)).toBe("just now");
    expect(formatRelativeTimeAgo(now - 5 * 60_000, now)).toContain("5");
    expect(formatRelativeTimeAgo(now - 3 * 3_600_000, now)).toContain("3");
    expect(formatRelativeTimeAgo(now - 2 * 86_400_000, now)).toContain("2");
    expect(formatRelativeTimeAgo(now - 45 * 86_400_000, now)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("selectUnlinkedProfileMr", () => {
  test("respects linked state and active dashboard filters", () => {
    const baseFilters: DashboardFilters = {
      charId: "ryu",
      phaseId: 14,
      patchVersion: "all",
      oppControlType: "all",
      dateFrom: "",
      dateTo: "",
    };

    const unlinkedSnap = {
      charId: "ryu",
      phaseId: 14,
      masterRating: 1310,
      masterRatingRanking: 490000,
      leaguePoint: 35500,
      leagueRank: 36,
      capturedAt: 1796600000,
      linkedToLatestMatch: false,
    };

    expect(selectUnlinkedProfileMr(unlinkedSnap, baseFilters)).toEqual(unlinkedSnap);
    expect(
      selectUnlinkedProfileMr({ ...unlinkedSnap, linkedToLatestMatch: true }, baseFilters),
    ).toBeNull();
    expect(
      selectUnlinkedProfileMr(unlinkedSnap, { ...baseFilters, charId: "ken" }),
    ).toBeNull();
    expect(
      selectUnlinkedProfileMr(unlinkedSnap, { ...baseFilters, phaseId: 13 }),
    ).toBeNull();
    expect(
      selectUnlinkedProfileMr(unlinkedSnap, { ...baseFilters, oppControlType: "modern" }),
    ).toBeNull();
  });
});

describe("Game History analytics helpers", () => {
  test("formatRoundFinishesSummary parses JSON arrays and handles invalid/empty inputs", () => {
    expect(formatRoundFinishesSummary('["W:KO","L:OD","W:SA3"]')).toBe("W:KO · L:OD · W:SA3");
    expect(formatRoundFinishesSummary(null)).toBe("");
    expect(formatRoundFinishesSummary("")).toBe("");
    expect(formatRoundFinishesSummary("not-json")).toBe("");
    expect(formatRoundFinishesSummary('{"a":1}')).toBe("");
    expect(formatRoundFinishesSummary("[]")).toBe("");
  });

  test("formatExpectedMrDeltaTooltip handles MR, unsettled tail, LP, and missing ratings", () => {
    expect(
      formatExpectedMrDeltaTooltip({
        ratingType: "MR",
        myMrBefore: 1500,
        myMrAfter: 1508,
        mrDelta: 8,
        oppMr: 1500,
        result: 1,
      }),
    ).toBe("Expected: +8 MR (50.0% win prob)");

    expect(
      formatExpectedMrDeltaTooltip({
        ratingType: "MR",
        myMrBefore: 1500,
        myMrAfter: null,
        mrDelta: null,
        oppMr: 1500,
        result: 1,
      }),
    ).toBe("Awaiting next match or Buckler /play capture");

    expect(
      formatExpectedMrDeltaTooltip({
        ratingType: "LP",
        myMrBefore: null,
        myMrAfter: null,
        mrDelta: null,
        oppMr: null,
        result: 1,
      }),
    ).toBeNull();

    expect(
      formatExpectedMrDeltaTooltip({
        ratingType: "MR",
        myMrBefore: 1500,
        myMrAfter: 1508,
        mrDelta: 8,
        oppMr: null,
        result: 1,
      }),
    ).toBeNull();
  });
});
