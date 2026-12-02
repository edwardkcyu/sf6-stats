import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ArchiveMatchSchema,
  MATCH_RESULT,
  SESSION_GAP_SECONDS,
  SET_MAX_GAP_SECONDS,
  type ArchiveMatch,
} from "@sf6-stats/shared";
import { generateSyntheticMatches, runBenchmark } from "../src/bench/seed100k";
import { rebuildDatabase } from "../src/commands/rebuild";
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
  test("rebuilds sessions, FT2 sets, intra-phase MR deltas, and private notes idempotently", async () => {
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
    // - Set 5 (ONE_AND_DONE_WIN vs LukeOpp at t0 + 1600 + SESSION_GAP_SECONDS + 1)
    // Phase 14 Session 3 (phase boundary reset: MR jumps from 1690 to 1560, mr_delta MUST be null!):
    // - Set 6 (ONE_AND_DONE_WIN vs KenOppRenamed at Phase 14 start)
    const t0 = 1785550000;
    const tSess2 = t0 + 1600 + SESSION_GAP_SECONDS + 10;
    const tPhase14 = 1793500000;

    const matches: ArchiveMatch[] = [
      buildMatch({
        replay_id: "M1_S1_G1",
        played_at: t0,
        phase_id: 13,
        result: MATCH_RESULT.WIN,
        my_mr_reported: 1608,
        opp_cfn_id: 2111111111,
        opp_name: "KenOppOld",
        opp_char_id: "ken",
      }),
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

    await mkdir(join(dir, "private"), { recursive: true });
    await Bun.write(
      notesPath,
      JSON.stringify({
        v: 1,
        players: {
          "2111111111": { is_rival: true, notes: "Always wakeup throws" },
        },
        sessions: {
          s_p13_1: { focus_goal: "Anti-air Dragonlash", notes: "Good patience" },
        },
        matches: {
          M9_P14_G1: { tags: ["sa3-cashout"], notes: "Phase 14 opener" },
        },
      }),
    );

    // Pre-seed a stale DB file to verify rebuild drops & recreates cleanly
    const staleDb = openDatabase({ path: dbPath });
    staleDb.run("INSERT INTO players (cfn_id, latest_name, first_seen_at, last_seen_at) VALUES (999, 'Stale', 1, 1)");
    staleDb.close();

    const result = await rebuildDatabase({ dbPath, archiveDir, notesPath });
    expect(result.phasesSeeded).toBe(15);
    expect(result.playersInserted).toBe(3);
    expect(result.sessionsInserted).toBe(3);
    expect(result.setsInserted).toBe(6);
    expect(result.matchesInserted).toBe(9);
    expect(result.notesApplied).toEqual({
      playersUpdated: 1,
      sessionsUpdated: 1,
      matchesUpdated: 1,
    });

    const db = openDatabase({ path: dbPath, applySchema: false });
    try {
      // Stale row removed
      expect(
        db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM players WHERE cfn_id = 999").get()?.c,
      ).toBe(0);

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
        my_mr_before: null,
        my_mr_after: 1560,
        mr_delta: null,
        tags: '["sa3-cashout"]',
        notes: "Phase 14 opener",
      });

      // Verify intra-phase delta on M2_S1_G2 (+8)
      const m2 = db
        .query<{ my_mr_before: number | null; my_mr_after: number | null; mr_delta: number | null; game_in_set: number }, []>(
          "SELECT my_mr_before, my_mr_after, mr_delta, game_in_set FROM matches WHERE replay_id = 'M2_S1_G2'",
        )
        .get();
      expect(m2).toEqual({
        my_mr_before: 1608,
        my_mr_after: 1616,
        mr_delta: 8,
        game_in_set: 2,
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
        .query<{ starting_mr: number | null; peak_mr: number | null; ending_mr: number | null }, []>(
          "SELECT starting_mr, peak_mr, ending_mr FROM phases WHERE phase_id = 13",
        )
        .get();
      expect(p13).toEqual({ starting_mr: 1608, peak_mr: 1690, ending_mr: 1690 });
    } finally {
      db.close();
    }

    // Archive file must stay byte-for-byte identical
    expect(await Bun.file(getPhaseArchivePath(13, archiveDir)).text()).toBe(phase13Before);
  });

  test("rebuilds cleanly when archive directory and private notes are absent", async () => {
    const dir = await makeTempDir();
    const result = await rebuildDatabase({
      dbPath: join(dir, "empty.db"),
      archiveDir: join(dir, "missing-archive"),
      notesPath: join(dir, "missing-notes.json"),
    });

    expect(result.phasesSeeded).toBe(15);
    expect(result.matchesInserted).toBe(0);
    expect(result.playersInserted).toBe(0);
    expect(result.sessionsInserted).toBe(0);
    expect(result.setsInserted).toBe(0);
    expect(result.dbBytes).toBeGreaterThan(0);
  });
});

describe("PR #4 synthetic generator, benchmark & CLI integration", () => {
  test("generateSyntheticMatches is deterministic and schema-valid", () => {
    const first = generateSyntheticMatches(120, 42);
    const second = generateSyntheticMatches(120, 42);

    expect(first).toHaveLength(120);
    expect(first).toEqual(second);

    const phaseSet = new Set(first.map((m) => m.phase_id));
    expect(phaseSet.size).toBe(10);

    for (const match of first.slice(0, 20)) {
      expect(() => ArchiveMatchSchema.parse(match)).not.toThrow();
    }

    expect(generateSyntheticMatches(0)).toEqual([]);
    expect(() => generateSyntheticMatches(-5)).toThrow(RangeError);
  });

  test("runBenchmark validates index plans, query latency, and failure thresholds", async () => {
    const okReport = await runBenchmark({ matchCount: 2500, seed: 1234 });
    expect(okReport.passed).toBe(true);
    expect(okReport.failures).toEqual([]);
    expect(okReport.rebuild.matchesInserted).toBe(2500);
    expect(okReport.queries).toHaveLength(7);

    for (const q of okReport.queries) {
      expect(q.usesIndex).toBe(true);
      expect(q.hasFullTableScan).toBe(false);
      expect(q.durationMs).toBeLessThan(10);
    }

    const failedReport = await runBenchmark({
      matchCount: 500,
      seed: 1234,
      maxDbBytes: 1,
      maxRebuildMs: 0.001,
      maxQueryMs: 0.0001,
    });
    expect(failedReport.passed).toBe(false);
    expect(failedReport.failures.length).toBeGreaterThanOrEqual(3);
  });

  test("sf6 CLI supports rebuild and bench:100k subcommands and rejects invalid flags", async () => {
    const dir = await makeTempDir();
    const archiveDir = join(dir, "archive");
    const dbPath = join(dir, "cli_rebuilt.db");
    const notesPath = join(dir, "notes.json");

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

    const badRebuildRes = await runCliProcess(["rebuild", "--bogus"]);
    expect(badRebuildRes.exitCode).toBe(1);
    expect(badRebuildRes.stderr).toContain("Unknown flag");

    const benchRes = await runCliProcess(["bench:100k", "--count", "1000", "--seed", "77"]);
    expect(benchRes.exitCode).toBe(0);
    expect(benchRes.stdout).toContain("Benchmark verdict: PASS");
    expect(benchRes.stdout).toContain("Matches: 1000");

    const badBenchRes = await runCliProcess(["bench:100k", "--count", "-1"]);
    expect(badBenchRes.exitCode).toBe(1);
    expect(badBenchRes.stderr).toContain("Invalid --count");
  });
});
