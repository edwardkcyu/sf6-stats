import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CFN_ID,
  MATCH_RESULT,
  RANK_CODE,
  type ArchiveMatch,
  type PrivateNotes,
} from "@sf6-stats/shared";
import { runCli } from "../src";
import { formatSessionRecapCard, getSessionRecap, runRecapCommand } from "../src/commands/recap";
import {
  formatRivalDetailCard,
  formatRivalsTable,
  getRivalDetail,
  listRivals,
  runRivalsCommand,
} from "../src/commands/rivals";
import {
  applyPrivateNotesToDatabase,
  loadPhaseDefinitions,
  openDatabase,
  seedPhases,
} from "../src/db";
import { reconstructMatches, writeReconstructedStateToDatabase } from "../src/engine";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sf6-recap-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function makeMatch(
  overrides: Partial<ArchiveMatch> & { replay_id: string; played_at: number },
): ArchiveMatch {
  return {
    v: 1,
    phase_id: 14,
    my_cfn_id: DEFAULT_CFN_ID,
    my_char_id: "ryu",
    my_control_type: "classic",
    my_side: 1,
    result: MATCH_RESULT.WIN,
    rounds_won: 2,
    rounds_lost: 0,
    round_finishes: ["W:KO", "W:SA3"],
    rating_type: "MR",
    my_mr_reported: 1650,
    my_lp_reported: null,
    my_rank_code: RANK_CODE.HIGH_MASTER,
    opp_cfn_id: 2000000001,
    opp_name: "KenRival",
    opp_char_id: "ken",
    opp_control_type: "classic",
    opp_mr: 1650,
    opp_lp: null,
    opp_rank_code: RANK_CODE.HIGH_MASTER,
    raw_source: "buckler-ext",
    ingested_at: overrides.played_at + 10,
    ...overrides,
  };
}

async function seedTestDb(dbPath: string, matches: readonly ArchiveMatch[], notes?: PrivateNotes) {
  const phases = await loadPhaseDefinitions();
  const db = openDatabase({ path: dbPath, applySchema: true });
  seedPhases(db, phases);
  const reconstructed = reconstructMatches(matches, {
    snapshotTiming: "pre-match",
  });
  writeReconstructedStateToDatabase(db, reconstructed);
  if (notes !== undefined) {
    applyPrivateNotesToDatabase(db, notes);
  }
  return { db, reconstructed };
}

async function captureConsole(fn: () => Promise<number>): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  const origLog = console.log;
  const origErr = console.error;
  const outLines: string[] = [];
  const errLines: string[] = [];
  console.log = (...args: unknown[]) => {
    outLines.push(args.map((a) => String(a)).join(" "));
  };
  console.error = (...args: unknown[]) => {
    errLines.push(args.map((a) => String(a)).join(" "));
  };
  try {
    const exitCode = await fn();
    return {
      exitCode,
      stdout: outLines.join("\n"),
      stderr: errLines.join("\n"),
    };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

describe("sf6 recap", () => {
  test("computes MR summary, best/worst matchups with Elo edge, FT2 adaptation, 1P/2P split, and private notes", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "recap.db");

    const base = 1795730400; // Phase 14
    const matches: ArchiveMatch[] = [
      // Set 1 vs Ken (2-1 win: W, L, W)
      makeMatch({
        replay_id: "R1",
        played_at: base,
        my_side: 1,
        result: MATCH_RESULT.WIN,
        rounds_won: 2,
        rounds_lost: 0,
        round_finishes: ["W:KO", "W:SA3"],
        my_mr_reported: 1650,
        opp_cfn_id: 2111111111,
        opp_name: "KenMain",
        opp_char_id: "ken",
        opp_control_type: "classic",
        opp_mr: 1660,
      }),
      makeMatch({
        replay_id: "R2",
        played_at: base + 120,
        my_side: 2,
        result: MATCH_RESULT.LOSS,
        rounds_won: 1,
        rounds_lost: 2,
        round_finishes: ["W:CA", "L:KO", "L:KO"],
        my_mr_reported: 1658,
        opp_cfn_id: 2111111111,
        opp_name: "KenMain",
        opp_char_id: "ken",
        opp_control_type: "classic",
        opp_mr: 1652,
      }),
      makeMatch({
        replay_id: "R3",
        played_at: base + 240,
        my_side: 1,
        result: MATCH_RESULT.WIN,
        rounds_won: 2,
        rounds_lost: 1,
        round_finishes: ["L:KO", "W:OD", "W:CA"],
        my_mr_reported: 1650,
        opp_cfn_id: 2111111111,
        opp_name: "KenMain",
        opp_char_id: "ken",
        opp_control_type: "classic",
        opp_mr: 1660,
      }),
      // Set 2 vs Guile Modern (1-2 loss: L, W, L)
      makeMatch({
        replay_id: "R4",
        played_at: base + 400,
        my_side: 2,
        result: MATCH_RESULT.LOSS,
        rounds_won: 0,
        rounds_lost: 2,
        round_finishes: ["L:KO", "L:TO"],
        my_mr_reported: 1658,
        opp_cfn_id: 2222222222,
        opp_name: "GuileZoner",
        opp_char_id: "guile",
        opp_control_type: "modern",
        opp_mr: 1640,
      }),
      makeMatch({
        replay_id: "R5",
        played_at: base + 520,
        my_side: 1,
        result: MATCH_RESULT.WIN,
        rounds_won: 2,
        rounds_lost: 0,
        round_finishes: ["W:KO", "W:KO"],
        my_mr_reported: 1649,
        opp_cfn_id: 2222222222,
        opp_name: "GuileZoner",
        opp_char_id: "guile",
        opp_control_type: "modern",
        opp_mr: 1649,
      }),
      makeMatch({
        replay_id: "R6",
        played_at: base + 640,
        my_side: 2,
        result: MATCH_RESULT.LOSS,
        rounds_won: 0,
        rounds_lost: 2,
        round_finishes: ["L:KO", "L:SA3"],
        my_mr_reported: 1657,
        opp_cfn_id: 2222222222,
        opp_name: "GuileZoner",
        opp_char_id: "guile",
        opp_control_type: "modern",
        opp_mr: 1641,
      }),
      // Set 3 vs Akuma (one-and-done win, final match in phase so pre-match my_mr_after is null)
      makeMatch({
        replay_id: "R7",
        played_at: base + 800,
        my_side: 1,
        result: MATCH_RESULT.WIN,
        rounds_won: 2,
        rounds_lost: 0,
        round_finishes: ["W:P", "W:SA3"],
        my_mr_reported: 1649,
        opp_cfn_id: 2333333333,
        opp_name: "AkumaDemon",
        opp_char_id: "akuma",
        opp_control_type: "classic",
        opp_mr: 1670,
      }),
    ];

    const provisional = reconstructMatches(matches, { snapshotTiming: "pre-match" });
    const sessionId = provisional.sessions[0]!.sessionId;

    const { db } = await seedTestDb(dbPath, matches, {
      v: 1,
      players: {},
      sessions: {
        [sessionId]: {
          focus_goal: "Anti-air jump-ins with cr.HP / DP",
          notes: "Clean 1P crosscuts, struggled vs Guile booms on 2P",
        },
      },
      matches: {},
    });

    try {
      const report = getSessionRecap(db);
      expect(report).not.toBeNull();
      expect(report!.sessionId).toBe(sessionId);
      expect(report!.matchesPlayed).toBe(7);
      expect(report!.wins).toBe(4);
      expect(report!.losses).toBe(3);
      expect(report!.draws).toBe(0);
      expect(report!.winRatePct).toBe(57.1);
      expect(report!.startMr).toBe(1650);
      expect(report!.endMr).toBe(1649);
      expect(report!.peakMr).toBe(1658);
      expect(report!.lowMr).toBe(1649);
      expect(report!.netMr).toBe(-1);
      expect(report!.unsettledLastMrMatch).toBe(true);
      expect(report!.focusGoal).toBe("Anti-air jump-ins with cr.HP / DP");
      expect(report!.notes).toBe("Clean 1P crosscuts, struggled vs Guile booms on 2P");

      expect(report!.bestMatchup?.oppCharId).toBe("akuma");
      expect(report!.bestMatchup?.winRatePct).toBe(100);
      expect(report!.bestMatchup?.eloEdgePct).not.toBeNull();
      expect(report!.worstMatchup?.oppCharId).toBe("guile");
      expect(report!.worstMatchup?.oppControlType).toBe("modern");
      expect(report!.worstMatchup?.winRatePct).toBe(33.3);

      expect(report!.ft2.completedWins).toBe(1);
      expect(report!.ft2.completedLosses).toBe(1);
      expect(report!.ft2.oneAndDoneWins).toBe(1);
      expect(report!.ft2.oneAndDoneLosses).toBe(0);
      expect(report!.ft2.g1).toEqual({ games: 3, wins: 2, losses: 1, winRatePct: 66.7 });
      expect(report!.ft2.g2AfterWin).toEqual({ games: 1, wins: 0, losses: 1, winRatePct: 0 });
      expect(report!.ft2.g2AfterLoss).toEqual({ games: 1, wins: 1, losses: 0, winRatePct: 100 });
      expect(report!.ft2.g3Clutch).toEqual({ games: 2, wins: 1, losses: 1, winRatePct: 50 });

      expect(report!.side1.games).toBe(4);
      expect(report!.side1.wins).toBe(4);
      expect(report!.side1.sa3CaFinishes).toBe(3);
      expect(report!.side2.games).toBe(3);
      expect(report!.side2.wins).toBe(0);
      expect(report!.side2.sa3CaFinishes).toBe(1);

      const card = formatSessionRecapCard(report!);
      expect(card).toContain(`=== SF6 Session Recap: ${sessionId} ===`);
      expect(card).toContain("4-3 across 7 matches (57.1%)");
      expect(card).toContain("1650 -> 1649 (-1 MR)");
      expect(card).toContain("final match MR pending next capture");
      expect(card).toContain("Anti-air jump-ins with cr.HP / DP");
      expect(card).toContain("Game 2 (after L):  1-0");
      expect(card).toContain("1P (Left):  4-0");
      expect(card).toContain("2P (Right): 0-3");
    } finally {
      db.close();
    }
  });

  test("handles LP-only sessions, single-matchup sessions, draws, and --char / --phase / --session filters", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "recap-filters.db");

    const phase13Base = 1785542500;
    const phase14Base = 1795730400;
    const matches: ArchiveMatch[] = [
      // Phase 13 LP session with Ryu (single matchup + 1 draw)
      makeMatch({
        replay_id: "P13_1",
        phase_id: 13,
        played_at: phase13Base,
        my_char_id: "ryu",
        rating_type: "LP",
        my_mr_reported: null,
        my_lp_reported: 24000,
        my_rank_code: RANK_CODE.DIAMOND_5,
        opp_mr: null,
        opp_lp: 24100,
        opp_rank_code: RANK_CODE.DIAMOND_5,
        result: MATCH_RESULT.WIN,
        rounds_won: 2,
        rounds_lost: 0,
        round_finishes: ["W:KO", "W:KO"],
        opp_cfn_id: 2444444444,
        opp_char_id: "luke",
      }),
      makeMatch({
        replay_id: "P13_2",
        phase_id: 13,
        played_at: phase13Base + 120,
        my_char_id: "ryu",
        rating_type: "LP",
        my_mr_reported: null,
        my_lp_reported: 24050,
        my_rank_code: RANK_CODE.DIAMOND_5,
        opp_mr: null,
        opp_lp: 24100,
        opp_rank_code: RANK_CODE.DIAMOND_5,
        result: MATCH_RESULT.DRAW,
        rounds_won: 1,
        rounds_lost: 1,
        round_finishes: ["W:KO", "L:KO", "D:DRAW"],
        opp_cfn_id: 2444444444,
        opp_char_id: "luke",
      }),
      // Phase 14 MR session with Ken (latest overall)
      makeMatch({
        replay_id: "P14_KEN",
        phase_id: 14,
        played_at: phase14Base,
        my_char_id: "ken",
        rating_type: "MR",
        my_mr_reported: 1520,
        my_rank_code: RANK_CODE.MASTER,
        result: MATCH_RESULT.LOSS,
        rounds_won: 0,
        rounds_lost: 2,
        round_finishes: ["L:KO", "L:KO"],
        opp_cfn_id: 2555555555,
        opp_char_id: "cammy",
      }),
    ];

    const { db, reconstructed } = await seedTestDb(dbPath, matches);
    try {
      const ryuRecap = getSessionRecap(db, { charId: "ryu" });
      expect(ryuRecap).not.toBeNull();
      expect(ryuRecap!.phaseId).toBe(13);
      expect(ryuRecap!.startLp).toBe(24000);
      expect(ryuRecap!.endLp).toBe(24050);
      expect(ryuRecap!.netLp).toBe(50);
      expect(ryuRecap!.draws).toBe(1);
      expect(ryuRecap!.bestMatchup?.oppCharId).toBe("luke");
      expect(ryuRecap!.worstMatchup).toBeNull();

      const kenRecap = getSessionRecap(db, { phaseId: 14 });
      expect(kenRecap).not.toBeNull();
      expect(kenRecap!.myCharId).toBe("ken");
      expect(kenRecap!.bestMatchup).toBeNull();
      expect(kenRecap!.worstMatchup?.oppCharId).toBe("cammy");

      const byId = getSessionRecap(db, { sessionId: reconstructed.sessions[0]!.sessionId });
      expect(byId?.sessionId).toBe(reconstructed.sessions[0]!.sessionId);
    } finally {
      db.close();
    }

    const jsonRes = await captureConsole(() =>
      runRecapCommand(["--db", dbPath, "--char", "ryu", "--json"]),
    );
    expect(jsonRes.exitCode).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as { myCharId: string; netLp: number };
    expect(parsed.myCharId).toBe("ryu");
    expect(parsed.netLp).toBe(50);
  });

  test("handles missing DB without creating it, empty DB, missing session, and unknown flags", async () => {
    const dir = await makeTempDir();
    const missingDb = join(dir, "does-not-exist.db");

    const missingRes = await captureConsole(() => runRecapCommand(["--db", missingDb]));
    expect(missingRes.exitCode).toBe(1);
    expect(missingRes.stderr).toContain("Database not found");
    expect(await Bun.file(missingDb).exists()).toBe(false);

    const emptyDbPath = join(dir, "empty.db");
    const { db } = await seedTestDb(emptyDbPath, []);
    db.close();

    const emptyRes = await captureConsole(() => runRecapCommand(["--db", emptyDbPath]));
    expect(emptyRes.exitCode).toBe(0);
    expect(emptyRes.stdout).toContain("No ranked sessions found");

    const missingSessionRes = await captureConsole(() =>
      runRecapCommand(["--db", emptyDbPath, "--session", "sess_missing"]),
    );
    expect(missingSessionRes.exitCode).toBe(1);
    expect(missingSessionRes.stderr).toContain("Session not found");

    const badFlagRes = await captureConsole(() => runRecapCommand(["--bogus"]));
    expect(badFlagRes.exitCode).toBe(1);
    expect(badFlagRes.stderr).toContain("Unknown flag");
  });
});

describe("sf6 rivals", () => {
  test("looks up immutable opp_cfn_id across Fighter Name changes with lifetime/current-phase H2H and private notes", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "rivals.db");

    const phase13Base = 1785542500;
    const phase14Base = 1795730400;
    const rivalCfn = 2948103741;

    const matches: ArchiveMatch[] = [
      // Phase 13 under old Fighter Name
      makeMatch({
        replay_id: "RV_1",
        phase_id: 13,
        played_at: phase13Base,
        result: MATCH_RESULT.LOSS,
        rounds_won: 1,
        rounds_lost: 2,
        my_mr_reported: 1620,
        opp_cfn_id: rivalCfn,
        opp_name: "OldKenAlias",
        opp_char_id: "ken",
      }),
      makeMatch({
        replay_id: "RV_2",
        phase_id: 13,
        played_at: phase13Base + 120,
        result: MATCH_RESULT.LOSS,
        rounds_won: 0,
        rounds_lost: 2,
        my_mr_reported: 1612,
        opp_cfn_id: rivalCfn,
        opp_name: "OldKenAlias",
        opp_char_id: "ken",
      }),
      // Phase 14 under renamed Fighter Name (3 games: W, L, W)
      makeMatch({
        replay_id: "RV_3",
        phase_id: 14,
        played_at: phase14Base,
        result: MATCH_RESULT.WIN,
        rounds_won: 2,
        rounds_lost: 0,
        my_mr_reported: 1600,
        opp_cfn_id: rivalCfn,
        opp_name: "KenMainJP",
        opp_char_id: "ken",
      }),
      makeMatch({
        replay_id: "RV_4",
        phase_id: 14,
        played_at: phase14Base + 120,
        result: MATCH_RESULT.LOSS,
        rounds_won: 1,
        rounds_lost: 2,
        my_mr_reported: 1608,
        opp_cfn_id: rivalCfn,
        opp_name: "KenMainJP",
        opp_char_id: "ken",
      }),
      makeMatch({
        replay_id: "RV_5",
        phase_id: 14,
        played_at: phase14Base + 240,
        result: MATCH_RESULT.WIN,
        rounds_won: 2,
        rounds_lost: 1,
        my_mr_reported: 1600,
        opp_cfn_id: rivalCfn,
        opp_name: "KenMainJP",
        opp_char_id: "ken",
      }),
      // Another player with fewer games and % in name for LIKE escaping test
      makeMatch({
        replay_id: "OTH_1",
        phase_id: 14,
        played_at: phase14Base + 600,
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1608,
        opp_cfn_id: 2888888888,
        opp_name: "100%Akuma",
        opp_char_id: "akuma",
      }),
    ];

    const { db } = await seedTestDb(dbPath, matches, {
      v: 1,
      players: {
        [String(rivalCfn)]: {
          is_rival: true,
          notes: "Always wakes up OD DP after throw tech",
        },
      },
      sessions: {},
      matches: {},
    });

    try {
      const detail = getRivalDetail(db, rivalCfn);
      expect(detail).not.toBeNull();
      expect(detail!.latestName).toBe("KenMainJP");
      expect(detail!.knownNames).toEqual(["KenMainJP", "OldKenAlias"]);
      expect(detail!.isRival).toBe(true);
      expect(detail!.notes).toBe("Always wakes up OD DP after throw tech");
      expect(detail!.currentPhaseId).toBe(14);
      expect(detail!.lifetime).toEqual({
        games: 5,
        wins: 2,
        losses: 3,
        draws: 0,
        winRatePct: 40,
        netMr: 0,
      });
      expect(detail!.currentPhase).toEqual({
        games: 3,
        wins: 2,
        losses: 1,
        draws: 0,
        winRatePct: 66.7,
        netMr: 8,
      });
      expect(detail!.setRecord.completedWins).toBe(1);
      expect(detail!.setRecord.completedLosses).toBe(1);

      const card = formatRivalDetailCard(detail!);
      expect(card).toContain("KenMainJP (CFN 2948103741) [RIVAL]");
      expect(card).toContain(
        "Profile:   https://www.streetfighter.com/6/buckler/en/profile/2948103741",
      );
      expect(card).toContain("Aliases:   OldKenAlias");
      expect(card).toContain("Lifetime:  2-3 (40.0%) | 0 MR [5g]");
      expect(card).toContain("Phase 14:  2-1 (66.7%) | +8 MR [3g]");
      expect(card).toContain("Always wakes up OD DP after throw tech");

      const listAll = listRivals(db);
      expect(listAll.rivals).toHaveLength(2);
      expect(listAll.rivals[0]!.cfnId).toBe(rivalCfn);

      const onlyRivals = listRivals(db, { onlyRivals: true });
      expect(onlyRivals.rivals).toHaveLength(1);

      const escapedLike = listRivals(db, { nameQuery: "100%" });
      expect(escapedLike.rivals).toHaveLength(1);
      expect(escapedLike.rivals[0]!.cfnId).toBe(2888888888);

      const table = formatRivalsTable(listAll);
      expect(table).toContain("KenMainJP");
      expect(table).toContain("Always wakes up OD DP");
    } finally {
      db.close();
    }

    const cliDetail = await captureConsole(() =>
      runRivalsCommand(["--db", dbPath, String(rivalCfn)]),
    );
    expect(cliDetail.exitCode).toBe(0);
    expect(cliDetail.stdout).toContain("KenMainJP");

    const cliMissing = await captureConsole(() =>
      runRivalsCommand(["--db", dbPath, "--cfn", "9999999999"]),
    );
    expect(cliMissing.exitCode).toBe(1);
    expect(cliMissing.stderr).toContain("Opponent not found");
  });

  test("name search applies --min-games and --char eligibility filters and ranks before pagination", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "rivals-name-cap.db");
    const base = 1795730400;

    const matches: ArchiveMatch[] = [
      // Older opponent with 3 games vs Ryu
      makeMatch({
        replay_id: "VET_1",
        played_at: base,
        my_char_id: "ryu",
        opp_cfn_id: 2100000001,
        opp_name: "KenVeteran",
        opp_char_id: "ken",
      }),
      makeMatch({
        replay_id: "VET_2",
        played_at: base + 120,
        my_char_id: "ryu",
        opp_cfn_id: 2100000001,
        opp_name: "KenVeteran",
        opp_char_id: "ken",
      }),
      makeMatch({
        replay_id: "VET_3",
        played_at: base + 240,
        my_char_id: "ryu",
        opp_cfn_id: 2100000001,
        opp_name: "KenVeteran",
        opp_char_id: "ken",
      }),
    ];

    // 105 newer matching opponents with 1 game each
    for (let i = 1; i <= 105; i += 1) {
      matches.push(
        makeMatch({
          replay_id: `NEW_${i}`,
          played_at: base + 3000 + i * 60,
          my_char_id: "ryu",
          opp_cfn_id: 2200000000 + i,
          opp_name: `KenNew_${String(i).padStart(3, "0")}`,
          opp_char_id: "ken",
        }),
      );
    }

    const { db } = await seedTestDb(dbPath, matches);
    try {
      const minGamesRes = listRivals(db, { nameQuery: "Ken", minGames: 2, limit: 5 });
      expect(minGamesRes.totalMatched).toBe(1);
      expect(minGamesRes.rivals).toHaveLength(1);
      expect(minGamesRes.rivals[0]!.latestName).toBe("KenVeteran");
      expect(minGamesRes.rivals[0]!.lifetime.games).toBe(3);

      const charRankedRes = listRivals(db, { nameQuery: "Ken", charId: "ryu", limit: 5 });
      expect(charRankedRes.totalMatched).toBe(106);
      expect(charRankedRes.rivals).toHaveLength(5);
      expect(charRankedRes.rivals[0]!.latestName).toBe("KenVeteran");
    } finally {
      db.close();
    }
  });
});

describe("query plans and CLI entrypoint", () => {
  test("recap and rivals SQL queries use indexes with zero full-table scans on matches or sets", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "qp.db");
    const { db } = await seedTestDb(dbPath, [
      makeMatch({ replay_id: "Q1", played_at: 1795730400 }),
    ]);

    try {
      const queries = [
        {
          name: "recap_session_by_char",
          sql: `SELECT s.session_id FROM sessions s WHERE EXISTS (SELECT 1 FROM matches m WHERE m.session_id = s.session_id AND m.my_char_id = 'ryu') ORDER BY s.ended_at DESC LIMIT 1`,
        },
        {
          name: "recap_session_matches",
          sql: `SELECT replay_id FROM matches WHERE session_id = 'sess_x' ORDER BY played_at ASC, replay_id ASC`,
        },
        {
          name: "recap_sets_by_pk",
          sql: `SELECT set_id, set_outcome FROM sets WHERE set_id IN ('set_Q1')`,
        },
        {
          name: "rivals_opp_matches",
          sql: `SELECT replay_id FROM matches WHERE opp_cfn_id = 2000000001 ORDER BY played_at DESC, replay_id DESC`,
        },
        {
          name: "rivals_frequent_opps_covering",
          sql: `SELECT opp_cfn_id, COUNT(*) AS games, MAX(played_at) AS last_played_at FROM matches GROUP BY opp_cfn_id HAVING COUNT(*) >= 1 ORDER BY games DESC, last_played_at DESC LIMIT 60`,
        },
        {
          name: "rivals_frequent_opps_by_char",
          sql: `SELECT opp_cfn_id, COUNT(*) AS games, MAX(played_at) AS last_played_at FROM matches WHERE my_char_id = 'ryu' GROUP BY opp_cfn_id HAVING COUNT(*) >= 1 ORDER BY games DESC, last_played_at DESC LIMIT 60`,
        },
        {
          name: "rivals_name_search_join",
          sql: `SELECT p.cfn_id, p.latest_name, p.first_seen_at, p.last_seen_at, p.is_rival, p.notes FROM players p JOIN matches m ON m.opp_cfn_id = p.cfn_id WHERE LOWER(p.latest_name) LIKE LOWER('%Ken%') ESCAPE '\\' AND (0 = 0 OR p.is_rival = 1) AND ('ryu' IS NULL OR m.my_char_id = 'ryu') GROUP BY p.cfn_id HAVING COUNT(*) >= 2 ORDER BY p.is_rival DESC, COUNT(*) DESC, p.last_seen_at DESC, p.cfn_id ASC`,
        },
      ];

      for (const q of queries) {
        const plan = db
          .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${q.sql}`)
          .all()
          .map((r) => r.detail)
          .join(" | ");
        expect(plan).not.toMatch(/\bSCAN (?:matches|sets)(?! USING COVERING INDEX)\b/);
      }
    } finally {
      db.close();
    }
  });

  test("runCli lists recap & rivals in --help and dispatches both commands", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "cli.db");
    const { db } = await seedTestDb(dbPath, [
      makeMatch({ replay_id: "CLI_1", played_at: 1795730400 }),
    ]);
    db.close();

    const helpRes = await captureConsole(() => runCli(["--help"]));
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("recap");
    expect(helpRes.stdout).toContain("rivals");

    const recapRes = await captureConsole(() => runCli(["recap", "--db", dbPath]));
    expect(recapRes.exitCode).toBe(0);
    expect(recapRes.stdout).toContain("SF6 Session Recap");

    const rivalsRes = await captureConsole(() => runCli(["rivals", "--db", dbPath]));
    expect(rivalsRes.exitCode).toBe(0);
    expect(rivalsRes.stdout).toContain("KenRival");
  });
});
