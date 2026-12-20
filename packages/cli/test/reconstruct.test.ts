import { describe, expect, test } from "bun:test";
import {
  MATCH_RESULT,
  RANK_CODE,
  SESSION_GAP_SECONDS,
  SET_MAX_GAP_SECONDS,
  type ArchiveMatch,
  type PrivateNotes,
  type RatingSnapshot,
} from "@sf6-stats/shared";
import {
  applyPrivateNotesToDatabase,
  loadPhaseDefinitions,
  openDatabase,
  seedPhases,
} from "../src/db";
import {
  buildFt2Sets,
  classifySetOutcome,
  clusterSessions,
  computeMatchRatings,
  computeSessionId,
  reconcileSessionNotes,
  reconstructDatabase,
  reconstructMatches,
  sortMatchesChronologically,
} from "../src/engine";

function makeMatch(overrides: Partial<ArchiveMatch> = {}): ArchiveMatch {
  return {
    v: 1,
    replay_id: "RPL_DEFAULT",
    played_at: 1785550000,
    phase_id: 13,
    my_cfn_id: 1155748759,
    my_char_id: "ryu",
    my_control_type: "classic",
    my_side: 1,
    result: MATCH_RESULT.WIN,
    rounds_won: 2,
    rounds_lost: 0,
    round_finishes: ["W:KO", "W:SA3"],
    rating_type: "MR",
    my_mr_reported: 1600,
    my_lp_reported: null,
    my_rank_code: RANK_CODE.HIGH_MASTER,
    opp_cfn_id: 2111111111,
    opp_name: "KenOpp",
    opp_char_id: "ken",
    opp_control_type: "classic",
    opp_mr: 1600,
    opp_lp: null,
    opp_rank_code: RANK_CODE.HIGH_MASTER,
    raw_source: "buckler-ext",
    ingested_at: 1785550100,
    ...overrides,
  };
}

describe("engine/sessions.ts", () => {
  test("clusters sessions at exact 45-minute (2700s) boundary and splits on >2700s or phase boundary", () => {
    const t0 = 1785550000;
    const matches = [
      makeMatch({ replay_id: "S_1", played_at: t0, phase_id: 13, my_mr_reported: 1600 }),
      makeMatch({
        replay_id: "S_2",
        played_at: t0 + SESSION_GAP_SECONDS,
        phase_id: 13,
        my_mr_reported: 1608,
      }),
      makeMatch({
        replay_id: "S_3",
        played_at: t0 + SESSION_GAP_SECONDS * 2 + 1,
        phase_id: 13,
        my_mr_reported: 1616,
      }),
      makeMatch({
        replay_id: "S_4",
        played_at: t0 + SESSION_GAP_SECONDS * 2 + 61,
        phase_id: 14,
        my_mr_reported: 1550,
      }),
    ];

    const { ratings } = computeMatchRatings(matches, { snapshotTiming: "post-match" });
    const { sessions, matchSessionIds } = clusterSessions(matches, ratings);

    expect(sessions).toHaveLength(3);
    expect(matchSessionIds[0]).toBe(matchSessionIds[1]!);
    expect(matchSessionIds[2]).not.toBe(matchSessionIds[1]);
    expect(matchSessionIds[3]).not.toBe(matchSessionIds[2]);

    expect(sessions[0]).toMatchObject({
      phaseId: 13,
      startedAt: t0,
      endedAt: t0 + SESSION_GAP_SECONDS,
      matchesPlayed: 2,
      wins: 2,
      losses: 0,
      startMr: 1600,
      endMr: 1608,
      peakMr: 1608,
      lowMr: 1600,
      mrDelta: 8,
    });
    expect(sessions[1]).toMatchObject({
      phaseId: 13,
      matchesPlayed: 1,
      startMr: 1608,
      endMr: 1616,
      mrDelta: 8,
    });
    expect(sessions[2]).toMatchObject({
      phaseId: 14,
      matchesPlayed: 1,
      startMr: 1550,
      endMr: 1550,
      mrDelta: 0,
    });
  });

  test("clusters sessions independently per (my_cfn_id, my_char_id) and tracks MR/LP/Draw stats accurately", () => {
    const t0 = 1785560000;
    const matches = [
      // Losing-from-start Ryu session with a draw: 1600 -> 1608 -> 1592 -> 1592 (draw) -> 1584
      makeMatch({
        replay_id: "R_1",
        played_at: t0,
        my_char_id: "ryu",
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1608,
      }),
      makeMatch({
        replay_id: "R_2",
        played_at: t0 + 120,
        my_char_id: "ryu",
        result: MATCH_RESULT.LOSS,
        rounds_won: 0,
        rounds_lost: 2,
        my_mr_reported: 1592,
      }),
      makeMatch({
        replay_id: "R_3",
        played_at: t0 + 240,
        my_char_id: "ryu",
        result: MATCH_RESULT.DRAW,
        rounds_won: 1,
        rounds_lost: 1,
        round_finishes: ["W:KO", "L:KO", "D:DRAW"],
        my_mr_reported: 1592,
      }),
      // Secondary character Ken interleaved in the same window -> separate session
      makeMatch({
        replay_id: "K_1",
        played_at: t0 + 300,
        my_char_id: "ken",
        rating_type: "LP",
        my_mr_reported: null,
        my_lp_reported: 22000,
        my_rank_code: RANK_CODE.DIAMOND_5,
        opp_mr: null,
        opp_lp: 22100,
        opp_rank_code: RANK_CODE.DIAMOND_5,
      }),
      // Ryu drops further
      makeMatch({
        replay_id: "R_4",
        played_at: t0 + 360,
        my_char_id: "ryu",
        result: MATCH_RESULT.LOSS,
        rounds_won: 1,
        rounds_lost: 2,
        my_mr_reported: 1584,
      }),
      // Mixed LP-to-Master promotion session for Ken within 45m
      makeMatch({
        replay_id: "K_2",
        played_at: t0 + 500,
        my_char_id: "ken",
        rating_type: "MR",
        my_mr_reported: 1500,
        my_lp_reported: 25000,
        my_rank_code: RANK_CODE.MASTER,
        opp_mr: 1500,
      }),
    ];

    const { ratings } = computeMatchRatings(matches);
    const { sessions } = clusterSessions(matches, ratings);

    expect(sessions).toHaveLength(2);
    const ryuSess = sessions[0]!;
    const kenSess = sessions[1]!;

    expect(ryuSess).toMatchObject({
      matchesPlayed: 4,
      wins: 1,
      losses: 2,
      startMr: 1608,
      endMr: 1584,
      peakMr: 1608,
      lowMr: 1584,
      mrDelta: -24,
    });
    expect(kenSess).toMatchObject({
      matchesPlayed: 2,
      wins: 2,
      losses: 0,
      startMr: 1500,
      endMr: 1500,
      peakMr: 1500,
      lowMr: 1500,
      mrDelta: 0,
    });
  });

  test("keeps LP-only session MR fields null and reconciles session notes on opener shift & collision", () => {
    const t0 = 1785570000;
    const origOpener = makeMatch({
      replay_id: "LP_ORIG",
      played_at: t0 + 300,
      rating_type: "LP",
      my_mr_reported: null,
      my_lp_reported: 21500,
      my_rank_code: RANK_CODE.DIAMOND_4,
      opp_mr: null,
      opp_lp: 21600,
      opp_rank_code: RANK_CODE.DIAMOND_4,
    });
    const origId = computeSessionId(origOpener);

    const earlierOpener = makeMatch({
      replay_id: "LP_EARLY",
      played_at: t0,
      rating_type: "LP",
      my_mr_reported: null,
      my_lp_reported: 21450,
      my_rank_code: RANK_CODE.DIAMOND_4,
      opp_mr: null,
      opp_lp: 21500,
      opp_rank_code: RANK_CODE.DIAMOND_4,
    });
    const mergedId = computeSessionId(earlierOpener);
    expect(mergedId).not.toBe(origId);

    const state = reconstructMatches([origOpener, earlierOpener]);
    expect(state.sessions).toHaveLength(1);
    expect(state.sessions[0]).toMatchObject({
      sessionId: mergedId,
      startMr: null,
      endMr: null,
      peakMr: null,
      lowMr: null,
      mrDelta: null,
    });

    const notesWithShift: PrivateNotes = {
      v: 1,
      players: {},
      sessions: {
        [origId]: { focus_goal: "Anti-air", notes: "Shifted note" },
        missing_key: { notes: "Orphan" },
      },
      matches: {},
    };
    const reconciled = reconcileSessionNotes(notesWithShift, state.sessions, state.enrichedMatches);
    expect(reconciled.reconciledSessionNotes).toEqual({ [origId]: mergedId });
    expect(reconciled.unmatchedSessionNotes).toEqual(["missing_key"]);
    expect(reconciled.resolvedNotes.sessions[mergedId]).toEqual({
      focus_goal: "Anti-air",
      notes: "Shifted note",
    });

    const collisionNotes: PrivateNotes = {
      v: 1,
      players: {},
      sessions: {
        [mergedId]: { notes: "Direct winner" },
        [origId]: { notes: "Should not overwrite" },
      },
      matches: {},
    };
    const collisionResult = reconcileSessionNotes(
      collisionNotes,
      state.sessions,
      state.enrichedMatches,
    );
    expect(collisionResult.reconciledSessionNotes).toEqual({});
    expect(collisionResult.unmatchedSessionNotes).toEqual([origId]);
    expect(collisionResult.resolvedNotes.sessions[mergedId]).toEqual({ notes: "Direct winner" });
  });
});

describe("engine/sets.ts", () => {
  test("classifies WIN, LOSS, ONE_AND_DONE_WIN, ONE_AND_DONE_LOSS, and DRAW outcomes", () => {
    expect(classifySetOutcome({ gamesCount: 2, gamesWon: 2, gamesLost: 0 })).toBe("WIN");
    expect(classifySetOutcome({ gamesCount: 3, gamesWon: 2, gamesLost: 1 })).toBe("WIN");
    expect(classifySetOutcome({ gamesCount: 2, gamesWon: 0, gamesLost: 2 })).toBe("LOSS");
    expect(classifySetOutcome({ gamesCount: 3, gamesWon: 1, gamesLost: 2 })).toBe("LOSS");
    expect(classifySetOutcome({ gamesCount: 1, gamesWon: 1, gamesLost: 0 })).toBe(
      "ONE_AND_DONE_WIN",
    );
    expect(classifySetOutcome({ gamesCount: 1, gamesWon: 0, gamesLost: 1 })).toBe(
      "ONE_AND_DONE_LOSS",
    );
    expect(classifySetOutcome({ gamesCount: 1, gamesWon: 0, gamesLost: 0 })).toBe("DRAW");
    expect(classifySetOutcome({ gamesCount: 2, gamesWon: 1, gamesLost: 1 })).toBe("DRAW");
    expect(classifySetOutcome({ gamesCount: 2, gamesWon: 1, gamesLost: 0 })).toBe("DRAW");
  });

  test("groups FT2 sets across 600s boundary, back-to-back sets, disconnects, 3-game cap, and char/control swaps", () => {
    const t0 = 1785580000;
    const matches = [
      // Set 1: 2-1 WIN vs OppA within 600s
      makeMatch({
        replay_id: "SET1_G1",
        played_at: t0,
        opp_cfn_id: 2100000001,
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1608,
      }),
      makeMatch({
        replay_id: "SET1_G2",
        played_at: t0 + SET_MAX_GAP_SECONDS, // exact 600s inclusive -> same set
        opp_cfn_id: 2100000001,
        result: MATCH_RESULT.LOSS,
        rounds_won: 0,
        rounds_lost: 2,
        my_mr_reported: 1600,
      }),
      makeMatch({
        replay_id: "SET1_G3",
        played_at: t0 + SET_MAX_GAP_SECONDS + 180,
        opp_cfn_id: 2100000001,
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1609,
      }),
      // Set 2: Back-to-back vs SAME OppA within 600s -> starts new set (0-2 LOSS)
      makeMatch({
        replay_id: "SET2_G1",
        played_at: t0 + SET_MAX_GAP_SECONDS + 360,
        opp_cfn_id: 2100000001,
        result: MATCH_RESULT.LOSS,
        rounds_won: 1,
        rounds_lost: 2,
        my_mr_reported: 1601,
      }),
      makeMatch({
        replay_id: "SET2_G2",
        played_at: t0 + SET_MAX_GAP_SECONDS + 540,
        opp_cfn_id: 2100000001,
        result: MATCH_RESULT.LOSS,
        rounds_won: 0,
        rounds_lost: 2,
        my_mr_reported: 1593,
      }),
      // Set 3: 601s gap vs OppB -> ONE_AND_DONE_WIN then ONE_AND_DONE_LOSS
      makeMatch({
        replay_id: "SET3_G1",
        played_at: t0 + 1500,
        opp_cfn_id: 2100000002,
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1601,
      }),
      makeMatch({
        replay_id: "SET4_G1",
        played_at: t0 + 1500 + SET_MAX_GAP_SECONDS + 1,
        opp_cfn_id: 2100000002,
        result: MATCH_RESULT.LOSS,
        rounds_won: 0,
        rounds_lost: 2,
        my_mr_reported: 1593,
      }),
      // Set 5: 1-1 disconnect vs OppC -> DRAW
      makeMatch({
        replay_id: "SET5_G1",
        played_at: t0 + 2300,
        opp_cfn_id: 2100000003,
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1601,
      }),
      makeMatch({
        replay_id: "SET5_G2",
        played_at: t0 + 2450,
        opp_cfn_id: 2100000003,
        result: MATCH_RESULT.LOSS,
        rounds_won: 0,
        rounds_lost: 2,
        my_mr_reported: 1593,
      }),
      // Set 6 & 7: Opponent switches control type classic -> modern within 600s -> separate sets
      makeMatch({
        replay_id: "SET6_G1",
        played_at: t0 + 2600,
        opp_cfn_id: 2100000004,
        opp_control_type: "classic",
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1601,
      }),
      makeMatch({
        replay_id: "SET7_G1",
        played_at: t0 + 2750,
        opp_cfn_id: 2100000004,
        opp_control_type: "modern",
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1609,
      }),
      // Set 8 & 9: 3-game cap with DRAW (WIN, LOSS, DRAW, WIN -> splits at game 4)
      makeMatch({
        replay_id: "SET8_G1",
        played_at: t0 + 2900,
        opp_cfn_id: 2100000005,
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1617,
      }),
      makeMatch({
        replay_id: "SET8_G2",
        played_at: t0 + 3050,
        opp_cfn_id: 2100000005,
        result: MATCH_RESULT.LOSS,
        rounds_won: 0,
        rounds_lost: 2,
        my_mr_reported: 1609,
      }),
      makeMatch({
        replay_id: "SET8_G3",
        played_at: t0 + 3200,
        opp_cfn_id: 2100000005,
        result: MATCH_RESULT.DRAW,
        rounds_won: 1,
        rounds_lost: 1,
        round_finishes: ["W:KO", "L:KO", "D:DRAW"],
        my_mr_reported: 1609,
      }),
      makeMatch({
        replay_id: "SET9_G1",
        played_at: t0 + 3350,
        opp_cfn_id: 2100000005,
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1617,
      }),
    ];

    const { ratings } = computeMatchRatings(matches, { snapshotTiming: "post-match" });
    const { matchSessionIds } = clusterSessions(matches, ratings);
    const { sets, matchSets } = buildFt2Sets(matches, matchSessionIds, ratings);

    expect(sets.map((s) => s.setOutcome)).toEqual([
      "WIN",
      "LOSS",
      "ONE_AND_DONE_WIN",
      "ONE_AND_DONE_LOSS",
      "DRAW",
      "ONE_AND_DONE_WIN",
      "ONE_AND_DONE_WIN",
      "DRAW",
      "ONE_AND_DONE_WIN",
    ]);

    expect(sets[0]!.netMrDelta).toBe(1);
    expect(sets[1]!.netMrDelta).toBe(-16);
    expect(matchSets.map((m) => m.gameInSet)).toEqual([
      1, 2, 3, 1, 2, 1, 1, 1, 2, 1, 1, 1, 2, 3, 1,
    ]);
  });
});

describe("engine/ratings.ts", () => {
  test("computes intra-phase MR deltas, isolates phase resets, tracks cumulative LP, and flags Elo anomalies", () => {
    const matches = [
      // Phase 5 LP matches -> cumulative LP, MR fields strictly null
      makeMatch({
        replay_id: "LP_1",
        played_at: 1722500000,
        phase_id: 5,
        rating_type: "LP",
        my_mr_reported: null,
        my_lp_reported: 22000,
        my_rank_code: RANK_CODE.DIAMOND_5,
        opp_mr: null,
        opp_lp: 22100,
        opp_rank_code: RANK_CODE.DIAMOND_5,
      }),
      makeMatch({
        replay_id: "LP_2",
        played_at: 1722500200,
        phase_id: 6, // phase boundary does NOT reset LP
        rating_type: "LP",
        my_mr_reported: null,
        my_lp_reported: 22050,
        my_rank_code: RANK_CODE.DIAMOND_5,
        opp_mr: null,
        opp_lp: 22150,
        opp_rank_code: RANK_CODE.DIAMOND_5,
      }),
      // Phase 13 Ryu MR (1600 -> 1608 -> 1650 anomalous)
      makeMatch({
        replay_id: "P13_1",
        played_at: 1785550000,
        phase_id: 13,
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1600,
        opp_mr: 1600,
      }),
      makeMatch({
        replay_id: "P13_2",
        played_at: 1785550200,
        phase_id: 13,
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1608,
        opp_mr: 1600,
      }),
      makeMatch({
        replay_id: "P13_ANOM",
        played_at: 1785550400,
        phase_id: 13,
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1650, // +42 jump vs +8 expected -> anomaly
        opp_mr: 1600,
      }),
      // Secondary char Ken & alt CFN Ryu -> must NOT affect tracked Ryu watermarks
      makeMatch({
        replay_id: "KEN_1",
        played_at: 1785550600,
        phase_id: 13,
        my_char_id: "ken",
        my_mr_reported: 1900,
        opp_mr: 1850,
      }),
      makeMatch({
        replay_id: "ALT_RYU",
        played_at: 1785550700,
        phase_id: 13,
        my_cfn_id: 1999999999,
        my_char_id: "ryu",
        my_mr_reported: 1950,
        opp_mr: 1900,
      }),
      // Phase 14 Ryu opener after reset -> mrDelta MUST be null
      makeMatch({
        replay_id: "P14_1",
        played_at: 1793500000,
        phase_id: 14,
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1545,
        opp_mr: 1545,
      }),
    ];

    const result = computeMatchRatings(matches, { snapshotTiming: "post-match" });

    expect(result.ratings[0]).toEqual({
      myMrBefore: null,
      myMrAfter: null,
      mrDelta: null,
      myLpBefore: null,
      myLpAfter: 22000,
      lpDelta: null,
    });
    expect(result.ratings[1]).toEqual({
      myMrBefore: null,
      myMrAfter: null,
      mrDelta: null,
      myLpBefore: 22000,
      myLpAfter: 22050,
      lpDelta: 50,
    });
    expect(result.ratings[3]).toEqual({
      myMrBefore: 1600,
      myMrAfter: 1608,
      mrDelta: 8,
      myLpBefore: null,
      myLpAfter: null,
      lpDelta: null,
    });
    expect(result.ratings[7]).toEqual({
      myMrBefore: null,
      myMrAfter: 1545,
      mrDelta: null,
      myLpBefore: null,
      myLpAfter: null,
      lpDelta: null,
    });

    expect(result.phaseWatermarks).toEqual([
      { phaseId: 13, startingMr: 1600, peakMr: 1650, endingMr: 1650 },
      { phaseId: 14, startingMr: 1545, peakMr: 1545, endingMr: 1545 },
    ]);

    expect(result.anomalies).toHaveLength(1);
    expect(result.anomalies[0]).toMatchObject({
      replayId: "P13_ANOM",
      phaseId: 13,
      myMrBefore: 1608,
      myMrAfter: 1650,
      actualDelta: 42,
      expectedDelta: 8,
    });
  });

  test("supports pre-match snapshotTiming mode with retroactive deltas and strict phase isolation", () => {
    const matches = [
      makeMatch({
        replay_id: "PRE_1",
        played_at: 1785550000,
        phase_id: 13,
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1600,
        opp_mr: 1600,
      }),
      makeMatch({
        replay_id: "PRE_2",
        played_at: 1785550200,
        phase_id: 13,
        result: MATCH_RESULT.LOSS,
        rounds_won: 0,
        rounds_lost: 2,
        my_mr_reported: 1608,
        opp_mr: 1600,
      }),
      makeMatch({
        replay_id: "PRE_P14",
        played_at: 1793500000,
        phase_id: 14,
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1540,
        opp_mr: 1540,
      }),
    ];

    const result = computeMatchRatings(matches);

    expect(result.ratings[0]).toMatchObject({
      myMrBefore: 1600,
      myMrAfter: 1608,
      mrDelta: 8,
    });
    // Phase 13 tail cannot diff across Phase 14 reset
    expect(result.ratings[1]).toMatchObject({
      myMrBefore: 1608,
      myMrAfter: null,
      mrDelta: null,
    });
    expect(result.ratings[2]).toMatchObject({
      myMrBefore: 1540,
      myMrAfter: null,
      mrDelta: null,
    });
    expect(result.anomalies).toEqual([]);
  });
});

describe("engine/reconstruct.ts", () => {
  test("deduplicates by replay_id and produces order-independent reconstructed state", () => {
    const m1 = makeMatch({ replay_id: "ORD_1", played_at: 1785550000, my_mr_reported: 1600 });
    const m2 = makeMatch({ replay_id: "ORD_2", played_at: 1785550180, my_mr_reported: 1608 });
    const m3 = makeMatch({ replay_id: "ORD_3", played_at: 1785550360, my_mr_reported: 1616 });
    const dupM2 = makeMatch({ replay_id: "ORD_2", played_at: 1785550180, my_mr_reported: 1608 });

    const { sorted, duplicateReplayIdsSkipped } = sortMatchesChronologically([m3, dupM2, m1, m2]);
    expect(duplicateReplayIdsSkipped).toBe(1);
    expect(sorted.map((m) => m.replay_id)).toEqual(["ORD_1", "ORD_2", "ORD_3"]);

    const forward = reconstructMatches([m1, m2, m3]);
    const reversed = reconstructMatches([m3, dupM2, m1, m2]);

    expect(reversed.duplicateReplayIdsSkipped).toBe(1);
    expect(reversed.sessions).toEqual(forward.sessions);
    expect(reversed.sets).toEqual(forward.sets);
    expect(reversed.enrichedMatches).toEqual(forward.enrichedMatches);
    expect(reversed.phaseWatermarks).toEqual(forward.phaseWatermarks);
  });

  test("reconstructDatabase incrementally merges new matches, preserves private notes, and rolls back on FK failure", async () => {
    const phases = await loadPhaseDefinitions();
    const db = openDatabase({ path: ":memory:", applySchema: true });

    try {
      seedPhases(db, phases);

      const t0 = 1785590000;
      const orig = makeMatch({
        replay_id: "LIVE_2",
        played_at: t0 + 300,
        phase_id: 13,
        my_mr_reported: 1616,
        opp_cfn_id: 2999999999,
        opp_name: "RivalOld",
      });
      const origSessId = computeSessionId(orig);

      const initial = reconstructDatabase(db, { additionalMatches: [orig] });
      expect(initial.matchesCount).toBe(1);
      expect(initial.sessionsCount).toBe(1);

      // Attach private notes directly in live DB
      applyPrivateNotesToDatabase(db, {
        v: 1,
        players: {
          "2999999999": { is_rival: true, notes: "Checks drive rush with cr.MK" },
        },
        sessions: {
          [origSessId]: { focus_goal: "Anti-air consistently", notes: "Solid start" },
        },
        matches: {
          LIVE_2: { tags: ["sa3-finish"], notes: "Clutch round 3" },
        },
      });

      // Backfill an earlier match in the same session + a later match with opponent rename
      const earlier = makeMatch({
        replay_id: "LIVE_1",
        played_at: t0,
        phase_id: 13,
        my_mr_reported: 1608,
        opp_cfn_id: 2999999999,
        opp_name: "RivalOld",
      });
      const later = makeMatch({
        replay_id: "LIVE_3",
        played_at: t0 + 600,
        phase_id: 13,
        result: MATCH_RESULT.LOSS,
        rounds_won: 0,
        rounds_lost: 2,
        my_mr_reported: 1608,
        opp_cfn_id: 2999999999,
        opp_name: "RivalRenamed",
      });

      const updated = reconstructDatabase(db, { additionalMatches: [earlier, later, orig] });
      expect(updated.matchesCount).toBe(3);
      expect(updated.sessionsCount).toBe(1);
      expect(updated.setsCount).toBe(2); // 2-0 WIN (LIVE_1, LIVE_2) + 0-1 ONE_AND_DONE_LOSS (LIVE_3)
      expect(updated.duplicateReplayIdsSkipped).toBe(1);
      expect(updated.notesApplied).toEqual({
        playersUpdated: 1,
        sessionsUpdated: 1,
        matchesUpdated: 1,
      });
      expect(Object.keys(updated.reconciledSessionNotes)).toEqual([origSessId]);

      const mergedSessId = computeSessionId(earlier);
      const sessRow = db
        .query<
          { focus_goal: string | null; notes: string | null; matches_played: number },
          [string]
        >("SELECT focus_goal, notes, matches_played FROM sessions WHERE session_id = ?1")
        .get(mergedSessId);
      expect(sessRow).toEqual({
        focus_goal: "Anti-air consistently",
        notes: "Solid start",
        matches_played: 3,
      });

      const playerRow = db
        .query<{ latest_name: string; is_rival: number; notes: string | null }, []>(
          "SELECT latest_name, is_rival, notes FROM players WHERE cfn_id = 2999999999",
        )
        .get();
      expect(playerRow).toEqual({
        latest_name: "RivalRenamed",
        is_rival: 1,
        notes: "Checks drive rush with cr.MK",
      });

      const matchRow = db
        .query<{ tags: string | null; notes: string | null }, []>(
          "SELECT tags, notes FROM matches WHERE replay_id = 'LIVE_2'",
        )
        .get();
      expect(matchRow).toEqual({
        tags: '["sa3-finish"]',
        notes: "Clutch round 3",
      });

      // Invalid phase_id FK violation must roll back cleanly leaving 3 matches intact
      const invalidPhaseMatch = makeMatch({
        replay_id: "BAD_PHASE",
        played_at: t0 + 900,
        phase_id: 9999,
      });
      expect(() => reconstructDatabase(db, { additionalMatches: [invalidPhaseMatch] })).toThrow();

      const countAfterRollback = db
        .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM matches")
        .get()?.c;
      expect(countAfterRollback).toBe(3);
    } finally {
      db.close();
    }
  });

  test("aborts by default when merging two annotated sessions and returns discarded notes when opted in", async () => {
    const phases = await loadPhaseDefinitions();
    const db = openDatabase({ path: ":memory:", applySchema: true });

    try {
      seedPhases(db, phases);
      const t0 = 1785610000;
      const sess1Match = makeMatch({
        replay_id: "MERGE_1",
        played_at: t0,
        phase_id: 13,
        my_mr_reported: 1600,
      });
      const sess2Match = makeMatch({
        replay_id: "MERGE_3",
        played_at: t0 + 3000, // 50 minutes apart -> 2 separate sessions
        phase_id: 13,
        my_mr_reported: 1608,
      });
      const sess1Id = computeSessionId(sess1Match);
      const sess2Id = computeSessionId(sess2Match);

      reconstructDatabase(db, { additionalMatches: [sess1Match, sess2Match] });
      applyPrivateNotesToDatabase(db, {
        v: 1,
        players: {},
        sessions: {
          [sess1Id]: { focus_goal: "Goal 1", notes: "First session note" },
          [sess2Id]: { focus_goal: "Goal 2", notes: "Second session note" },
        },
        matches: {},
      });

      const bridgeMatch = makeMatch({
        replay_id: "MERGE_2",
        played_at: t0 + 1500, // 25m after sess1, 25m before sess2 -> merges both sessions
        phase_id: 13,
        my_mr_reported: 1604,
      });

      // Default behavior aborts and rolls back so sess2's note is not lost
      expect(() => reconstructDatabase(db, { additionalMatches: [bridgeMatch] })).toThrow(
        /unmatched live session note/,
      );

      const sessionsBeforeOptIn = db
        .query<{ session_id: string; notes: string | null }, []>(
          "SELECT session_id, notes FROM sessions ORDER BY started_at ASC",
        )
        .all();
      expect(sessionsBeforeOptIn).toEqual([
        { session_id: sess1Id, notes: "First session note" },
        { session_id: sess2Id, notes: "Second session note" },
      ]);

      // Opt-in commits merge and surfaces discarded note content
      const merged = reconstructDatabase(db, {
        additionalMatches: [bridgeMatch],
        allowDropUnmatchedSessionNotes: true,
      });
      expect(merged.sessionsCount).toBe(1);
      expect(merged.unmatchedSessionNotes).toEqual([sess2Id]);
      expect(merged.discardedSessionNotes).toEqual({
        [sess2Id]: { focus_goal: "Goal 2", notes: "Second session note" },
      });
    } finally {
      db.close();
    }
  });

  test("persists snapshotTiming via PRAGMA user_version and rejects conflicting timing on live DB", async () => {
    const phases = await loadPhaseDefinitions();
    const db = openDatabase({ path: ":memory:", applySchema: true });

    try {
      seedPhases(db, phases);
      const t0 = 1785620000;
      const g1 = makeMatch({
        replay_id: "TM_1",
        played_at: t0,
        phase_id: 13,
        my_mr_reported: 1600,
      });
      const g2 = makeMatch({
        replay_id: "TM_2",
        played_at: t0 + 180,
        phase_id: 13,
        my_mr_reported: 1608,
      });

      reconstructDatabase(db, {
        additionalMatches: [g1, g2],
        snapshotTiming: "pre-match",
      });

      // Subsequent call omitting snapshotTiming reuses persisted "pre-match" timing
      const g3 = makeMatch({
        replay_id: "TM_3",
        played_at: t0 + 360,
        phase_id: 13,
        my_mr_reported: 1616,
      });
      reconstructDatabase(db, { additionalMatches: [g3] });

      const rows = db
        .query<
          {
            replay_id: string;
            my_mr_before: number | null;
            my_mr_after: number | null;
            mr_delta: number | null;
          },
          []
        >(
          "SELECT replay_id, my_mr_before, my_mr_after, mr_delta FROM matches ORDER BY played_at ASC",
        )
        .all();
      expect(rows).toEqual([
        { replay_id: "TM_1", my_mr_before: 1600, my_mr_after: 1608, mr_delta: 8 },
        { replay_id: "TM_2", my_mr_before: 1608, my_mr_after: 1616, mr_delta: 8 },
        { replay_id: "TM_3", my_mr_before: 1616, my_mr_after: null, mr_delta: null },
      ]);

      // Conflicting timing is rejected and rolled back cleanly
      expect(() =>
        reconstructDatabase(db, {
          additionalMatches: [
            makeMatch({
              replay_id: "TM_4",
              played_at: t0 + 540,
              phase_id: 13,
              my_mr_reported: 1624,
            }),
          ],
          snapshotTiming: "post-match",
        }),
      ).toThrow(/snapshotTiming='post-match'/);

      expect(db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM matches").get()?.c).toBe(3);
    } finally {
      db.close();
    }
  });

  test("rejects pre-match override on legacy unmarked (user_version=0) post-match DB and stamps user_version=1", async () => {
    const phases = await loadPhaseDefinitions();
    const db = openDatabase({ path: ":memory:", applySchema: true });

    try {
      seedPhases(db, phases);
      const t0 = 1785630000;
      const g1 = makeMatch({
        replay_id: "LEG_1",
        played_at: t0,
        phase_id: 13,
        my_mr_reported: 1600,
      });
      const g2 = makeMatch({
        replay_id: "LEG_2",
        played_at: t0 + 180,
        phase_id: 13,
        my_mr_reported: 1608,
      });

      reconstructDatabase(db, { additionalMatches: [g1, g2], snapshotTiming: "post-match" });
      // Simulate legacy DB written before PRAGMA user_version tracking
      db.exec("PRAGMA user_version = 0;");

      expect(() => reconstructDatabase(db, { snapshotTiming: "pre-match" })).toThrow(
        /snapshotTiming='pre-match'/,
      );

      // Existing rows remain untouched
      const rowsAfterReject = db
        .query<
          {
            replay_id: string;
            my_mr_before: number | null;
            my_mr_after: number | null;
            mr_delta: number | null;
          },
          []
        >(
          "SELECT replay_id, my_mr_before, my_mr_after, mr_delta FROM matches ORDER BY played_at ASC",
        )
        .all();
      expect(rowsAfterReject).toEqual([
        { replay_id: "LEG_1", my_mr_before: null, my_mr_after: 1600, mr_delta: null },
        { replay_id: "LEG_2", my_mr_before: 1600, my_mr_after: 1608, mr_delta: 8 },
      ]);

      // Compatible default/post-match call succeeds and stamps user_version = 1
      reconstructDatabase(db);
      expect(
        db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version,
      ).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe("tail-match MR settlement gate (6-part validation)", () => {
  function makeSnap(overrides: Partial<RatingSnapshot> = {}): RatingSnapshot {
    return {
      v: 1,
      captured_at: 1796545900,
      phase_id: 14,
      my_cfn_id: 1155748759,
      my_char_id: "ryu",
      master_rating: 1253,
      master_rating_ranking: 531524,
      league_point: 35172,
      league_rank: 36,
      raw_source: "buckler-play",
      ...overrides,
    };
  }

  test("settles live SJSCX8Y6B (1244 + 9 = 1253) across sessions, sets, and phases, then self-heals on M+1", () => {
    const m1 = makeMatch({
      replay_id: "SKHQ3XEJB",
      played_at: 1796545715,
      phase_id: 14,
      result: MATCH_RESULT.WIN,
      my_mr_reported: 1234,
      opp_mr: 1312,
    });
    const m2 = makeMatch({
      replay_id: "SJSCX8Y6B",
      played_at: 1796545862,
      phase_id: 14,
      result: MATCH_RESULT.WIN,
      my_mr_reported: 1244,
      opp_mr: 1302,
      opp_cfn_id: 2147146972,
      opp_char_id: "jamie",
    });

    const settled = reconstructMatches([m1, m2], {
      snapshotTiming: "pre-match",
      ratingSnapshots: [makeSnap({ captured_at: 1796545900, master_rating: 1253 })],
    });

    expect(settled.tailSettlements).toHaveLength(1);
    expect(settled.tailSettlements[0]?.status).toBe("settled");
    expect(settled.tailSettlements[0]?.delta).toBe(9);
    expect(settled.enrichedMatches[1]?.myMrAfter).toBe(1253);
    expect(settled.enrichedMatches[1]?.mrDelta).toBe(9);
    expect(settled.sessions[0]?.endMr).toBe(1253);
    expect(settled.sessions[0]?.mrDelta).toBe(19);
    expect(settled.phaseWatermarks[0]?.endingMr).toBe(1253);

    // Self-healing: once M+1 arrives, M+1's pre-match MR settles SJSCX8Y6B directly
    const m3 = makeMatch({
      replay_id: "NEXT_MATCH",
      played_at: 1796546000,
      phase_id: 14,
      result: MATCH_RESULT.LOSS,
      my_mr_reported: 1253,
      opp_mr: 1260,
    });
    const nextRun = reconstructMatches([m1, m2, m3], {
      snapshotTiming: "pre-match",
      ratingSnapshots: [makeSnap({ captured_at: 1796545900, master_rating: 1253 })],
    });
    expect(nextRun.enrichedMatches[1]?.myMrAfter).toBe(1253);
    expect(nextRun.enrichedMatches[2]?.myMrAfter).toBeNull();
    expect(nextRun.tailSettlements[0]?.reason).toBe("before_match");
  });

  test("enforces phase isolation, stale cache detection, elo_mismatch, unmatched_regime, char isolation, and opp_mr=null bounds", () => {
    const ryuWin = makeMatch({
      replay_id: "RYU_TAIL",
      played_at: 1796545862,
      phase_id: 14,
      my_char_id: "ryu",
      result: MATCH_RESULT.WIN,
      my_mr_reported: 1244,
      opp_mr: 1302,
    });

    // 1. Phase reset mismatch
    const phaseReset = computeMatchRatings([ryuWin], {
      snapshotTiming: "pre-match",
      ratingSnapshots: [makeSnap({ phase_id: 15, captured_at: 1796546000, master_rating: 1410 })],
    });
    expect(phaseReset.ratings[0]?.myMrAfter).toBeNull();
    expect(phaseReset.tailSettlements[0]?.reason).toBe("phase_mismatch");

    // 2. Stale /play cache (delta=0 on a win)
    const staleCache = computeMatchRatings([ryuWin], {
      snapshotTiming: "pre-match",
      ratingSnapshots: [makeSnap({ master_rating: 1244 })],
    });
    expect(staleCache.ratings[0]?.myMrAfter).toBeNull();
    expect(staleCache.tailSettlements[0]?.reason).toBe("stale");

    // 3. Stale cache even on lopsided upset where expectedDelta=+3
    const lopsidedWin = makeMatch({
      replay_id: "LOPSIDED_WIN",
      played_at: 1796545862,
      phase_id: 14,
      result: MATCH_RESULT.WIN,
      my_mr_reported: 1600,
      opp_mr: 1300,
    });
    const lopsidedStale = computeMatchRatings([lopsidedWin], {
      snapshotTiming: "pre-match",
      ratingSnapshots: [makeSnap({ master_rating: 1600 })],
    });
    expect(lopsidedStale.ratings[0]?.myMrAfter).toBeNull();
    expect(lopsidedStale.tailSettlements[0]?.reason).toBe("stale");

    // 4. /play ahead of battlelog (+18 MR) -> elo_mismatch
    const ahead = computeMatchRatings([ryuWin], {
      snapshotTiming: "pre-match",
      ratingSnapshots: [makeSnap({ master_rating: 1262 })],
    });
    expect(ahead.ratings[0]?.myMrAfter).toBeNull();
    expect(ahead.tailSettlements[0]?.reason).toBe("elo_mismatch");

    // 5. Diamond 5 -> Master LP match -> unmatched_regime
    const lpPromo = makeMatch({
      replay_id: "LP_PROMO",
      played_at: 1796545862,
      phase_id: 14,
      rating_type: "LP",
      my_mr_reported: null,
      my_lp_reported: 24980,
      my_rank_code: RANK_CODE.DIAMOND_5,
      opp_mr: null,
    });
    const promoRes = computeMatchRatings([lpPromo], {
      snapshotTiming: "pre-match",
      ratingSnapshots: [makeSnap({ master_rating: 1500 })],
    });
    expect(promoRes.ratings[0]?.myMrAfter).toBeNull();
    expect(promoRes.tailSettlements[0]?.reason).toBe("unmatched_regime");

    // 6. Secondary character isolation: Ryu snapshot does not settle Ken
    const kenTail = makeMatch({
      replay_id: "KEN_TAIL",
      played_at: 1796545862,
      phase_id: 14,
      my_char_id: "ken",
      my_mr_reported: 1500,
      opp_mr: 1500,
    });
    const charIso = computeMatchRatings([kenTail], {
      snapshotTiming: "pre-match",
      ratingSnapshots: [makeSnap({ my_char_id: "ryu", master_rating: 1253 })],
    });
    expect(charIso.ratings[0]?.myMrAfter).toBeNull();
    expect(charIso.tailSettlements).toHaveLength(0);

    // 7. opp_mr === null conservative bounds: +8 passes, +20 rejects
    const nullOppWin = makeMatch({
      replay_id: "NULL_OPP",
      played_at: 1796545862,
      phase_id: 14,
      result: MATCH_RESULT.WIN,
      my_mr_reported: 1500,
      opp_mr: null,
    });
    expect(
      computeMatchRatings([nullOppWin], {
        snapshotTiming: "pre-match",
        ratingSnapshots: [makeSnap({ master_rating: 1508 })],
      }).ratings[0]?.myMrAfter,
    ).toBe(1508);
    expect(
      computeMatchRatings([nullOppWin], {
        snapshotTiming: "pre-match",
        ratingSnapshots: [makeSnap({ master_rating: 1520 })],
      }).tailSettlements[0]?.reason,
    ).toBe("elo_mismatch");
  });
});
