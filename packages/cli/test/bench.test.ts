import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmod, mkdtemp, mkdir, readdir, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ArchiveMatchSchema,
  MATCH_RESULT,
  SESSION_GAP_SECONDS,
  SET_MAX_GAP_SECONDS,
  type ArchiveMatch,
} from "@sf6-stats/shared";
import {
  evaluateBenchmarkVerdict,
  generateSyntheticMatches,
  runBenchmark,
  type QueryBenchmarkResult,
} from "../src/bench/seed100k";
import { computeSessionId, publishStagedDatabase, rebuildDatabase } from "../src/commands/rebuild";
import { appendMatchesToArchive, getPhaseArchivePath, openDatabase } from "../src/db";

const WORKTREE_CWD = Bun.fileURLToPath(new URL("../../..", import.meta.url));
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sf6-stats-bench-test-"));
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

function buildMatch(overrides: Partial<ArchiveMatch> = {}): ArchiveMatch {
  return {
    v: 1,
    replay_id: "RPL_BASE",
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
    my_rank_code: 37,
    opp_cfn_id: 2111111111,
    opp_name: "KenOpp",
    opp_char_id: "ken",
    opp_control_type: "classic",
    opp_mr: 1600,
    opp_lp: null,
    opp_rank_code: 37,
    raw_source: "buckler-ext",
    ingested_at: 1785550100,
    ...overrides,
  };
}

async function writeFixedPhasesConfig(dir: string): Promise<string> {
  const phasesPath = join(dir, "phases-0-14.json");
  const phases = Array.from({ length: 15 }, (_, phaseId) => ({
    phaseId,
    season: Math.floor(phaseId / 4) + 1,
    name: `Phase ${phaseId}`,
    patchVersion: `1.${phaseId.toString().padStart(2, "0")}`,
    startsAt: 1685664000 + phaseId * 7_776_000,
    endsAt: phaseId === 14 ? null : 1685664000 + (phaseId + 1) * 7_776_000,
    startsAtIso: "2024-01-01T00:00:00Z",
    endsAtIso: phaseId === 14 ? null : "2024-04-01T00:00:00Z",
  }));
  await Bun.write(phasesPath, JSON.stringify(phases));
  return phasesPath;
}

async function runCliProcess(args: readonly string[]): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  const proc = Bun.spawn(["bun", "run", "packages/cli/src/index.ts", ...args], {
    cwd: WORKTREE_CWD,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

describe("PR #4 sf6 rebuild command", () => {
  test("rebuilds sessions, FT2 sets, intra-phase MR deltas, and private notes idempotently across repeated rebuilds", async () => {
    const dir = await makeTempDir();
    const archiveDir = join(dir, "archive");
    const dbPath = join(dir, "sf6_stats.db");
    const notesPath = join(dir, "private", "notes.json");

    // Phase 13 Session 1:
    // - Set 1 (WIN 2-0 vs KenOpp, games at t0 and t0+180)
    // - Set 2 (ONE_AND_DONE_LOSS vs LukeOpp at t0+360)
    // - Set 3 (LOSS 1-2 vs KenOpp >10m later at t0+1000, t0+1180, t0+1360)
    // - Set 4 (DRAW vs DrawOpp at t0+1600)
    // Phase 13 Session 2 (> 45m gap):
    // - Set 5 (ONE_AND_DONE_WIN vs LukeOpp at t0 + 1600 + SESSION_GAP_SECONDS + 10)
    // Phase 14 Session 3 (phase boundary reset: MR jumps from 1690 to 1560, mr_delta MUST be null!):
    // - Set 6 (ONE_AND_DONE_WIN vs KenOppRenamed at Phase 14 start)
    const t0 = 1785550000;
    const tSess2 = t0 + 1600 + SESSION_GAP_SECONDS + 10;
    const tPhase14 = 1793500000;

    const firstSessionOpener = buildMatch({
      replay_id: "M1_S1_G1",
      played_at: t0,
      phase_id: 13,
      result: MATCH_RESULT.WIN,
      my_mr_reported: 1608,
      opp_cfn_id: 2111111111,
      opp_name: "KenOppOld",
      opp_char_id: "ken",
    });

    const matches: ArchiveMatch[] = [
      firstSessionOpener,
      buildMatch({
        replay_id: "M2_S1_G2",
        played_at: t0 + 180,
        phase_id: 13,
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1616,
        opp_cfn_id: 2111111111,
        opp_name: "KenOppOld",
        opp_char_id: "ken",
      }),
      buildMatch({
        replay_id: "M3_S2_G1",
        played_at: t0 + 360,
        phase_id: 13,
        result: MATCH_RESULT.LOSS,
        rounds_won: 1,
        rounds_lost: 2,
        my_mr_reported: 1608,
        opp_cfn_id: 2222222222,
        opp_name: "LukeOpp",
        opp_char_id: "luke",
      }),
      buildMatch({
        replay_id: "M4_S3_G1",
        played_at: t0 + 360 + SET_MAX_GAP_SECONDS + 40,
        phase_id: 13,
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1616,
        opp_cfn_id: 2111111111,
        opp_name: "KenOppOld",
        opp_char_id: "ken",
      }),
      buildMatch({
        replay_id: "M5_S3_G2",
        played_at: t0 + 360 + SET_MAX_GAP_SECONDS + 220,
        phase_id: 13,
        result: MATCH_RESULT.LOSS,
        rounds_won: 0,
        rounds_lost: 2,
        my_mr_reported: 1608,
        opp_cfn_id: 2111111111,
        opp_name: "KenOppOld",
        opp_char_id: "ken",
      }),
      buildMatch({
        replay_id: "M6_S3_G3",
        played_at: t0 + 360 + SET_MAX_GAP_SECONDS + 400,
        phase_id: 13,
        result: MATCH_RESULT.LOSS,
        rounds_won: 1,
        rounds_lost: 2,
        my_mr_reported: 1600,
        opp_cfn_id: 2111111111,
        opp_name: "KenOppOld",
        opp_char_id: "ken",
      }),
      buildMatch({
        replay_id: "M7_S4_G1",
        played_at: t0 + 1600,
        phase_id: 13,
        result: MATCH_RESULT.DRAW,
        rounds_won: 1,
        rounds_lost: 1,
        round_finishes: ["W:KO", "L:KO", "D:DRAW"],
        my_mr_reported: 1600,
        opp_cfn_id: 2333333333,
        opp_name: "DrawOpp",
        opp_char_id: "guile",
      }),
      buildMatch({
        replay_id: "M8_S5_G1",
        played_at: tSess2,
        phase_id: 13,
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1690,
        opp_cfn_id: 2222222222,
        opp_name: "LukeOpp",
        opp_char_id: "luke",
      }),
      buildMatch({
        replay_id: "M9_P14_G1",
        played_at: tPhase14,
        phase_id: 14,
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1560,
        opp_cfn_id: 2111111111,
        opp_name: "KenOppRenamed",
        opp_char_id: "ken",
      }),
    ];

    await appendMatchesToArchive(matches, { archiveDir });
    const phase13Before = await Bun.file(getPhaseArchivePath(13, archiveDir)).text();

    const expectedSess1Id = computeSessionId(firstSessionOpener);
    expect(expectedSess1Id).toMatch(/^sess_\d{8}_\d{4}_[0-9a-f]{12}$/);

    await mkdir(join(dir, "private"), { recursive: true });
    await Bun.write(
      notesPath,
      JSON.stringify({
        v: 1,
        players: {
          "2111111111": { is_rival: true, notes: "Always wakeup throws" },
        },
        sessions: {
          [expectedSess1Id]: { focus_goal: "Anti-air Dragonlash", notes: "Good patience" },
        },
        matches: {
          M9_P14_G1: { tags: ["sa3-cashout"], notes: "Phase 14 opener" },
        },
      }),
    );

    // Pre-seed a stale DB file to verify rebuild replaces stale rows cleanly
    const phasesConfigPath = await writeFixedPhasesConfig(dir);
    const staleDb = openDatabase({ path: dbPath });
    staleDb.run(
      "INSERT INTO players (cfn_id, latest_name, first_seen_at, last_seen_at) VALUES (999, 'Stale', 1, 1)",
    );
    staleDb.close();

    const firstResult = await rebuildDatabase({ dbPath, archiveDir, notesPath, phasesConfigPath });
    expect(firstResult.phasesSeeded).toBe(15);
    expect(firstResult.playersInserted).toBe(3);
    expect(firstResult.sessionsInserted).toBe(3);
    expect(firstResult.setsInserted).toBe(6);
    expect(firstResult.matchesInserted).toBe(9);
    expect(firstResult.reconciledSessionNotes).toEqual({});
    expect(firstResult.unmatchedSessionNotes).toEqual([]);
    expect(firstResult.cleanupWarnings).toEqual([]);
    expect(firstResult.notesApplied).toEqual({
      playersUpdated: 1,
      sessionsUpdated: 1,
      matchesUpdated: 1,
    });

    const snapshotDbState = () => {
      const db = openDatabase({ path: dbPath, applySchema: false });
      try {
        return {
          staleCount:
            db
              .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM players WHERE cfn_id = 999")
              .get()?.c ?? -1,
          players: db.query("SELECT * FROM players ORDER BY cfn_id ASC").all(),
          sessions: db.query("SELECT * FROM sessions ORDER BY started_at ASC").all(),
          sets: db.query("SELECT * FROM sets ORDER BY played_at ASC").all(),
          matches: db.query("SELECT * FROM matches ORDER BY played_at ASC").all(),
          phases: db.query("SELECT * FROM phases ORDER BY phase_id ASC").all(),
        };
      } finally {
        db.close();
      }
    };

    const firstSnapshot = snapshotDbState();
    expect(firstSnapshot.staleCount).toBe(0);

    // Repeat rebuild with identical inputs and verify bit-identical DB rows & attached note IDs
    const secondResult = await rebuildDatabase({ dbPath, archiveDir, notesPath, phasesConfigPath });
    expect(secondResult.phasesSeeded).toBe(firstResult.phasesSeeded);
    expect(secondResult.playersInserted).toBe(firstResult.playersInserted);
    expect(secondResult.sessionsInserted).toBe(firstResult.sessionsInserted);
    expect(secondResult.setsInserted).toBe(firstResult.setsInserted);
    expect(secondResult.matchesInserted).toBe(firstResult.matchesInserted);
    expect(secondResult.notesApplied).toEqual(firstResult.notesApplied);
    expect(secondResult.unmatchedSessionNotes).toEqual([]);

    const secondSnapshot = snapshotDbState();
    expect(secondSnapshot).toEqual(firstSnapshot);

    const db = openDatabase({ path: dbPath, applySchema: false });
    try {
      // Verify Phase 14 opener does NOT compute cross-phase mr_delta (must be null)
      const p14Match = db
        .query<
          {
            my_mr_before: number | null;
            my_mr_after: number | null;
            mr_delta: number | null;
            tags: string | null;
            notes: string | null;
          },
          []
        >(
          "SELECT my_mr_before, my_mr_after, mr_delta, tags, notes FROM matches WHERE replay_id = 'M9_P14_G1'",
        )
        .get();
      expect(p14Match).toEqual({
        my_mr_before: 1560,
        my_mr_after: null,
        mr_delta: null,
        tags: '["sa3-cashout"]',
        notes: "Phase 14 opener",
      });

      // Verify intra-phase delta on M2_S1_G2 (-8 under pre-match timing: 1616 -> 1608)
      const m2 = db
        .query<
          {
            my_mr_before: number | null;
            my_mr_after: number | null;
            mr_delta: number | null;
            game_in_set: number;
          },
          []
        >(
          "SELECT my_mr_before, my_mr_after, mr_delta, game_in_set FROM matches WHERE replay_id = 'M2_S1_G2'",
        )
        .get();
      expect(m2).toEqual({
        my_mr_before: 1616,
        my_mr_after: 1608,
        mr_delta: -8,
        game_in_set: 2,
      });

      // Verify session note stayed anchored on expectedSess1Id
      const sessRow = db
        .query<{ focus_goal: string | null; notes: string | null }, [string]>(
          "SELECT focus_goal, notes FROM sessions WHERE session_id = ?1",
        )
        .get(expectedSess1Id);
      expect(sessRow).toEqual({
        focus_goal: "Anti-air Dragonlash",
        notes: "Good patience",
      });

      // Verify set outcomes across all 6 sets
      const setOutcomes = db
        .query<{ set_outcome: string; games_won: number; games_lost: number }, []>(
          "SELECT set_outcome, games_won, games_lost FROM sets ORDER BY played_at ASC",
        )
        .all();
      expect(setOutcomes).toEqual([
        { set_outcome: "WIN", games_won: 2, games_lost: 0 },
        { set_outcome: "ONE_AND_DONE_LOSS", games_won: 0, games_lost: 1 },
        { set_outcome: "LOSS", games_won: 1, games_lost: 2 },
        { set_outcome: "DRAW", games_won: 0, games_lost: 0 },
        { set_outcome: "ONE_AND_DONE_WIN", games_won: 1, games_lost: 0 },
        { set_outcome: "ONE_AND_DONE_WIN", games_won: 1, games_lost: 0 },
      ]);

      // Verify opponent latest name snapshot and private rival flag
      const rival = db
        .query<{ latest_name: string; is_rival: number; notes: string | null }, []>(
          "SELECT latest_name, is_rival, notes FROM players WHERE cfn_id = 2111111111",
        )
        .get();
      expect(rival).toEqual({
        latest_name: "KenOppRenamed",
        is_rival: 1,
        notes: "Always wakeup throws",
      });

      // Verify phase watermarks
      const p13 = db
        .query<
          { starting_mr: number | null; peak_mr: number | null; ending_mr: number | null },
          []
        >("SELECT starting_mr, peak_mr, ending_mr FROM phases WHERE phase_id = 13")
        .get();
      expect(p13).toEqual({ starting_mr: 1608, peak_mr: 1690, ending_mr: 1690 });
    } finally {
      db.close();
    }

    // Archive file must stay byte-for-byte identical
    expect(await Bun.file(getPhaseArchivePath(13, archiveDir)).text()).toBe(phase13Before);
  });

  test("preserves private session notes across earlier archive backfills and reports unmatched keys", async () => {
    const dir = await makeTempDir();
    const archiveDir = join(dir, "archive");
    const dbPath = join(dir, "backfill.db");
    const notesPath = join(dir, "private", "notes.json");

    const tBase = 1785560000;
    const origSessMatch = buildMatch({
      replay_id: "ORIG_S1_M1",
      played_at: tBase + 7200,
      phase_id: 13,
      my_mr_reported: 1620,
    });
    const origSessId = computeSessionId(origSessMatch);

    await appendMatchesToArchive([origSessMatch], { archiveDir });
    await mkdir(join(dir, "private"), { recursive: true });
    await Bun.write(
      notesPath,
      JSON.stringify({
        v: 1,
        players: {},
        sessions: {
          [origSessId]: { focus_goal: "Whiff punish cr.MK", notes: "Original session note" },
          legacy_missing_sess: { notes: "Stale manual key" },
        },
        matches: {},
      }),
    );

    const beforeBackfill = await rebuildDatabase({ dbPath, archiveDir, notesPath });
    expect(beforeBackfill.sessionsInserted).toBe(1);
    expect(beforeBackfill.notesApplied.sessionsUpdated).toBe(1);
    expect(beforeBackfill.unmatchedSessionNotes).toEqual(["legacy_missing_sess"]);

    // Backfill an earlier, separate Phase 13 session (> 45m before ORIG_S1_M1)
    const earlierBackfillMatch = buildMatch({
      replay_id: "BACKFILL_S0_M1",
      played_at: tBase,
      phase_id: 13,
      my_mr_reported: 1580,
    });
    const earlierSessId = computeSessionId(earlierBackfillMatch);
    expect(earlierSessId).not.toBe(origSessId);

    await appendMatchesToArchive([earlierBackfillMatch], { archiveDir });

    const afterBackfill = await rebuildDatabase({ dbPath, archiveDir, notesPath });
    expect(afterBackfill.sessionsInserted).toBe(2);
    expect(afterBackfill.notesApplied.sessionsUpdated).toBe(1);
    expect(afterBackfill.unmatchedSessionNotes).toEqual(["legacy_missing_sess"]);

    const db = openDatabase({ path: dbPath, applySchema: false });
    try {
      const origRow = db
        .query<{ focus_goal: string | null; notes: string | null }, [string]>(
          "SELECT focus_goal, notes FROM sessions WHERE session_id = ?1",
        )
        .get(origSessId);
      expect(origRow).toEqual({
        focus_goal: "Whiff punish cr.MK",
        notes: "Original session note",
      });

      const backfilledRow = db
        .query<{ focus_goal: string | null; notes: string | null }, [string]>(
          "SELECT focus_goal, notes FROM sessions WHERE session_id = ?1",
        )
        .get(earlierSessId);
      expect(backfilledRow).toEqual({
        focus_goal: null,
        notes: null,
      });
    } finally {
      db.close();
    }
  });

  test("reconciles private session notes when a same-phase backfill shifts a session opener and flags collisions", async () => {
    const dir = await makeTempDir();
    const archiveDir = join(dir, "archive");
    const dbPath = join(dir, "same-sess-backfill.db");
    const notesPath = join(dir, "private", "notes.json");
    const tBase = 1785565000;

    const origOpener = buildMatch({
      replay_id: "SAME_ORIG_1",
      played_at: tBase + 300,
      phase_id: 13,
      my_mr_reported: 1615,
    });
    const origId = computeSessionId(origOpener);

    await appendMatchesToArchive([origOpener], { archiveDir });
    await mkdir(join(dir, "private"), { recursive: true });
    await Bun.write(
      notesPath,
      JSON.stringify({
        v: 1,
        players: {},
        sessions: {
          [origId]: {
            focus_goal: "Drive Rush check",
            notes: "Keep session note across opener shift",
          },
        },
        matches: {},
      }),
    );

    const first = await rebuildDatabase({ dbPath, archiveDir, notesPath });
    expect(first.sessionsInserted).toBe(1);
    expect(first.reconciledSessionNotes).toEqual({});
    expect(first.unmatchedSessionNotes).toEqual([]);

    // Backfill an earlier match 5 minutes before origOpener (inside 45m gap -> SAME merged session)
    const earlierInSameSession = buildMatch({
      replay_id: "SAME_BACKFILL_0",
      played_at: tBase,
      phase_id: 13,
      my_mr_reported: 1607,
    });
    const mergedId = computeSessionId(earlierInSameSession);
    expect(mergedId).not.toBe(origId);

    await appendMatchesToArchive([earlierInSameSession], { archiveDir });

    const second = await rebuildDatabase({ dbPath, archiveDir, notesPath });
    expect(second.sessionsInserted).toBe(1);
    expect(second.notesApplied.sessionsUpdated).toBe(1);
    expect(second.reconciledSessionNotes).toEqual({ [origId]: mergedId });
    expect(second.unmatchedSessionNotes).toEqual([]);

    const db = openDatabase({ path: dbPath, applySchema: false });
    try {
      const mergedRow = db
        .query<
          { focus_goal: string | null; notes: string | null; matches_played: number },
          [string]
        >("SELECT focus_goal, notes, matches_played FROM sessions WHERE session_id = ?1")
        .get(mergedId);
      expect(mergedRow).toEqual({
        focus_goal: "Drive Rush check",
        notes: "Keep session note across opener shift",
        matches_played: 2,
      });
    } finally {
      db.close();
    }

    // Colliding overlay keys: if BOTH mergedId and origId have notes, mergedId wins without silent overwrite
    await Bun.write(
      notesPath,
      JSON.stringify({
        v: 1,
        players: {},
        sessions: {
          [mergedId]: { focus_goal: "Direct new opener note", notes: "Winner" },
          [origId]: { focus_goal: "Secondary match note", notes: "Must not overwrite" },
        },
        matches: {},
      }),
    );

    const collisionRun = await rebuildDatabase({ dbPath, archiveDir, notesPath });
    expect(collisionRun.notesApplied.sessionsUpdated).toBe(1);
    expect(collisionRun.reconciledSessionNotes).toEqual({});
    expect(collisionRun.unmatchedSessionNotes).toEqual([origId]);

    const verifyDb = openDatabase({ path: dbPath, applySchema: false });
    try {
      const winnerRow = verifyDb
        .query<{ focus_goal: string | null; notes: string | null }, [string]>(
          "SELECT focus_goal, notes FROM sessions WHERE session_id = ?1",
        )
        .get(mergedId);
      expect(winnerRow).toEqual({
        focus_goal: "Direct new opener note",
        notes: "Winner",
      });
    } finally {
      verifyDb.close();
    }
  });

  test("isolates Ryu phase watermarks from secondary characters, tracks LP deltas, and splits back-to-back & 3-game capped FT2 sets", async () => {
    const dir = await makeTempDir();
    const archiveDir = join(dir, "archive");
    const dbPath = join(dir, "domain.db");
    const notesPath = join(dir, "missing-notes.json");
    const t0 = 1785600000;

    const matches: ArchiveMatch[] = [
      // Tracked Ryu Phase 13 MR (1600 -> 1624)
      buildMatch({
        replay_id: "DOM_RYU_1",
        played_at: t0,
        phase_id: 13,
        my_char_id: "ryu",
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1600,
        opp_cfn_id: 2555555555,
      }),
      buildMatch({
        replay_id: "DOM_RYU_2",
        played_at: t0 + 180,
        phase_id: 13,
        my_char_id: "ryu",
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1624,
        opp_cfn_id: 2555555555,
      }),
      // Immediately queue the SAME opponent within 10m with no intervening opponent -> MUST start Set 2 (game_in_set = 1)
      buildMatch({
        replay_id: "DOM_RYU_3",
        played_at: t0 + 360,
        phase_id: 13,
        my_char_id: "ryu",
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1618,
        opp_cfn_id: 2555555555,
      }),
      // Secondary character Ken reaches 1850 MR + another player's Ryu at 1950 MR -> must NOT pollute tracked Ryu watermarks
      buildMatch({
        replay_id: "DOM_KEN_1",
        played_at: t0 + 500,
        phase_id: 13,
        my_char_id: "ken",
        my_mr_reported: 1800,
        opp_cfn_id: 2666666666,
      }),
      buildMatch({
        replay_id: "DOM_KEN_2",
        played_at: t0 + 680,
        phase_id: 13,
        my_char_id: "ken",
        my_mr_reported: 1850,
        opp_cfn_id: 2666666666,
      }),
      buildMatch({
        replay_id: "DOM_ALT_CFN",
        played_at: t0 + 750,
        phase_id: 13,
        my_cfn_id: 1999999999,
        my_char_id: "ryu",
        my_mr_reported: 1950,
        opp_cfn_id: 2666666666,
      }),
      // 4 consecutive games vs same opponent (WIN, LOSS, DRAW, WIN) within 10m -> caps Set at 3 games and starts new set at game 4
      buildMatch({
        replay_id: "DOM_CAP_1",
        played_at: t0 + 1200,
        phase_id: 13,
        my_char_id: "ryu",
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1620,
        opp_cfn_id: 2777777777,
      }),
      buildMatch({
        replay_id: "DOM_CAP_2",
        played_at: t0 + 1380,
        phase_id: 13,
        my_char_id: "ryu",
        result: MATCH_RESULT.LOSS,
        rounds_won: 0,
        rounds_lost: 2,
        my_mr_reported: 1612,
        opp_cfn_id: 2777777777,
      }),
      buildMatch({
        replay_id: "DOM_CAP_3",
        played_at: t0 + 1560,
        phase_id: 13,
        my_char_id: "ryu",
        result: MATCH_RESULT.DRAW,
        rounds_won: 1,
        rounds_lost: 1,
        round_finishes: ["W:KO", "L:KO", "D:DRAW"],
        my_mr_reported: 1612,
        opp_cfn_id: 2777777777,
      }),
      buildMatch({
        replay_id: "DOM_CAP_4",
        played_at: t0 + 1740,
        phase_id: 13,
        my_char_id: "ryu",
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1620,
        opp_cfn_id: 2777777777,
      }),
      buildMatch({
        replay_id: "DOM_CTRL_CLASSIC",
        played_at: t0 + 2100,
        phase_id: 13,
        my_char_id: "ryu",
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1620,
        opp_cfn_id: 2888888888,
        opp_control_type: "classic",
      }),
      buildMatch({
        replay_id: "DOM_CTRL_MODERN",
        played_at: t0 + 2280,
        phase_id: 13,
        my_char_id: "ryu",
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1620,
        opp_cfn_id: 2888888888,
        opp_control_type: "modern",
      }),
      // Phase 5 LP progression (rating_type = LP)
      buildMatch({
        replay_id: "DOM_LP_1",
        played_at: 1722500000,
        phase_id: 5,
        my_char_id: "ryu",
        rating_type: "LP",
        my_mr_reported: null,
        my_lp_reported: 22000,
        my_rank_code: 35,
        result: MATCH_RESULT.WIN,
        opp_cfn_id: 2444444444,
        opp_mr: null,
        opp_lp: 22100,
        opp_rank_code: 35,
      }),
      buildMatch({
        replay_id: "DOM_LP_2",
        played_at: 1722500180,
        phase_id: 5,
        my_char_id: "ryu",
        rating_type: "LP",
        my_mr_reported: null,
        my_lp_reported: 22050,
        my_rank_code: 35,
        result: MATCH_RESULT.WIN,
        opp_cfn_id: 2444444444,
        opp_mr: null,
        opp_lp: 22150,
        opp_rank_code: 35,
      }),
    ];

    await appendMatchesToArchive(matches, { archiveDir });
    const res = await rebuildDatabase({ dbPath, archiveDir, notesPath });
    expect(res.matchesInserted).toBe(matches.length);

    const db = openDatabase({ path: dbPath, applySchema: false });
    try {
      // Phase 13 watermark reflects tracked Ryu only (1600 start, 1624 peak, 1620 end), ignoring Ken 1850 & alt CFN 1950
      const p13 = db
        .query<
          { starting_mr: number | null; peak_mr: number | null; ending_mr: number | null },
          []
        >("SELECT starting_mr, peak_mr, ending_mr FROM phases WHERE phase_id = 13")
        .get();
      expect(p13).toEqual({ starting_mr: 1600, peak_mr: 1624, ending_mr: 1620 });

      // Ken still gets per-match MR reconstruction (+50 on DOM_KEN_1, null tail on DOM_KEN_2)
      const ken1 = db
        .query<
          { my_mr_before: number | null; my_mr_after: number | null; mr_delta: number | null },
          []
        >("SELECT my_mr_before, my_mr_after, mr_delta FROM matches WHERE replay_id = 'DOM_KEN_1'")
        .get();
      expect(ken1).toEqual({ my_mr_before: 1800, my_mr_after: 1850, mr_delta: 50 });

      const ken2 = db
        .query<
          { my_mr_before: number | null; my_mr_after: number | null; mr_delta: number | null },
          []
        >("SELECT my_mr_before, my_mr_after, mr_delta FROM matches WHERE replay_id = 'DOM_KEN_2'")
        .get();
      expect(ken2).toEqual({ my_mr_before: 1850, my_mr_after: null, mr_delta: null });

      // Back-to-back sets vs 2555555555 split cleanly
      const b2b = db
        .query<{ replay_id: string; set_id: string; game_in_set: number }, []>(
          "SELECT replay_id, set_id, game_in_set FROM matches WHERE replay_id IN ('DOM_RYU_1', 'DOM_RYU_2', 'DOM_RYU_3') ORDER BY played_at ASC",
        )
        .all();
      expect(b2b[0]?.game_in_set).toBe(1);
      expect(b2b[1]?.game_in_set).toBe(2);
      expect(b2b[0]?.set_id).toBe(b2b[1]?.set_id ?? "");
      expect(b2b[2]?.game_in_set).toBe(1);
      expect(b2b[2]?.set_id).not.toBe(b2b[1]?.set_id);

      // 3-game cap splits WIN, LOSS, DRAW, WIN at game 4
      const capRows = db
        .query<{ replay_id: string; set_id: string; game_in_set: number }, []>(
          "SELECT replay_id, set_id, game_in_set FROM matches WHERE replay_id LIKE 'DOM_CAP_%' ORDER BY played_at ASC",
        )
        .all();
      expect(capRows.map((r) => r.game_in_set)).toEqual([1, 2, 3, 1]);
      expect(capRows[2]?.set_id).toBe(capRows[0]?.set_id ?? "");
      expect(capRows[3]?.set_id).not.toBe(capRows[2]?.set_id);

      const capSets = db
        .query<{ set_outcome: string; games_won: number; games_lost: number }, []>(
          "SELECT set_outcome, games_won, games_lost FROM sets WHERE opp_cfn_id = 2777777777 ORDER BY played_at ASC",
        )
        .all();
      expect(capSets).toEqual([
        { set_outcome: "DRAW", games_won: 1, games_lost: 1 },
        { set_outcome: "ONE_AND_DONE_WIN", games_won: 1, games_lost: 0 },
      ]);

      // LP delta reconstruction
      const lpRow = db
        .query<
          {
            my_lp_before: number | null;
            my_lp_after: number | null;
            lp_delta: number | null;
            mr_delta: number | null;
          },
          []
        >(
          "SELECT my_lp_before, my_lp_after, lp_delta, mr_delta FROM matches WHERE replay_id = 'DOM_LP_2'",
        )
        .get();
      expect(lpRow).toEqual({
        my_lp_before: 22050,
        my_lp_after: null,
        lp_delta: null,
        mr_delta: null,
      });

      const lpSet = db
        .query<{ net_lp_delta: number }, []>(
          "SELECT net_lp_delta FROM sets WHERE opp_cfn_id = 2444444444",
        )
        .get();
      expect(lpSet).toEqual({ net_lp_delta: 50 });

      const ctrlSplit = db
        .query<{ set_id: string; opp_control_type: string; set_outcome: string }, []>(
          "SELECT set_id, opp_control_type, set_outcome FROM sets WHERE opp_cfn_id = 2888888888 ORDER BY played_at ASC",
        )
        .all();
      expect(ctrlSplit).toHaveLength(2);
      expect(ctrlSplit[0]?.opp_control_type).toBe("classic");
      expect(ctrlSplit[1]?.opp_control_type).toBe("modern");
    } finally {
      db.close();
    }
  });

  test("preserves existing database on failure, rejects overlapping or missing inputs, and accepts explicit empty archives", async () => {
    const dir = await makeTempDir();
    const phasesConfigPath = await writeFixedPhasesConfig(dir);
    const emptyArchiveDir = join(dir, "empty-archive");
    await mkdir(emptyArchiveDir, { recursive: true });

    const emptyResult = await rebuildDatabase({
      dbPath: join(dir, "empty.db"),
      archiveDir: emptyArchiveDir,
      notesPath: join(dir, "missing-notes.json"),
      phasesConfigPath,
    });
    expect(emptyResult.phasesSeeded).toBe(15);
    expect(emptyResult.matchesInserted).toBe(0);
    expect(emptyResult.dbBytes).toBeGreaterThan(0);

    // Seed an existing DB and verify failure leaves it intact with zero staging artifacts
    const dbPath = join(dir, "existing.db");
    const seededDb = openDatabase({ path: dbPath });
    seededDb.run(
      "INSERT INTO players (cfn_id, latest_name, first_seen_at, last_seen_at) VALUES (777, 'Sentinel', 100, 100)",
    );
    seededDb.close();

    const badPhaseArchive = join(dir, "bad-phase-archive");
    await appendMatchesToArchive([buildMatch({ replay_id: "BAD_P15", phase_id: 15 })], {
      archiveDir: badPhaseArchive,
    });

    await expect(
      rebuildDatabase({
        dbPath,
        archiveDir: badPhaseArchive,
        notesPath: join(dir, "missing-notes.json"),
        phasesConfigPath,
      }),
    ).rejects.toThrow();

    await expect(
      rebuildDatabase({
        dbPath,
        archiveDir: join(dir, "nonexistent-archive"),
        notesPath: join(dir, "missing-notes.json"),
        phasesConfigPath,
      }),
    ).rejects.toThrow(/does not exist/);

    // Sentinel DB must still be readable and intact, with no leftover .tmp staging files
    const verifyDb = openDatabase({ path: dbPath, applySchema: false });
    try {
      const sentinel = verifyDb
        .query<{ latest_name: string }, []>("SELECT latest_name FROM players WHERE cfn_id = 777")
        .get();
      expect(sentinel?.latest_name).toBe("Sentinel");
    } finally {
      verifyDb.close();
    }
    const dirEntries = await readdir(dir);
    expect(dirEntries.some((entry) => entry.includes(".tmp"))).toBe(false);

    // Overlap rejection: --db matching notes.json or inside archiveDir must not clobber inputs
    const overlapNotes = join(dir, "overlap-notes.json");
    const originalNotesText = JSON.stringify({ v: 1, players: {}, sessions: {}, matches: {} });
    await Bun.write(overlapNotes, originalNotesText);

    await expect(
      rebuildDatabase({
        dbPath: overlapNotes,
        archiveDir: emptyArchiveDir,
        notesPath: overlapNotes,
        phasesConfigPath,
      }),
    ).rejects.toThrow(/overlap/);
    expect(await Bun.file(overlapNotes).text()).toBe(originalNotesText);

    await expect(
      rebuildDatabase({
        dbPath: join(emptyArchiveDir, "inside.db"),
        archiveDir: emptyArchiveDir,
        notesPath: overlapNotes,
        phasesConfigPath,
      }),
    ).rejects.toThrow(/overlap/);

    await expect(
      rebuildDatabase({
        dbPath: "   ",
        archiveDir: emptyArchiveDir,
        phasesConfigPath,
      }),
    ).rejects.toThrow(/cannot be empty/);
  });

  test("enforces symlink traversal safety, destination permissions, connection quiesce, and target constraints", async () => {
    const dir = await makeTempDir();
    const phasesConfigPath = await writeFixedPhasesConfig(dir);
    const emptyArchiveDir = join(dir, "empty-archive");
    await mkdir(emptyArchiveDir, { recursive: true });

    // 1. Symlink before '..' resolves real directory before collapsing '..'
    const targetDir = join(dir, "target");
    const targetSubdir = join(targetDir, "subdir");
    const workDir = join(dir, "work");
    await mkdir(targetSubdir, { recursive: true });
    await mkdir(workDir, { recursive: true });
    const symlinkNotes = join(targetDir, "notes.json");
    const sentinelNotes = JSON.stringify({ v: 1, players: {}, sessions: {}, matches: {} });
    await Bun.write(symlinkNotes, sentinelNotes);
    await symlink(targetSubdir, join(workDir, "link"));

    await expect(
      rebuildDatabase({
        dbPath: `${join(workDir, "link")}/../notes.json`,
        archiveDir: emptyArchiveDir,
        notesPath: symlinkNotes,
        phasesConfigPath,
      }),
    ).rejects.toThrow(/overlap/);
    expect(await Bun.file(symlinkNotes).text()).toBe(sentinelNotes);

    await expect(
      rebuildDatabase({
        dbPath: `${join(dir, "nonexistent-dir")}/../escaped.db`,
        archiveDir: emptyArchiveDir,
        phasesConfigPath,
      }),
    ).rejects.toThrow(/parent traversal/);

    // 2. Existing restricted file permissions (0600) are preserved across rebuild (CWE-732)
    const restrictedDbPath = join(dir, "restricted.db");
    await rebuildDatabase({
      dbPath: restrictedDbPath,
      archiveDir: emptyArchiveDir,
      notesPath: join(dir, "missing-notes.json"),
      phasesConfigPath,
    });
    await chmod(restrictedDbPath, 0o600);
    await rebuildDatabase({
      dbPath: restrictedDbPath,
      archiveDir: emptyArchiveDir,
      notesPath: join(dir, "missing-notes.json"),
      phasesConfigPath,
    });
    const restrictedStat = await stat(restrictedDbPath);
    expect(restrictedStat.mode & 0o777).toBe(0o600);

    // 3. Reject when another SQLite connection holds the target DB open (preserving it intact)
    const liveConn = new Database(restrictedDbPath);
    liveConn.exec("PRAGMA journal_mode = WAL;");
    try {
      await expect(
        rebuildDatabase({
          dbPath: restrictedDbPath,
          archiveDir: emptyArchiveDir,
          notesPath: join(dir, "missing-notes.json"),
          phasesConfigPath,
        }),
      ).rejects.toThrow(/in use by another connection/);
    } finally {
      liveConn.close();
    }

    // 4. Reject if a directory sits at a WAL sidecar path before renaming
    const sidecarBlockedDb = join(dir, "sidecar-blocked.db");
    await mkdir(`${sidecarBlockedDb}-wal`, { recursive: true });
    await expect(
      rebuildDatabase({
        dbPath: sidecarBlockedDb,
        archiveDir: emptyArchiveDir,
        notesPath: join(dir, "missing-notes.json"),
        phasesConfigPath,
      }),
    ).rejects.toThrow(/cannot be a directory/);

    // 5. Reject file: URI DB targets while preserving :memory:
    await expect(
      rebuildDatabase({
        dbPath: `file:${join(dir, "uri.db")}`,
        archiveDir: emptyArchiveDir,
        phasesConfigPath,
      }),
    ).rejects.toThrow(/file: URI/);

    const memResult = await rebuildDatabase({
      dbPath: ":memory:",
      archiveDir: emptyArchiveDir,
      notesPath: join(dir, "missing-notes.json"),
      phasesConfigPath,
    });
    expect(memResult.matchesInserted).toBe(0);
    expect(memResult.phasesSeeded).toBe(15);

    // 6. Keep DB owner-only (0600) when private notes apply even if prior DB was 0644; preserve 0644 when no notes apply
    const permArchive = join(dir, "perm-archive");
    const permMatch = buildMatch({ replay_id: "PERM_01", phase_id: 13 });
    await appendMatchesToArchive([permMatch], { archiveDir: permArchive });

    const permDbPath = join(dir, "perm.db");
    await rebuildDatabase({
      dbPath: permDbPath,
      archiveDir: permArchive,
      notesPath: join(dir, "missing-notes.json"),
      phasesConfigPath,
    });
    await chmod(permDbPath, 0o644);
    await rebuildDatabase({
      dbPath: permDbPath,
      archiveDir: permArchive,
      notesPath: join(dir, "missing-notes.json"),
      phasesConfigPath,
    });
    expect((await stat(permDbPath)).mode & 0o777).toBe(0o644);

    const permNotesPath = join(dir, "perm-notes.json");
    await Bun.write(
      permNotesPath,
      JSON.stringify({
        v: 1,
        players: {},
        sessions: {},
        matches: { PERM_01: { notes: "Secret note" } },
      }),
    );
    await rebuildDatabase({
      dbPath: permDbPath,
      archiveDir: permArchive,
      notesPath: permNotesPath,
      phasesConfigPath,
    });
    expect((await stat(permDbPath)).mode & 0o777).toBe(0o600);

    // 7. Hold exclusive quiesce through renameFn, verify switch to DELETE, and restore WAL on failure
    const walDbPath = join(dir, "wal-restore.db");
    const walStagingPath = join(dir, "wal-staging.db");
    await rebuildDatabase({
      dbPath: walDbPath,
      archiveDir: permArchive,
      notesPath: join(dir, "missing-notes.json"),
      phasesConfigPath,
    });
    await rebuildDatabase({
      dbPath: walStagingPath,
      archiveDir: emptyArchiveDir,
      notesPath: join(dir, "missing-notes.json"),
      phasesConfigPath,
    });
    let sawExclusiveLockDuringRename = false;
    let sawDeleteHeaderDuringRename = false;
    await expect(
      publishStagedDatabase({
        stagingDbPath: walStagingPath,
        resolvedDbPath: walDbPath,
        dbPath: walDbPath,
        existingMode: 0o600,
        renameFn: async () => {
          const intruder = new Database(walDbPath);
          try {
            intruder.exec("PRAGMA busy_timeout = 0;");
            intruder.query("SELECT COUNT(*) AS c FROM matches").get();
          } catch {
            sawExclusiveLockDuringRename = true;
          } finally {
            intruder.close();
          }
          // SQLite header bytes 18..19 indicate DELETE mode (1, 1) vs WAL mode (2, 2).
          const headerBytes = new Uint8Array(await Bun.file(walDbPath).slice(18, 20).arrayBuffer());
          sawDeleteHeaderDuringRename =
            headerBytes[0] === 1 &&
            headerBytes[1] === 1 &&
            !(await Bun.file(`${walDbPath}-wal`).exists());
          throw new Error("simulated rename failure");
        },
      }),
    ).rejects.toThrow(/simulated rename failure/);
    expect(sawExclusiveLockDuringRename).toBe(true);
    expect(sawDeleteHeaderDuringRename).toBe(true);

    const restoredWalDb = new Database(walDbPath);
    try {
      const modeRow = restoredWalDb
        .query<{ journal_mode: string }, []>("PRAGMA journal_mode")
        .get();
      expect(modeRow?.journal_mode.toLowerCase()).toBe("wal");
      const rowCount = restoredWalDb
        .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM matches")
        .get();
      expect(rowCount?.c).toBe(1);
    } finally {
      restoredWalDb.close();
    }

    // 8. OS-scoped rebuild lock blocks concurrent rebuilds and releases automatically on SIGKILL
    const lockDbPath = join(dir, "lock-test.db");
    const lockFilePath = `${lockDbPath}.rebuild.lock`;
    const lockHolder = Bun.spawn(
      [
        "bun",
        "-e",
        `
          import { Database } from "bun:sqlite";
          const db = new Database(${JSON.stringify(lockFilePath)}, { create: true });
          db.exec("PRAGMA busy_timeout = 0;");
          db.exec("PRAGMA journal_mode = DELETE;");
          db.exec("PRAGMA locking_mode = EXCLUSIVE;");
          db.exec("BEGIN EXCLUSIVE;");
          console.log("LOCKED");
          setInterval(() => {
            db.query("SELECT 1").get();
          }, 60_000);
        `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    try {
      const reader = lockHolder.stdout.getReader();
      const chunk = await reader.read();
      reader.releaseLock();
      expect(new TextDecoder().decode(chunk.value).trim()).toBe("LOCKED");

      await expect(
        rebuildDatabase({
          dbPath: lockDbPath,
          archiveDir: emptyArchiveDir,
          notesPath: join(dir, "missing-notes.json"),
          phasesConfigPath,
        }),
      ).rejects.toThrow(/already in progress/);

      lockHolder.kill(9);
      await lockHolder.exited;

      const afterSigkill = await rebuildDatabase({
        dbPath: lockDbPath,
        archiveDir: emptyArchiveDir,
        notesPath: join(dir, "missing-notes.json"),
        phasesConfigPath,
      });
      expect(afterSigkill.phasesSeeded).toBe(15);
    } finally {
      lockHolder.kill(9);
      await lockHolder.exited.catch(() => {});
    }

    // 9. Reject trailing path separator on --db and overlap on ..foo.db inside archiveDir
    await expect(
      rebuildDatabase({
        dbPath: `${join(dir, "trailing.db")}/`,
        archiveDir: emptyArchiveDir,
        phasesConfigPath,
      }),
    ).rejects.toThrow(/path separator/);

    await expect(
      rebuildDatabase({
        dbPath: join(emptyArchiveDir, "..foo.db"),
        archiveDir: emptyArchiveDir,
        phasesConfigPath,
      }),
    ).rejects.toThrow(/overlap/);

    // 10. Same-process lock failure does not drop an active POSIX fcntl lock held in this process
    const inProcDbPath = join(dir, "inproc-lock.db");
    const inProcLockPath = `${inProcDbPath}.rebuild.lock`;
    const inProcHolder = new Database(inProcLockPath, { create: true });
    inProcHolder.exec(
      "PRAGMA busy_timeout = 0; PRAGMA journal_mode = DELETE; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;",
    );
    try {
      await expect(
        rebuildDatabase({
          dbPath: inProcDbPath,
          archiveDir: emptyArchiveDir,
          notesPath: join(dir, "missing-notes.json"),
          phasesConfigPath,
        }),
      ).rejects.toThrow(/already in progress/);

      const probe = Bun.spawnSync(
        [
          "bun",
          "-e",
          `
            import { Database } from "bun:sqlite";
            const db = new Database(${JSON.stringify(inProcLockPath)});
            db.exec("PRAGMA busy_timeout = 0;");
            try {
              db.exec("BEGIN EXCLUSIVE;");
              console.log("UNEXPECTED_ACQUIRE");
            } catch (err) {
              console.log(err instanceof Error ? err.message : String(err));
            } finally {
              db.close();
            }
          `,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(new TextDecoder().decode(probe.stdout).toLowerCase()).toContain("locked");
    } finally {
      try {
        inProcHolder.exec("ROLLBACK;");
      } catch {
        // Ignore rollback errors on cleanup.
      }
      inProcHolder.close();
    }

    // 11. Post-switch quiesce failure (e.g. busy BEGIN EXCLUSIVE) restores WAL mode
    await expect(
      publishStagedDatabase({
        stagingDbPath: walStagingPath,
        resolvedDbPath: walDbPath,
        dbPath: walDbPath,
        existingMode: 0o600,
        afterJournalSwitchFn: () => {
          throw new Error("database is locked");
        },
      }),
    ).rejects.toThrow(/in use by another connection/);

    const afterQuiesceFailDb = new Database(walDbPath);
    try {
      const modeRow = afterQuiesceFailDb
        .query<{ journal_mode: string }, []>("PRAGMA journal_mode")
        .get();
      expect(modeRow?.journal_mode.toLowerCase()).toBe("wal");
      const rowCount = afterQuiesceFailDb
        .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM matches")
        .get();
      expect(rowCount?.c).toBe(1);
    } finally {
      afterQuiesceFailDb.close();
    }

    // 12. Reject concurrent destination creation when existingMode was null at lock start
    const raceDbPath = join(dir, "race-created.db");
    const raceStagingPath = join(dir, "race-staging.db");
    await Bun.write(raceDbPath, "SENTINEL_DB");
    await Bun.write(raceStagingPath, "STAGED_DB");
    await expect(
      publishStagedDatabase({
        stagingDbPath: raceStagingPath,
        resolvedDbPath: raceDbPath,
        dbPath: raceDbPath,
        existingMode: null,
      }),
    ).rejects.toThrow(/created concurrently during rebuild/);
    expect(await Bun.file(raceDbPath).text()).toBe("SENTINEL_DB");
  });
});

describe("PR #4 synthetic generator, benchmark & CLI integration", () => {
  test("generateSyntheticMatches is deterministic, derives consistent rounds, isolates char ratings, and is schema-valid", () => {
    const first = generateSyntheticMatches(400, 42);
    const second = generateSyntheticMatches(400, 42);

    expect(first).toHaveLength(400);
    expect(first).toEqual(second);

    const phaseSet = new Set(first.map((m) => m.phase_id));
    expect(phaseSet.size).toBe(10);

    for (const match of first) {
      expect(() => ArchiveMatchSchema.parse(match)).not.toThrow();
      const finishes = match.round_finishes ?? [];
      expect(match.rounds_won).toBe(finishes.filter((tag) => tag.startsWith("W:")).length);
      expect(match.rounds_lost).toBe(finishes.filter((tag) => tag.startsWith("L:")).length);
    }

    // Verify per-character MR streams remain isolated when secondary characters appear
    const multiChar = generateSyntheticMatches(2500, 99);
    const prevRyuMrByPhase = new Map<number, number>();
    let sawSecondaryChar = false;
    for (const m of multiChar) {
      if (m.my_char_id !== "ryu") {
        sawSecondaryChar = true;
        continue;
      }
      if (m.rating_type === "MR" && m.my_mr_reported !== null) {
        const prev = prevRyuMrByPhase.get(m.phase_id);
        if (prev !== undefined) {
          // Single-match K=16 Elo delta is bounded strictly under 20 MR regardless of secondary chars
          expect(Math.abs(m.my_mr_reported - prev)).toBeLessThanOrEqual(20);
        }
        prevRyuMrByPhase.set(m.phase_id, m.my_mr_reported);
      }
    }
    expect(sawSecondaryChar).toBe(true);

    expect(generateSyntheticMatches(0)).toEqual([]);
    expect(() => generateSyntheticMatches(-5)).toThrow(RangeError);
  });

  test("runBenchmark isolates workDir runs, checks real SQLite query plans, and evaluateBenchmarkVerdict checks every threshold", async () => {
    const sharedWorkDir = await makeTempDir();
    const sentinelNotesPath = join(sharedWorkDir, "private", "notes.json");
    const sentinelArchivePath = getPhaseArchivePath(14, join(sharedWorkDir, "archive"));
    const sentinelDbPath = join(sharedWorkDir, "sf6_stats.db");
    await mkdir(join(sharedWorkDir, "private"), { recursive: true });
    await mkdir(join(sharedWorkDir, "archive"), { recursive: true });
    await Bun.write(sentinelNotesPath, '{"sentinel":true}');
    await Bun.write(sentinelArchivePath, '{"stale":true}\n');
    await Bun.write(sentinelDbPath, "sentinel-db");

    const okReport = await runBenchmark({ matchCount: 2500, seed: 1234, workDir: sharedWorkDir });
    expect(okReport.passed).toBe(true);
    expect(okReport.failures).toEqual([]);
    expect(okReport.rebuild.matchesInserted).toBe(2500);
    expect(okReport.queries).toHaveLength(7);

    // Verify updated analytical queries: 2_matchup_matrix (completed_sets), 3_ft2_set_adaptation, 6_session_stamina, 7_regional_rival_lookup
    const q2 = okReport.queries.find((q) => q.name === "2_matchup_matrix");
    const q3 = okReport.queries.find((q) => q.name === "3_ft2_set_adaptation");
    const q6 = okReport.queries.find((q) => q.name === "6_session_stamina");
    const q7 = okReport.queries.find((q) => q.name === "7_regional_rival_lookup");
    expect(q2?.rowCount).toBeGreaterThan(0);
    expect(q3?.rowCount).toBe(1);
    expect(q6?.rowCount).toBeGreaterThanOrEqual(1);
    expect(q7?.rowCount).toBeGreaterThanOrEqual(1);
    expect(q7?.rowCount).toBeLessThanOrEqual(50);
    for (const q of okReport.queries) {
      expect(q.usesIndex).toBe(true);
      expect(q.hasFullTableScan).toBe(false);
      expect(q.durationMs).toBeLessThan(10);
    }

    // Subsequent smaller run against the same workDir does not pick up stale partitions or touch caller files
    const secondRun = await runBenchmark({ matchCount: 50, seed: 1234, workDir: sharedWorkDir });
    expect(secondRun.rebuild.matchesInserted).toBe(50);
    expect(await Bun.file(sentinelNotesPath).text()).toBe('{"sentinel":true}');
    expect(await Bun.file(sentinelArchivePath).text()).toBe('{"stale":true}\n');
    expect(await Bun.file(sentinelDbPath).text()).toBe("sentinel-db");

    // Controlled verdict tests for every independent threshold failure
    const passingQueries: QueryBenchmarkResult[] = okReport.queries.map((q) => ({
      ...q,
      durationMs: 1.5,
      usesIndex: true,
      hasFullTableScan: false,
    }));

    expect(
      evaluateBenchmarkVerdict({
        matchCount: 100,
        matchesInserted: 99,
        dbBytes: 1024,
        durationMs: 100,
        queries: passingQueries,
      }).failures,
    ).toHaveLength(1);

    expect(
      evaluateBenchmarkVerdict(
        {
          matchCount: 100,
          matchesInserted: 100,
          dbBytes: 2048,
          durationMs: 100,
          queries: passingQueries,
        },
        { maxDbBytes: 1024 },
      ).failures,
    ).toEqual(["DB size 0.00 MB exceeds 0.00 MB limit"]);

    expect(
      evaluateBenchmarkVerdict(
        {
          matchCount: 100,
          matchesInserted: 100,
          dbBytes: 512,
          durationMs: 250,
          queries: passingQueries,
        },
        { maxRebuildMs: 200 },
      ).failures,
    ).toEqual(["Rebuild time 250.0 ms exceeds 200 ms limit"]);

    const scanQueries = passingQueries.map((q, idx) =>
      idx === 0 ? { ...q, hasFullTableScan: true } : q,
    );
    expect(
      evaluateBenchmarkVerdict({
        matchCount: 100,
        matchesInserted: 100,
        dbBytes: 512,
        durationMs: 100,
        queries: scanQueries,
      }).failures[0],
    ).toContain("did not use index");

    for (let i = 0; i < passingQueries.length; i += 1) {
      const targetQuery = passingQueries[i];
      if (targetQuery === undefined) {
        continue;
      }
      const slowQueries = passingQueries.map((q, idx) =>
        idx === i ? { ...q, durationMs: 12.5 } : q,
      );
      const verdict = evaluateBenchmarkVerdict(
        {
          matchCount: 100,
          matchesInserted: 100,
          dbBytes: 512,
          durationMs: 100,
          queries: slowQueries,
        },
        { maxQueryMs: 10 },
      );
      expect(verdict.passed).toBe(false);
      expect(verdict.failures).toHaveLength(1);
      expect(verdict.failures[0]).toContain(targetQuery.name);
    }
  });

  test("sf6 CLI validates rebuild/bench flags, keeps signed seeds, and prints --keep artifact paths", async () => {
    const dir = await makeTempDir();
    const archiveDir = join(dir, "archive");
    const dbPath = join(dir, "cli_rebuilt.db");
    const notesPath = join(dir, "notes.json");
    await Bun.write(notesPath, JSON.stringify({ v: 1, players: {}, sessions: {}, matches: {} }));

    await appendMatchesToArchive([buildMatch({ replay_id: "CLI_01" })], { archiveDir });

    const rebuildRes = await runCliProcess([
      "rebuild",
      "--db",
      dbPath,
      "--archive",
      archiveDir,
      "--notes",
      notesPath,
    ]);
    expect(rebuildRes.exitCode).toBe(0);
    expect(rebuildRes.stdout).toContain("Matches: 1");

    const invalidRebuildArgs: ReadonlyArray<readonly string[]> = [
      ["rebuild", "--bogus"],
      ["rebuild", "--archive", ""],
      ["rebuild", "--db", ""],
      ["rebuild", "--notes", "   "],
      ["rebuild", "--phases", ""],
      ["rebuild", "--db", notesPath, "--notes", notesPath],
    ];
    for (const cliArgs of invalidRebuildArgs) {
      const res = await runCliProcess(cliArgs);
      expect(res.exitCode).toBe(1);
    }

    const benchRes = await runCliProcess([
      "bench:100k",
      "--count",
      "200",
      "--seed",
      "-42",
      "--keep",
    ]);
    expect(benchRes.exitCode).toBe(0);
    expect(benchRes.stdout).toContain("Benchmark verdict: PASS");
    expect(benchRes.stdout).toContain("Matches: 200");
    const keptMatch = /Retained artifacts: (.+)/.exec(benchRes.stdout);
    const keptDbPath = keptMatch?.[1]?.trim();
    expect(keptDbPath).toBeDefined();
    if (keptDbPath !== undefined) {
      tempDirs.push(dirname(keptDbPath));
      expect(await Bun.file(keptDbPath).exists()).toBe(true);
    }

    const invalidBenchArgs: ReadonlyArray<readonly string[]> = [
      ["bench:100k", "--count", ""],
      ["bench:100k", "--count", "0"],
      ["bench:100k", "--count", "-1"],
      ["bench:100k", "--seed", ""],
      ["bench:100k", "--seed", " "],
      ["bench:100k", "--unknown"],
    ];
    for (const cliArgs of invalidBenchArgs) {
      const res = await runCliProcess(cliArgs);
      expect(res.exitCode).toBe(1);
    }
  });
});
