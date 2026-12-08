import { describe, expect, test } from "bun:test";
import {
  computeEmaSeries,
  computeMrYAxisBounds,
  detectFatigueCliff,
  escapeHtml,
  filterMatchupRows,
  filterRivalRows,
  formatExpectedMrDeltaTooltip,
  formatRoundFinishesSummary,
  formatSignedFloat,
  gameHistoryFromSummary,
  getNextMilestone,
  selectUnlinkedProfileMr,
  sortMatchupRows,
  sortRivalRows,
} from "../src/analytics/math";
import type {
  DashboardFilters,
  MatchupRow,
  MrTrajectoryPoint,
  RivalRow,
  StaminaBucket,
  SummaryJson,
} from "../src/types";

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
    setOutcome: "WIN",
    ...overrides,
  };
}

function makeMatchupRow(overrides: Partial<MatchupRow>): MatchupRow {
  return {
    oppCharId: "ken",
    oppControlType: "classic",
    games: 10,
    wins: 5,
    losses: 5,
    draws: 0,
    winRatePct: 50,
    completedSets: 4,
    setsWon: 2,
    setsLost: 2,
    setWinRatePct: 50,
    netMr: 0,
    eloEdgePct: 0,
    eloSamples: 10,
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

    // Phase 13 point 1 initializes both EMAs to 1500
    expect(result[0]!.ema25).toBe(1500);
    expect(result[0]!.ema100).toBe(1500);
    expect(result[0]!.matchIndex).toBe(1);

    // Phase 13 point 2: alpha25 = 2/26 = 1/13 => 1500 + 26*(1/13) = 1502
    expect(result[1]!.ema25).toBe(1502);
    // alpha100 = 2/101 => 1500 + 26*(2/101) = 1500.5148... -> 1500.5
    expect(result[1]!.ema100).toBe(1500.5);

    // Phase 14 point 1 resets cleanly to 1480 instead of blending Phase 13
    expect(result[2]!.ema25).toBe(1480);
    expect(result[2]!.ema100).toBe(1480);

    // Phase 14 point 2: 1480 + 26*(1/13) = 1482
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

describe("sortMatchupRows & filterMatchupRows", () => {
  const rows: MatchupRow[] = [
    makeMatchupRow({ oppCharId: "ken", oppControlType: "classic", games: 11, netMr: -49, eloEdgePct: -27.6 }),
    makeMatchupRow({ oppCharId: "akuma", oppControlType: "classic", games: 9, netMr: 59, eloEdgePct: 41.8 }),
    makeMatchupRow({ oppCharId: "cammy", oppControlType: "classic", games: 3, netMr: 0, eloEdgePct: null }),
    makeMatchupRow({ oppCharId: "jamie", oppControlType: "modern", games: 17, netMr: 5, eloEdgePct: 1.5 }),
  ];

  test("sorts text columns via display name and keeps null numeric values last", () => {
    const byName = sortMatchupRows(rows, "oppCharId", "ascending");
    expect(byName.map((r) => r.oppCharId)).toEqual(["akuma", "cammy", "jamie", "ken"]);

    const byEdgeAsc = sortMatchupRows(rows, "eloEdgePct", "ascending");
    expect(byEdgeAsc.map((r) => r.oppCharId)).toEqual(["ken", "jamie", "akuma", "cammy"]);

    const byEdgeDesc = sortMatchupRows(rows, "eloEdgePct", "descending");
    expect(byEdgeDesc.map((r) => r.oppCharId)).toEqual(["akuma", "jamie", "ken", "cammy"]);
  });

  test("filters by search query and minimum games", () => {
    expect(filterMatchupRows(rows, "modern", 1).map((r) => r.oppCharId)).toEqual(["jamie"]);
    expect(filterMatchupRows(rows, "", 10).map((r) => r.oppCharId)).toEqual(["ken", "jamie"]);
    expect(filterMatchupRows(rows, "Aku", 5).map((r) => r.oppCharId)).toEqual(["akuma"]);
  });
});

describe("PR #11 analytics helpers (escapeHtml, fatigue cliff, rivals sort/filter)", () => {
  test("escapes HTML special characters and formats signed floats", () => {
    expect(escapeHtml(`<script>"a"&'b'</script>`)).toBe(
      "&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;",
    );
    expect(formatSignedFloat(null)).toBe("—");
    expect(formatSignedFloat(2.45, 1)).toBe("+2.5");
    expect(formatSignedFloat(-1.2, 1)).toBe("-1.2");
  });

  test("detects fatigue cliff only when both baseline and target buckets meet minGames", () => {
    const buckets: StaminaBucket[] = [
      {
        key: "1-10",
        label: "Games 1–10",
        games: 20,
        wins: 11,
        losses: 9,
        draws: 0,
        winRatePct: 55,
        sessionsReached: 2,
        netMr: 16,
        avgMrDelta: 0.8,
      },
      {
        key: "11-20",
        label: "Games 11–20",
        games: 15,
        wins: 8,
        losses: 7,
        draws: 0,
        winRatePct: 53.3,
        sessionsReached: 2,
        netMr: 6,
        avgMrDelta: 0.4,
      },
      {
        key: "21-30",
        label: "Games 21–30",
        games: 10,
        wins: 4,
        losses: 6,
        draws: 0,
        winRatePct: 40,
        sessionsReached: 1,
        netMr: -16,
        avgMrDelta: -1.6,
      },
      {
        key: "31+",
        label: "Games 31+",
        games: 2,
        wins: 0,
        losses: 2,
        draws: 0,
        winRatePct: 0,
        sessionsReached: 1,
        netMr: -16,
        avgMrDelta: -8,
      },
    ];

    expect(detectFatigueCliff(buckets, 5, 5)).toEqual({
      bucketLabel: "Games 21–30",
      dropPct: 15,
      baselineWinRatePct: 55,
      bucketWinRatePct: 40,
    });
    expect(detectFatigueCliff(buckets, 5, 20)).toBeNull();
  });

  test("sorts and filters Regional Rival rows by name, CFN ID, and character", () => {
    const rivals: RivalRow[] = [
      {
        cfnId: 1002,
        latestName: "Zeta",
        aliasCount: 1,
        primaryCharId: "ken",
        primaryControlType: "classic",
        games: 8,
        wins: 5,
        losses: 3,
        draws: 0,
        winRatePct: 62.5,
        completedSets: 3,
        setsWon: 2,
        setsLost: 1,
        setWinRatePct: 66.7,
        netMr: 14,
        lastOppMr: 1510,
        firstSeenAt: 1795500000,
        lastSeenAt: 1796000000,
        lifeGames: 12,
        lifeWins: 7,
        lifeLosses: 5,
        lifeDraws: 0,
        lifeWinRatePct: 58.3,
        lifeNetMr: 20,
      },
      {
        cfnId: 1001,
        latestName: "Alpha",
        aliasCount: 2,
        primaryCharId: "akuma",
        primaryControlType: "modern",
        games: 4,
        wins: 1,
        losses: 3,
        draws: 0,
        winRatePct: 25,
        completedSets: 2,
        setsWon: 0,
        setsLost: 2,
        setWinRatePct: 0,
        netMr: -18,
        lastOppMr: 1540,
        firstSeenAt: 1795400000,
        lastSeenAt: 1796100000,
        lifeGames: 4,
        lifeWins: 1,
        lifeLosses: 3,
        lifeDraws: 0,
        lifeWinRatePct: 25,
        lifeNetMr: -18,
      },
    ];

    expect(sortRivalRows(rivals, "latestName", "ascending").map((r) => r.cfnId)).toEqual([
      1001,
      1002,
    ]);
    expect(sortRivalRows(rivals, "netMr", "descending").map((r) => r.cfnId)).toEqual([
      1002,
      1001,
    ]);
    expect(filterRivalRows(rivals, "1001", 1).map((r) => r.latestName)).toEqual(["Alpha"]);
    expect(filterRivalRows(rivals, "ken", 5).map((r) => r.latestName)).toEqual(["Zeta"]);
  });

  test("selectUnlinkedProfileMr respects linked state and active dashboard filters", () => {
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

    expect(selectUnlinkedProfileMr({ latestProfileMr: unlinkedSnap }, baseFilters)).toEqual(
      unlinkedSnap,
    );
    expect(
      selectUnlinkedProfileMr(
        { latestProfileMr: { ...unlinkedSnap, linkedToLatestMatch: true } },
        baseFilters,
      ),
    ).toBeNull();
    expect(
      selectUnlinkedProfileMr(
        { latestProfileMr: unlinkedSnap },
        { ...baseFilters, charId: "ken" },
      ),
    ).toBeNull();
    expect(
      selectUnlinkedProfileMr(
        { latestProfileMr: unlinkedSnap },
        { ...baseFilters, phaseId: 13 },
      ),
    ).toBeNull();
    expect(
      selectUnlinkedProfileMr(
        { latestProfileMr: unlinkedSnap },
        { ...baseFilters, oppControlType: "modern" },
      ),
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

  test("gameHistoryFromSummary hydrates rows and deduplicates sessions", () => {
    const baseSummary: SummaryJson = {
      v: 1,
      generatedAt: "2026-12-08T00:00:00.000Z",
      player: { cfnId: 1155748759, mainChar: "ryu" },
      totals: {
        matches: 10,
        wins: 6,
        losses: 4,
        draws: 0,
        winRatePct: 60,
        sets: 5,
        sessions: 2,
        uniqueOpponents: 4,
        firstMatchAt: 1796000000,
        lastMatchAt: 1796002000,
      },
      activePhase: {
        phaseId: 14,
        season: 4,
        name: "Phase 14",
        patchVersion: "4.02",
        startsAt: 1795000000,
        endsAt: null,
        matchesPlayed: 4,
        wins: 3,
        losses: 1,
        draws: 0,
        winRatePct: 75,
        startingMr: 1500,
        currentMr: 1516,
        peakMr: 1516,
        lowMr: 1492,
        netMr: 16,
      },
      activePhaseScope: { charId: "ryu", phaseId: 14 },
      phases: [],
      characters: [],
      topMatchups: [],
    };

    expect(gameHistoryFromSummary(baseSummary)).toBeNull();
    expect(gameHistoryFromSummary({ ...baseSummary, recentMatches: [] })?.page.rows).toEqual([]);

    const hydrated = gameHistoryFromSummary({
      ...baseSummary,
      recentMatches: [
        {
          replayId: "R2",
          playedAt: 1796002000,
          phaseId: 14,
          phaseName: "Phase 14",
          patchVersion: "4.02",
          sessionId: "sess_1",
          setId: "set_1",
          gameInSet: 2,
          setOutcome: "WIN",
          myCharId: "ryu",
          mySide: 1,
          result: 1,
          roundsWon: 2,
          roundsLost: 0,
          roundFinishes: '["W:KO","W:SA3"]',
          ratingType: "MR",
          myMrBefore: 1508,
          myMrAfter: 1516,
          mrDelta: 8,
          myLpBefore: 30000,
          myLpAfter: 30250,
          lpDelta: 250,
          oppCfnId: 9001,
          oppNameSnapshot: "RivalA",
          oppLatestName: "RivalA",
          oppCharId: "ken",
          oppControlType: "classic",
          oppMr: 1500,
          oppLp: 40000,
          oppLifeGames: 2,
          oppLifeWins: 2,
          oppLifeLosses: 0,
          oppLifeDraws: 0,
          oppLifeNetMr: 16,
          oppAliasCount: 1,
          sessionStartedAt: 1796001000,
          sessionEndedAt: 1796002000,
          sessionGames: 2,
          sessionWins: 2,
          sessionLosses: 0,
          sessionDraws: 0,
          sessionNetMr: 16,
        },
        {
          replayId: "R1",
          playedAt: 1796001000,
          phaseId: 14,
          phaseName: "Phase 14",
          patchVersion: "4.02",
          sessionId: "sess_1",
          setId: "set_1",
          gameInSet: 1,
          setOutcome: "WIN",
          myCharId: "ryu",
          mySide: 1,
          result: 1,
          roundsWon: 2,
          roundsLost: 1,
          roundFinishes: '["L:KO","W:KO","W:KO"]',
          ratingType: "MR",
          myMrBefore: 1500,
          myMrAfter: 1508,
          mrDelta: 8,
          myLpBefore: 29750,
          myLpAfter: 30000,
          lpDelta: 250,
          oppCfnId: 9001,
          oppNameSnapshot: "RivalA",
          oppLatestName: "RivalA",
          oppCharId: "ken",
          oppControlType: "classic",
          oppMr: 1500,
          oppLp: 40000,
          oppLifeGames: 2,
          oppLifeWins: 2,
          oppLifeLosses: 0,
          oppLifeDraws: 0,
          oppLifeNetMr: 16,
          oppAliasCount: 1,
          sessionStartedAt: 1796001000,
          sessionEndedAt: 1796002000,
          sessionGames: 2,
          sessionWins: 2,
          sessionLosses: 0,
          sessionDraws: 0,
          sessionNetMr: 16,
        },
      ],
    });

    expect(hydrated).not.toBeNull();
    expect(hydrated!.summary).toEqual({
      totalMatches: 4,
      wins: 3,
      losses: 1,
      draws: 0,
      netMr: 16,
      pinnedRival: null,
    });
    expect(hydrated!.page.rows).toHaveLength(2);
    expect(Object.keys(hydrated!.page.sessions)).toEqual(["sess_1"]);
    expect(hydrated!.page.sessions.sess_1!.netMr).toBe(16);
  });
});
