import { describe, expect, test } from "bun:test";
import {
  MATCH_RESULT,
  computeDailyPerformance,
  expectedWinRate,
  formatLocalDateKey,
  localDayEpochBounds,
  resolveLocalTimeZone,
  type DailyLpMatchInput,
  type DailyMatchInput,
} from "../src";

function mrMatch(overrides: Partial<DailyMatchInput> = {}): DailyMatchInput {
  return {
    replayId: "R1",
    playedAt: Date.UTC(2026, 11, 10, 12, 0, 0) / 1000,
    phaseId: 14,
    myCharId: "ryu",
    mr: 1508,
    mrBefore: 1500,
    mrDelta: 8,
    result: MATCH_RESULT.WIN,
    oppMr: 1500,
    ...overrides,
  };
}

function lpMatch(overrides: Partial<DailyLpMatchInput> = {}): DailyLpMatchInput {
  return {
    replayId: "LP1",
    playedAt: Date.UTC(2026, 11, 9, 12, 0, 0) / 1000,
    phaseId: 14,
    myCharId: "ryu",
    lp: 24050,
    lpBefore: 24000,
    lpDelta: 50,
    result: MATCH_RESULT.WIN,
    oppLp: 24100,
    ...overrides,
  };
}

describe("Local timezone bucketing & DST-safe day bounds", () => {
  test("resolveLocalTimeZone validates IANA names and falls back safely", () => {
    expect(resolveLocalTimeZone("Pacific/Auckland")).toBe("Pacific/Auckland");
    expect(resolveLocalTimeZone("UTC")).toBe("UTC");
    expect(resolveLocalTimeZone().length).toBeGreaterThan(0);

    expect(() => resolveLocalTimeZone("")).toThrow(RangeError);
    expect(() => resolveLocalTimeZone("   ")).toThrow(RangeError);
    expect(() => resolveLocalTimeZone("Mars/Olympus_Mons")).toThrow(RangeError);
  });

  test("formatLocalDateKey separates UTC vs Pacific/Auckland across midnight", () => {
    // 2026-12-10 11:30:00 UTC == 2026-12-11 00:30:00 NZDT (+13:00)
    const epochSec = Math.floor(Date.UTC(2026, 11, 10, 11, 30, 0) / 1000);
    expect(formatLocalDateKey(epochSec, "UTC")).toBe("2026-12-10");
    expect(formatLocalDateKey(epochSec, "Pacific/Auckland")).toBe("2026-12-11");

    expect(() => formatLocalDateKey(Number.NaN, "UTC")).toThrow(RangeError);
    expect(() => formatLocalDateKey(Number.POSITIVE_INFINITY, "UTC")).toThrow(RangeError);
  });

  test("localDayEpochBounds computes exact 24h, 23h spring-forward, and 25h fall-back days in Pacific/Auckland", () => {
    // Standard NZDT day (2026-12-10) = 24 hours (86,400s)
    const normal = localDayEpochBounds("2026-12-10", "Pacific/Auckland");
    expect(normal.fromTs).toBe(Date.UTC(2026, 11, 9, 11, 0, 0) / 1000);
    expect(normal.toTs).toBe(Date.UTC(2026, 11, 10, 11, 0, 0) / 1000 - 1);
    expect(normal.toTs - normal.fromTs + 1).toBe(86_400);

    // NZ DST spring-forward: 2026-09-27 (02:00 NZST -> 03:00 NZDT) = 23 hours (82,800s)
    const spring = localDayEpochBounds("2026-09-27", "Pacific/Auckland");
    expect(spring.fromTs).toBe(Date.UTC(2026, 8, 26, 12, 0, 0) / 1000);
    expect(spring.toTs).toBe(Date.UTC(2026, 8, 27, 11, 0, 0) / 1000 - 1);
    expect(spring.toTs - spring.fromTs + 1).toBe(82_800);
    expect(formatLocalDateKey(spring.fromTs, "Pacific/Auckland")).toBe("2026-09-27");
    expect(formatLocalDateKey(spring.toTs, "Pacific/Auckland")).toBe("2026-09-27");

    // NZ DST fall-back: 2026-04-05 (03:00 NZDT -> 02:00 NZST) = 25 hours (90,000s)
    const fall = localDayEpochBounds("2026-04-05", "Pacific/Auckland");
    expect(fall.fromTs).toBe(Date.UTC(2026, 3, 4, 11, 0, 0) / 1000);
    expect(fall.toTs).toBe(Date.UTC(2026, 3, 5, 12, 0, 0) / 1000 - 1);
    expect(fall.toTs - fall.fromTs + 1).toBe(90_000);
    expect(formatLocalDateKey(fall.fromTs, "Pacific/Auckland")).toBe("2026-04-05");
    expect(formatLocalDateKey(fall.toTs, "Pacific/Auckland")).toBe("2026-04-05");

    // Browser-local fallback (no explicit timeZone) still spans local midnight-to-midnight
    const runtimeLocal = localDayEpochBounds("2026-12-10");
    expect(runtimeLocal.toTs).toBeGreaterThan(runtimeLocal.fromTs);

    // Invalid calendar dates
    expect(() => localDayEpochBounds("2026-02-29", "UTC")).toThrow(RangeError);
    expect(() => localDayEpochBounds("2026-02-30", "UTC")).toThrow(RangeError);
    expect(() => localDayEpochBounds("2026-13-01", "UTC")).toThrow(RangeError);
    expect(() => localDayEpochBounds("12-10-2026", "UTC")).toThrow(RangeError);
  });
});

describe("computeDailyPerformance", () => {
  test("handles empty input gracefully", () => {
    const res = computeDailyPerformance([], [], {
      timeZone: "Pacific/Auckland",
      nowMs: Date.UTC(2026, 11, 13, 0, 0, 0),
    });

    expect(res.timeZone).toBe("Pacific/Auckland");
    expect(res.todayDate).toBe("2026-12-13");
    expect(res.days).toEqual([]);
    expect(res.latestDay).toBeNull();
    expect(res.latestDayIsToday).toBe(false);
    expect(res.summary).toEqual({
      activeDays: 0,
      greenDays: 0,
      redDays: 0,
      flatDays: 0,
      avgGamesPerDay: null,
      avgNetMrPerDay: null,
      bestDay: null,
      worstDay: null,
      currentGreenStreak: 0,
      bestGreenStreak: 0,
    });
  });

  test("computes Net MR, range, Elo edge, TPR, and low-sample flag from unsorted input", () => {
    // 2026-12-10 NZDT (all within 2026-12-09 11:00Z .. 2026-12-10 10:59:59Z)
    const matches: DailyMatchInput[] = [
      // Out of order intentionally
      mrMatch({
        replayId: "M5",
        playedAt: Date.UTC(2026, 11, 10, 9, 0, 0) / 1000,
        mrBefore: 1510,
        mr: 1516,
        mrDelta: 6,
        oppMr: 1620,
        result: MATCH_RESULT.WIN,
      }),
      mrMatch({
        replayId: "M1",
        playedAt: Date.UTC(2026, 11, 9, 12, 0, 0) / 1000,
        mrBefore: 1500,
        mr: 1509,
        mrDelta: 9,
        oppMr: 1550,
        result: MATCH_RESULT.WIN,
      }),
      mrMatch({
        replayId: "M3",
        playedAt: Date.UTC(2026, 11, 10, 1, 0, 0) / 1000,
        mrBefore: 1517,
        mr: 1510,
        mrDelta: -7,
        oppMr: 1560,
        result: MATCH_RESULT.LOSS,
      }),
      mrMatch({
        replayId: "M2",
        playedAt: Date.UTC(2026, 11, 9, 13, 0, 0) / 1000,
        mrBefore: 1509,
        mr: 1517,
        mrDelta: 8,
        oppMr: 1520,
        result: MATCH_RESULT.WIN,
      }),
      mrMatch({
        replayId: "M4",
        playedAt: Date.UTC(2026, 11, 10, 2, 0, 0) / 1000,
        mrBefore: 1510,
        mr: 1510,
        mrDelta: 0,
        oppMr: 1510,
        result: MATCH_RESULT.DRAW,
      }),
    ];

    const res = computeDailyPerformance(matches, [], {
      timeZone: "Pacific/Auckland",
      nowMs: Date.UTC(2026, 11, 10, 10, 0, 0),
    });

    expect(res.todayDate).toBe("2026-12-10");
    expect(res.latestDayIsToday).toBe(true);
    expect(res.days).toHaveLength(1);

    const day = res.days[0]!;
    expect(day.date).toBe("2026-12-10");
    expect(day.matches).toBe(5);
    expect(day.mrMatches).toBe(5);
    expect(day.lpMatches).toBe(0);
    expect(day.wins).toBe(3);
    expect(day.losses).toBe(1);
    expect(day.draws).toBe(1);
    expect(day.winRatePct).toBe(60);
    expect(day.netMr).toBe(16);
    expect(day.settledMrMatches).toBe(5);
    expect(day.unsettledMrMatches).toBe(0);
    expect(day.netMrPerGame).toBe(3.2);
    expect(day.startMr).toBe(1500);
    expect(day.endMr).toBe(1516);
    expect(day.peakMr).toBe(1517);
    expect(day.lowMr).toBe(1500);
    expect(day.hasPhaseBoundary).toBe(false);
    expect(day.hasMultiChar).toBe(false);
    expect(day.eloEligibleMatches).toBe(5);
    expect(day.isLowSample).toBe(false);

    // Elo math checks: actualScore = (3 + 0.5) / 5 = 0.7 (70%)
    const expectedAvg =
      (expectedWinRate(1500, 1550) +
        expectedWinRate(1509, 1520) +
        expectedWinRate(1517, 1560) +
        expectedWinRate(1510, 1510) +
        expectedWinRate(1510, 1620)) /
      5;
    expect(day.expectedWinRatePct).toBe(Math.round(expectedAvg * 1000) / 10);
    expect(day.eloEdgePct).toBe(Math.round((0.7 - expectedAvg) * 1000) / 10);

    // avgOppMr = (1550 + 1520 + 1560 + 1510 + 1620) / 5 = 1552
    // PR = 1552 + 400 * ((3 - 1) / 5) = 1552 + 160 = 1712
    expect(day.avgOppMr).toBe(1552);
    expect(day.performanceRating).toBe(1712);
  });

  test("marks isLowSample true when eloEligibleMatches is between 1 and 4 and avoids -0", () => {
    const res = computeDailyPerformance(
      [
        mrMatch({
          replayId: "A1",
          mrBefore: 1500,
          mr: 1508,
          mrDelta: 8,
          oppMr: 1500,
          result: MATCH_RESULT.WIN,
        }),
        mrMatch({
          replayId: "A2",
          playedAt: Date.UTC(2026, 11, 10, 12, 5, 0) / 1000,
          mrBefore: 1508,
          mr: 1500,
          mrDelta: -8,
          oppMr: 1500,
          result: MATCH_RESULT.LOSS,
        }),
      ],
      [],
      { timeZone: "UTC", nowMs: Date.UTC(2026, 11, 10, 15, 0, 0) },
    );

    const day = res.days[0]!;
    expect(day.isLowSample).toBe(true);
    expect(day.netMr).toBe(0);
    expect(Object.is(day.netMr, -0)).toBe(false);
    expect(Object.is(day.netMrPerGame, -0)).toBe(false);
    expect(Object.is(day.eloEdgePct, -0)).toBe(false);
    expect(res.summary.flatDays).toBe(1);
    expect(res.summary.currentGreenStreak).toBe(0);
  });

  test("isolates intra-phase MR deltas across phase resets and multi-character days", () => {
    const dayTs = Date.UTC(2026, 11, 10, 5, 0, 0) / 1000;
    const phaseBoundary = computeDailyPerformance(
      [
        mrMatch({
          replayId: "P13_LAST",
          playedAt: dayTs,
          phaseId: 13,
          mrBefore: 1620,
          mr: 1628,
          mrDelta: 8,
          oppMr: 1620,
          result: MATCH_RESULT.WIN,
        }),
        mrMatch({
          replayId: "P14_FIRST",
          playedAt: dayTs + 3600,
          phaseId: 14,
          mrBefore: 1500,
          mr: 1492,
          mrDelta: -8,
          oppMr: 1500,
          result: MATCH_RESULT.LOSS,
        }),
      ],
      [],
      { timeZone: "UTC" },
    );

    const pDay = phaseBoundary.days[0]!;
    expect(pDay.hasPhaseBoundary).toBe(true);
    expect(pDay.hasMultiChar).toBe(false);
    expect(pDay.netMr).toBe(0);
    expect(pDay.startMr).toBeNull();
    expect(pDay.endMr).toBeNull();
    expect(pDay.peakMr).toBeNull();
    expect(pDay.lowMr).toBeNull();
    expect(pDay.phaseIds).toEqual([13, 14]);

    const multiChar = computeDailyPerformance(
      [
        mrMatch({
          replayId: "RYU1",
          playedAt: dayTs,
          myCharId: "ryu",
          mrBefore: 1600,
          mr: 1608,
          mrDelta: 8,
          oppMr: 1600,
          result: MATCH_RESULT.WIN,
        }),
        mrMatch({
          replayId: "KEN1",
          playedAt: dayTs + 600,
          myCharId: "ken",
          mrBefore: 1500,
          mr: 1509,
          mrDelta: 9,
          oppMr: 1520,
          result: MATCH_RESULT.WIN,
        }),
      ],
      [],
      { timeZone: "UTC" },
    );

    const cDay = multiChar.days[0]!;
    expect(cDay.hasMultiChar).toBe(true);
    expect(cDay.netMr).toBe(17);
    expect(cDay.startMr).toBeNull();
    expect(cDay.endMr).toBeNull();
    expect(cDay.charIds).toEqual(["ken", "ryu"]);
  });

  test("handles unsettled tail matches without fabricating deltas or breaking green streaks", () => {
    const res = computeDailyPerformance(
      [
        mrMatch({
          replayId: "D1",
          playedAt: Date.UTC(2026, 11, 9, 10, 0, 0) / 1000,
          mrDelta: 12,
          result: MATCH_RESULT.WIN,
        }),
        mrMatch({
          replayId: "D2_TAIL",
          playedAt: Date.UTC(2026, 11, 10, 10, 0, 0) / 1000,
          mrBefore: 1512,
          mr: 1512,
          mrDelta: null,
          oppMr: 1530,
          result: MATCH_RESULT.WIN,
        }),
      ],
      [],
      { timeZone: "UTC", nowMs: Date.UTC(2026, 11, 10, 12, 0, 0) },
    );

    expect(res.days).toHaveLength(2);
    const tailDay = res.days[1]!;
    expect(tailDay.netMr).toBeNull();
    expect(tailDay.settledMrMatches).toBe(0);
    expect(tailDay.unsettledMrMatches).toBe(1);
    expect(tailDay.netMrPerGame).toBeNull();
    // Unsettled match still has mrBefore & oppMr, so Elo edge/PR are available
    expect(tailDay.eloEligibleMatches).toBe(1);
    expect(tailDay.performanceRating).toBe(1930);

    // Unsettled day neither increments nor resets the prior green streak
    expect(res.summary.greenDays).toBe(1);
    expect(res.summary.redDays).toBe(0);
    expect(res.summary.flatDays).toBe(0);
    expect(res.summary.currentGreenStreak).toBe(1);
    expect(res.summary.bestGreenStreak).toBe(1);
    expect(res.summary.avgNetMrPerDay).toBe(12);
    expect(res.summary.avgGamesPerDay).toBe(1);
  });

  test("returns null Elo fields on LP-only days without throwing and preserves LP metrics", () => {
    const res = computeDailyPerformance(
      [],
      [
        lpMatch({
          replayId: "LP_A",
          playedAt: Date.UTC(2026, 11, 8, 10, 0, 0) / 1000,
          lpBefore: 24000,
          lp: 24050,
          lpDelta: 50,
          result: MATCH_RESULT.WIN,
        }),
        lpMatch({
          replayId: "LP_B",
          playedAt: Date.UTC(2026, 11, 8, 10, 5, 0) / 1000,
          lpBefore: 24050,
          lp: 24100,
          lpDelta: 50,
          result: MATCH_RESULT.WIN,
        }),
      ],
      { timeZone: "UTC", nowMs: Date.UTC(2026, 11, 9, 10, 0, 0) },
    );

    expect(res.days).toHaveLength(1);
    const day = res.days[0]!;
    expect(day.matches).toBe(2);
    expect(day.mrMatches).toBe(0);
    expect(day.lpMatches).toBe(2);
    expect(day.netMr).toBeNull();
    expect(day.netLp).toBe(100);
    expect(day.settledLpMatches).toBe(2);
    expect(day.startLp).toBe(24000);
    expect(day.endLp).toBe(24100);
    expect(day.eloEligibleMatches).toBe(0);
    expect(day.expectedWinRatePct).toBeNull();
    expect(day.eloEdgePct).toBeNull();
    expect(day.avgOppMr).toBeNull();
    expect(day.performanceRating).toBeNull();
    expect(day.isLowSample).toBe(false);

    expect(res.summary.greenDays).toBe(1);
    expect(res.summary.currentGreenStreak).toBe(1);
    expect(res.summary.bestDay?.date).toBe("2026-12-08");
    expect(res.summary.worstDay?.date).toBe("2026-12-08");
    expect(res.summary.avgNetMrPerDay).toBeNull();
  });

  test("computes green streaks, bestDay, and worstDay with Elo edge & date tie-breakers", () => {
    const res = computeDailyPerformance(
      [
        // Day 1: +8 MR vs weaker opp (negative/small edge)
        mrMatch({
          replayId: "D1",
          playedAt: Date.UTC(2026, 11, 1, 12, 0, 0) / 1000,
          mrBefore: 1600,
          mr: 1608,
          mrDelta: 8,
          oppMr: 1500,
          result: MATCH_RESULT.WIN,
        }),
        // Day 2: +8 MR vs stronger opp (higher edge -> wins bestDay tie-break over Day 1)
        mrMatch({
          replayId: "D2",
          playedAt: Date.UTC(2026, 11, 2, 12, 0, 0) / 1000,
          mrBefore: 1608,
          mr: 1616,
          mrDelta: 8,
          oppMr: 1700,
          result: MATCH_RESULT.WIN,
        }),
        // Day 3: -8 MR loss (breaks streak)
        mrMatch({
          replayId: "D3",
          playedAt: Date.UTC(2026, 11, 3, 12, 0, 0) / 1000,
          mrBefore: 1616,
          mr: 1608,
          mrDelta: -8,
          oppMr: 1616,
          result: MATCH_RESULT.LOSS,
        }),
        // Day 4: +5 MR win (new current streak = 1)
        mrMatch({
          replayId: "D4",
          playedAt: Date.UTC(2026, 11, 4, 12, 0, 0) / 1000,
          mrBefore: 1608,
          mr: 1613,
          mrDelta: 5,
          oppMr: 1600,
          result: MATCH_RESULT.WIN,
        }),
      ],
      [],
      { timeZone: "UTC", nowMs: Date.UTC(2026, 11, 5, 0, 0, 0) },
    );

    expect(res.summary.activeDays).toBe(4);
    expect(res.summary.greenDays).toBe(3);
    expect(res.summary.redDays).toBe(1);
    expect(res.summary.flatDays).toBe(0);
    expect(res.summary.bestGreenStreak).toBe(2);
    expect(res.summary.currentGreenStreak).toBe(1);
    expect(res.summary.bestDay?.date).toBe("2026-12-02");
    expect(res.summary.worstDay?.date).toBe("2026-12-03");
    expect(res.summary.avgNetMrPerDay).toBe(3.3); // (8 + 8 - 8 + 5) / 4 = 3.25 -> 3.3
  });
});
