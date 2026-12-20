import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MATCH_RESULT, RANK_CODE, type ArchiveMatch, type PrivateNotes } from "@sf6-stats/shared";
import { parquetMetadata, parquetReadObjects } from "hyparquet";
import { generateSyntheticMatches, writeSyntheticArchive } from "../src/bench/seed100k";
import {
  EXPORT_PARQUET_COLUMNS,
  RECENT_MATCHES_LIMIT,
  exportDatabase,
  runExportCommand,
  type ExportCompressionCodec,
  type ExportSummary,
} from "../src/commands/export";
import { computeSessionId, rebuildDatabase } from "../src/commands/rebuild";
import { appendMatchesToArchive, appendRatingSnapshots, openDatabase } from "../src/db";
import { runCli } from "../src/index";

function makeArchiveMatch(overrides: Partial<ArchiveMatch> & { replay_id: string }): ArchiveMatch {
  return {
    v: 1,
    played_at: 1_795_730_400,
    phase_id: 14,
    my_cfn_id: 1_155_748_759,
    my_char_id: "ryu",
    my_control_type: "classic",
    my_side: 1,
    result: MATCH_RESULT.WIN,
    rounds_won: 2,
    rounds_lost: 1,
    round_finishes: ["W:KO", "L:OD", "W:SA3"],
    rating_type: "MR",
    my_mr_reported: 1600,
    my_lp_reported: null,
    my_rank_code: RANK_CODE.HIGH_MASTER,
    opp_cfn_id: 2_948_103_741,
    opp_name: "KenMainJP",
    opp_char_id: "ken",
    opp_control_type: "classic",
    opp_mr: 1620,
    opp_lp: null,
    opp_rank_code: RANK_CODE.HIGH_MASTER,
    raw_source: "buckler-ext",
    ingested_at: 1_795_731_200,
    ...overrides,
  };
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "sf6-export-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function readParquetFile(
  parquetPath: string,
  codec: ExportCompressionCodec = "SNAPPY",
): Promise<{
  metadata: ReturnType<typeof parquetMetadata>;
  rows: Array<Record<string, unknown>>;
}> {
  const bytes = await Bun.file(parquetPath).arrayBuffer();
  const metadata = parquetMetadata(bytes);
  const compressors =
    codec === "ZSTD"
      ? { ZSTD: (input: Uint8Array) => new Uint8Array(Bun.zstdDecompressSync(input)) }
      : undefined;
  const rows = await parquetReadObjects({ file: bytes, compressors });
  return { metadata, rows };
}

describe("sf6 export — Parquet & summary.json exporter", () => {
  test("exports full multi-phase LP/MR dataset with exact 36-column Parquet schema and summary metrics", async () => {
    await withTempDir(async (dir) => {
      const archiveDir = join(dir, "archive");
      const dbPath = join(dir, "sf6_stats.db");
      const outDir = join(dir, "export");

      const p13Base = 1_785_600_000;
      const p14Base = 1_795_730_000;
      const matches: ArchiveMatch[] = [
        // Phase 13 (LP): 1-and-done win with secondary Ken
        makeArchiveMatch({
          replay_id: "EXP_P13_LP_1",
          played_at: p13Base,
          phase_id: 13,
          my_char_id: "ken",
          my_side: 2,
          result: MATCH_RESULT.WIN,
          rounds_won: 2,
          rounds_lost: 0,
          round_finishes: ["W:KO", "W:CA"],
          rating_type: "LP",
          my_mr_reported: null,
          my_lp_reported: 24500,
          my_rank_code: RANK_CODE.DIAMOND_5,
          opp_cfn_id: 3_111_222_333,
          opp_name: "OldNameOne",
          opp_char_id: "luke",
          opp_control_type: "modern",
          opp_mr: null,
          opp_lp: 24400,
          opp_rank_code: RANK_CODE.DIAMOND_5,
        }),
        // Phase 14 (MR): Set 1 vs KenMainJP (2-1 WIN -> G1 W, G2 L, G3 W)
        makeArchiveMatch({
          replay_id: "EXP_P14_S1_G1",
          played_at: p14Base,
          phase_id: 14,
          my_side: 1,
          result: MATCH_RESULT.WIN,
          rounds_won: 2,
          rounds_lost: 0,
          round_finishes: ["W:KO", "W:SA3"],
          my_mr_reported: 1600,
          opp_cfn_id: 2_948_103_741,
          opp_name: "KenOldName",
          opp_char_id: "ken",
          opp_mr: 1600,
        }),
        makeArchiveMatch({
          replay_id: "EXP_P14_S1_G2",
          played_at: p14Base + 180,
          phase_id: 14,
          my_side: 2,
          result: MATCH_RESULT.LOSS,
          rounds_won: 1,
          rounds_lost: 2,
          round_finishes: ["W:KO", "L:OD", "L:SA3"],
          my_mr_reported: 1608,
          opp_cfn_id: 2_948_103_741,
          opp_name: "KenOldName",
          opp_char_id: "ken",
          opp_mr: 1600,
        }),
        makeArchiveMatch({
          replay_id: "EXP_P14_S1_G3",
          played_at: p14Base + 360,
          phase_id: 14,
          my_side: 1,
          result: MATCH_RESULT.WIN,
          rounds_won: 2,
          rounds_lost: 1,
          round_finishes: ["L:KO", "W:KO", "W:CA"],
          my_mr_reported: 1600,
          opp_cfn_id: 2_948_103_741,
          opp_name: "KenLatestName",
          opp_char_id: "ken",
          opp_mr: 1600,
        }),
        // Phase 14 (MR): Set 2 vs GuileModern (0-2 LOSS -> G1 L, G2 L)
        makeArchiveMatch({
          replay_id: "EXP_P14_S2_G1",
          played_at: p14Base + 600,
          phase_id: 14,
          my_side: 2,
          result: MATCH_RESULT.LOSS,
          rounds_won: 0,
          rounds_lost: 2,
          round_finishes: ["L:KO", "L:TO"],
          my_mr_reported: 1608,
          opp_cfn_id: 3_500_000_001,
          opp_name: "GuileModern",
          opp_char_id: "guile",
          opp_control_type: "modern",
          opp_mr: 1640,
        }),
        makeArchiveMatch({
          replay_id: "EXP_P14_S2_G2",
          played_at: p14Base + 780,
          phase_id: 14,
          my_side: 2,
          result: MATCH_RESULT.LOSS,
          rounds_won: 0,
          rounds_lost: 2,
          round_finishes: ["L:KO", "L:KO"],
          my_mr_reported: 1601,
          opp_cfn_id: 3_500_000_001,
          opp_name: "GuileModern",
          opp_char_id: "guile",
          opp_control_type: "modern",
          opp_mr: 1640,
        }),
        // Phase 14 (MR): Set 3 ONE_AND_DONE_LOSS
        makeArchiveMatch({
          replay_id: "EXP_P14_S3_G1",
          played_at: p14Base + 1000,
          phase_id: 14,
          my_side: 1,
          result: MATCH_RESULT.LOSS,
          rounds_won: 1,
          rounds_lost: 2,
          round_finishes: ["W:KO", "L:OD", "L:KO"],
          my_mr_reported: 1594,
          opp_cfn_id: 3_600_000_002,
          opp_name: "CammyOneDone",
          opp_char_id: "cammy",
          opp_control_type: "classic",
          opp_mr: 1590,
        }),
        // Phase 14 (MR): Set 4 DRAW
        makeArchiveMatch({
          replay_id: "EXP_P14_S4_G1",
          played_at: p14Base + 1300,
          phase_id: 14,
          my_side: null,
          result: MATCH_RESULT.DRAW,
          rounds_won: 1,
          rounds_lost: 1,
          round_finishes: ["W:KO", "L:KO", "D:DRAW"],
          my_mr_reported: 1586,
          opp_cfn_id: 3_700_000_003,
          opp_name: "AkumaDraw",
          opp_char_id: "akuma",
          opp_control_type: "classic",
          opp_mr: 1586,
        }),
      ];

      await appendMatchesToArchive(matches, { archiveDir });
      await rebuildDatabase({ dbPath, archiveDir });

      const db = openDatabase({ path: dbPath, applySchema: false });
      let result;
      try {
        result = await exportDatabase(db, {
          outDir,
          generatedAt: "2026-12-03T06:00:00.000Z",
        });
      } finally {
        db.close();
      }

      expect(result.matchCount).toBe(8);
      expect(result.phaseCount).toBe(2);
      expect(result.sessionCount).toBe(2);
      expect(result.setCount).toBe(5);

      const { metadata, rows } = await readParquetFile(result.parquetPath, result.codec);
      const schemaColumns = metadata.schema.slice(1).map((col) => col.name);
      expect(schemaColumns).toEqual(EXPORT_PARQUET_COLUMNS.map((c) => c.name));
      expect(schemaColumns.length).toBe(36);
      expect(Number(metadata.num_rows)).toBe(8);
      expect(rows.length).toBe(8);

      // Verify BigInt 64-bit integer fidelity for large CFN IDs (> 2^31 - 1) and timestamps
      expect(rows[0]!.replay_id).toBe("EXP_P13_LP_1");
      expect(rows[0]!.opp_cfn_id).toBe(3_111_222_333n);
      expect(rows[0]!.my_cfn_id).toBe(1_155_748_759n);
      expect(rows[0]!.played_at).toBe(BigInt(p13Base));
      expect(rows[0]!.rating_type).toBe("LP");
      expect(rows[0]!.my_lp_before).toBe(24500);
      expect(rows[0]!.my_mr_before).toBeNull();
      expect(rows[0]!.set_outcome).toBe("ONE_AND_DONE_WIN");
      expect(rows[0]!.patch_version).toBe("4.01");

      // Verify opp_latest_name reflects latest snapshot for CFN 2948103741
      expect(rows[1]!.replay_id).toBe("EXP_P14_S1_G1");
      expect(rows[1]!.opp_name_snapshot).toBe("KenOldName");
      expect(rows[1]!.opp_latest_name).toBe("KenLatestName");
      expect(rows[1]!.set_outcome).toBe("WIN");
      expect(rows[1]!.patch_version).toBe("4.02");

      // Verify summary.json structure & accuracy
      const summaryOnDisk = (await Bun.file(result.summaryPath).json()) as ExportSummary;
      expect(summaryOnDisk.v).toBe(1);
      expect(summaryOnDisk.generatedAt).toBe("2026-12-03T06:00:00.000Z");
      expect(summaryOnDisk.totals).toEqual({
        matches: 8,
        wins: 3,
        losses: 4,
        draws: 1,
        winRatePct: 37.5,
        sets: 5,
        sessions: 2,
        uniqueOpponents: 5,
        firstMatchAt: p13Base,
        lastMatchAt: p14Base + 1300,
      });
      expect(summaryOnDisk.activePhaseScope).toEqual({ charId: "ryu", phaseId: 14 });
      expect(summaryOnDisk.activePhase?.phaseId).toBe(14);
      expect(summaryOnDisk.activePhase?.startingMr).toBe(1600);
      expect(summaryOnDisk.activePhase?.peakMr).toBe(1608);
      expect(summaryOnDisk.activePhase?.lowMr).toBe(1586);
      expect(summaryOnDisk.characters.map((c) => c.charId)).toEqual(["ryu", "ken"]);
      expect(summaryOnDisk.ft2).toEqual({
        completedWins: 1,
        completedLosses: 1,
        oneAndDoneWins: 0,
        oneAndDoneLosses: 1,
        setDraws: 1,
        g1WinRatePct: 25,
        g2AfterWinPct: 0,
        g2AfterLossPct: 0,
        g3ClutchWinRatePct: 100,
      });
      expect(summaryOnDisk.sideAudit.unknownSideGames).toBe(1);
      expect(summaryOnDisk.sideAudit.side1.games).toBe(3);
      expect(summaryOnDisk.sideAudit.side1.sa3CaFinishes).toBe(2);
      expect(summaryOnDisk.topMatchups[0]?.oppCharId).toBe("ken");
      expect(summaryOnDisk.topMatchups[0]?.setWinRatePct).toBe(100);
      expect(summaryOnDisk.topMatchups[0]?.eloEdgePct).not.toBeNull();

      // Verify recentMatches (7 Phase 14 Ryu matches newest-first; Phase 13 Ken LP match excluded)
      expect(summaryOnDisk.recentMatches.length).toBe(7);
      expect(summaryOnDisk.recentMatches.map((m) => m.replayId)).toEqual([
        "EXP_P14_S4_G1",
        "EXP_P14_S3_G1",
        "EXP_P14_S2_G2",
        "EXP_P14_S2_G1",
        "EXP_P14_S1_G3",
        "EXP_P14_S1_G2",
        "EXP_P14_S1_G1",
      ]);

      const tailMatch = summaryOnDisk.recentMatches[0]!;
      expect(tailMatch.myMrBefore).toBe(1586);
      expect(tailMatch.myMrAfter).toBeNull();
      expect(tailMatch.mrDelta).toBeNull();
      expect(tailMatch.sessionGames).toBe(7);
      expect(tailMatch.sessionWins).toBe(2);
      expect(tailMatch.sessionLosses).toBe(4);
      expect(tailMatch.sessionDraws).toBe(1);

      const s1g1Recent = summaryOnDisk.recentMatches.find((m) => m.replayId === "EXP_P14_S1_G1")!;
      expect(s1g1Recent.oppNameSnapshot).toBe("KenOldName");
      expect(s1g1Recent.oppLatestName).toBe("KenLatestName");
      expect(s1g1Recent.oppAliasCount).toBe(2);
      expect(s1g1Recent.oppLifeGames).toBe(3);
      expect(s1g1Recent.oppLifeWins).toBe(2);
      expect(s1g1Recent.oppLifeLosses).toBe(1);
      expect(s1g1Recent.oppLifeDraws).toBe(0);
    });
  });

  test("strictly strips all 6 private notes/overlay fields from Parquet and summary.json", async () => {
    await withTempDir(async (dir) => {
      const archiveDir = join(dir, "archive");
      const notesPath = join(dir, "private", "notes.json");
      const dbPath = join(dir, "sf6_stats.db");
      const outDir = join(dir, "export");

      const playedAt = 1_795_730_400;
      const m = makeArchiveMatch({
        replay_id: "PRIV_CHECK_1",
        played_at: playedAt,
        opp_cfn_id: 2_948_103_741,
      });
      await appendMatchesToArchive([m], { archiveDir });

      const sessionId = computeSessionId(m);
      const privateNotes: PrivateNotes = {
        v: 1,
        players: {
          "2948103741": {
            is_rival: true,
            notes: "SENTINEL_PLAYER_PRIVATE_NOTE_DO_NOT_EXPORT",
          },
        },
        sessions: {
          [sessionId]: {
            focus_goal: "SENTINEL_SESSION_FOCUS_GOAL_DO_NOT_EXPORT",
            notes: "SENTINEL_SESSION_PRIVATE_NOTE_DO_NOT_EXPORT",
          },
        },
        matches: {
          PRIV_CHECK_1: {
            tags: ["SENTINEL_MATCH_TAG_DO_NOT_EXPORT"],
            notes: "SENTINEL_MATCH_PRIVATE_NOTE_DO_NOT_EXPORT",
          },
        },
      };
      await Bun.write(notesPath, JSON.stringify(privateNotes, null, 2));
      await rebuildDatabase({ dbPath, archiveDir, notesPath });

      const db = openDatabase({ path: dbPath, applySchema: false });
      try {
        // Confirm sentinels are present in local SQLite before export
        const sqlPlayer = db
          .query<{ is_rival: number; notes: string }, []>(
            "SELECT is_rival, notes FROM players WHERE cfn_id = 2948103741",
          )
          .get();
        expect(sqlPlayer?.is_rival).toBe(1);
        expect(sqlPlayer?.notes).toBe("SENTINEL_PLAYER_PRIVATE_NOTE_DO_NOT_EXPORT");

        const sqlSession = db
          .query<{ focus_goal: string; notes: string }, [string]>(
            "SELECT focus_goal, notes FROM sessions WHERE session_id = ?1",
          )
          .get(sessionId);
        expect(sqlSession?.focus_goal).toBe("SENTINEL_SESSION_FOCUS_GOAL_DO_NOT_EXPORT");
        expect(sqlSession?.notes).toBe("SENTINEL_SESSION_PRIVATE_NOTE_DO_NOT_EXPORT");

        const sqlMatch = db
          .query<{ tags: string; notes: string }, []>(
            "SELECT tags, notes FROM matches WHERE replay_id = 'PRIV_CHECK_1'",
          )
          .get();
        expect(sqlMatch?.tags).toContain("SENTINEL_MATCH_TAG_DO_NOT_EXPORT");
        expect(sqlMatch?.notes).toBe("SENTINEL_MATCH_PRIVATE_NOTE_DO_NOT_EXPORT");

        const result = await exportDatabase(db, { outDir });
        const { metadata, rows } = await readParquetFile(result.parquetPath, result.codec);
        const colNames = metadata.schema.slice(1).map((c) => c.name);

        for (const forbiddenCol of ["notes", "tags", "is_rival", "focus_goal"]) {
          expect(colNames).not.toContain(forbiddenCol);
        }

        const serializedRows = JSON.stringify(rows, (_k, v) =>
          typeof v === "bigint" ? v.toString() : (v as unknown),
        );
        const summaryText = await Bun.file(result.summaryPath).text();

        for (const sentinel of [
          "SENTINEL_PLAYER_PRIVATE_NOTE_DO_NOT_EXPORT",
          "SENTINEL_SESSION_FOCUS_GOAL_DO_NOT_EXPORT",
          "SENTINEL_SESSION_PRIVATE_NOTE_DO_NOT_EXPORT",
          "SENTINEL_MATCH_TAG_DO_NOT_EXPORT",
          "SENTINEL_MATCH_PRIVATE_NOTE_DO_NOT_EXPORT",
        ]) {
          expect(serializedRows).not.toContain(sentinel);
          expect(summaryText).not.toContain(sentinel);
        }

        expect(summaryText).not.toContain('"focusGoal"');
        expect(summaryText).not.toContain('"notes"');
        expect(summaryText).not.toContain('"isRival"');
        expect(summaryText).not.toContain('"tags"');

        expect(result.summary.recentMatches.length).toBe(1);
        const recentKeys = Object.keys(result.summary.recentMatches[0]!);
        for (const forbiddenKey of [
          "notes",
          "tags",
          "isRival",
          "is_rival",
          "focusGoal",
          "focus_goal",
        ]) {
          expect(recentKeys).not.toContain(forbiddenKey);
        }
      } finally {
        db.close();
      }
    });
  });

  test("handles empty database, all-MR (100% null LP), and all-LP (100% null MR) edge cases", async () => {
    await withTempDir(async (dir) => {
      // 1. Empty DB
      const emptyDb = openDatabase({ path: ":memory:", applySchema: true });
      try {
        const emptyOut = join(dir, "empty-out");
        const res = await exportDatabase(emptyDb, { outDir: emptyOut });
        expect(res.matchCount).toBe(0);
        expect(res.summary.activePhase).toBeNull();
        expect(res.summary.activePhaseScope).toBeNull();
        expect(res.summary.totals.matches).toBe(0);
        expect(res.summary.recentMatches).toEqual([]);

        const { metadata, rows } = await readParquetFile(res.parquetPath, res.codec);
        expect(Number(metadata.num_rows)).toBe(0);
        expect(metadata.schema.slice(1).map((c) => c.name)).toEqual(
          EXPORT_PARQUET_COLUMNS.map((c) => c.name),
        );
        expect(rows).toEqual([]);
      } finally {
        emptyDb.close();
      }

      // 2. All-MR DB (LP columns 100% null)
      const mrArchive = join(dir, "mr-archive");
      const mrDbPath = join(dir, "mr.db");
      await appendMatchesToArchive(
        [
          makeArchiveMatch({
            replay_id: "ONLY_MR_1",
            rating_type: "MR",
            my_lp_reported: null,
            opp_lp: null,
          }),
        ],
        { archiveDir: mrArchive },
      );
      await rebuildDatabase({ dbPath: mrDbPath, archiveDir: mrArchive });
      const mrDb = openDatabase({ path: mrDbPath, applySchema: false });
      try {
        const res = await exportDatabase(mrDb, { outDir: join(dir, "mr-out"), codec: "ZSTD" });
        const { rows } = await readParquetFile(res.parquetPath, "ZSTD");
        expect(rows.length).toBe(1);
        expect(rows[0]!.my_lp_before).toBeNull();
        expect(rows[0]!.opp_lp).toBeNull();
      } finally {
        mrDb.close();
      }

      // 3. All-LP DB (MR columns 100% null)
      const lpArchive = join(dir, "lp-archive");
      const lpDbPath = join(dir, "lp.db");
      await appendMatchesToArchive(
        [
          makeArchiveMatch({
            replay_id: "ONLY_LP_1",
            rating_type: "LP",
            my_mr_reported: null,
            my_lp_reported: 22100,
            my_rank_code: RANK_CODE.DIAMOND_3,
            opp_mr: null,
            opp_lp: 22050,
            opp_rank_code: RANK_CODE.DIAMOND_3,
          }),
        ],
        { archiveDir: lpArchive },
      );
      await rebuildDatabase({ dbPath: lpDbPath, archiveDir: lpArchive });
      const lpDb = openDatabase({ path: lpDbPath, applySchema: false });
      try {
        const res = await exportDatabase(lpDb, { outDir: join(dir, "lp-out") });
        const { rows } = await readParquetFile(res.parquetPath, res.codec);
        expect(rows.length).toBe(1);
        expect(rows[0]!.my_mr_before).toBeNull();
        expect(rows[0]!.opp_mr).toBeNull();
        expect(rows[0]!.my_lp_before).toBe(22100);
        expect(res.summary.recentMatches.length).toBe(1);
        const lpRecent = res.summary.recentMatches[0]!;
        expect(lpRecent.ratingType).toBe("LP");
        expect(lpRecent.myLpBefore).toBe(22100);
        expect(lpRecent.oppLp).toBe(22050);
        expect(lpRecent.myMrBefore).toBeNull();
        expect(lpRecent.myMrAfter).toBeNull();
        expect(lpRecent.mrDelta).toBeNull();
        expect(lpRecent.oppMr).toBeNull();
      } finally {
        lpDb.close();
      }
    });
  });

  test("CLI runExportCommand & runCli handle --help, invalid flags, missing DB, and --json", async () => {
    await withTempDir(async (dir) => {
      expect(await runExportCommand(["--help"])).toBe(0);
      expect(await runExportCommand(["--bogus"])).toBe(1);
      expect(await runExportCommand(["--codec", "invalid_codec"])).toBe(1);
      expect(await runExportCommand(["--db", join(dir, "missing.db"), "--out", dir])).toBe(1);

      const archiveDir = join(dir, "archive");
      const dbPath = join(dir, "cli.db");
      const outDir = join(dir, "cli-out");
      await appendMatchesToArchive([makeArchiveMatch({ replay_id: "CLI_EXP_1" })], { archiveDir });
      await rebuildDatabase({ dbPath, archiveDir });

      const originalLog = console.log;
      const captured: string[] = [];
      console.log = (...args: unknown[]) => {
        captured.push(args.map((a) => String(a)).join(" "));
      };
      let code: number;
      try {
        code = await runCli([
          "export",
          "--db",
          dbPath,
          "--out",
          outDir,
          "--codec",
          "zstd",
          "--json",
        ]);
      } finally {
        console.log = originalLog;
      }

      expect(code).toBe(0);
      const parsed = JSON.parse(captured.join("\n")) as {
        codec: string;
        matchCount: number;
        parquetPath: string;
        summaryPath: string;
      };
      expect(parsed.codec).toBe("ZSTD");
      expect(parsed.matchCount).toBe(1);
      expect(await Bun.file(parsed.parquetPath).exists()).toBe(true);
      expect(await Bun.file(parsed.summaryPath).exists()).toBe(true);
    });
  });

  test("exports 2,000 synthetic matches cleanly and reads back via hyparquet", async () => {
    await withTempDir(async (dir) => {
      const archiveDir = join(dir, "archive");
      const dbPath = join(dir, "scale.db");
      const outDir = join(dir, "scale-out");

      const synthetic = generateSyntheticMatches(2000, 20261203);
      await writeSyntheticArchive(archiveDir, synthetic);
      await rebuildDatabase({ dbPath, archiveDir });

      const db = openDatabase({ path: dbPath, applySchema: false });
      try {
        const res = await exportDatabase(db, { outDir, codec: "SNAPPY" });
        expect(res.matchCount).toBe(2000);
        expect(res.parquetBytes).toBeGreaterThan(0);
        expect(res.summary.recentMatches.length).toBe(RECENT_MATCHES_LIMIT);
        expect(res.summaryBytes).toBeLessThan(64 * 1024);

        const { metadata, rows } = await readParquetFile(res.parquetPath, "SNAPPY");
        expect(Number(metadata.num_rows)).toBe(2000);
        expect(rows.length).toBe(2000);
      } finally {
        db.close();
      }
    });
  });

  test("isolates phase MR watermarks to selected character and scopes fallback char to active phase", async () => {
    await withTempDir(async (dir) => {
      // 1. Mixed Ryu (1600 MR) + Ken (1850 MR) in Phase 14 -> activePhase MR stays Ryu-only
      const mixedArchive = join(dir, "mixed-archive");
      const mixedDbPath = join(dir, "mixed.db");
      await appendMatchesToArchive(
        [
          makeArchiveMatch({
            replay_id: "MIX_RYU_1",
            played_at: 1_795_730_400,
            my_char_id: "ryu",
            my_mr_reported: 1600,
          }),
          makeArchiveMatch({
            replay_id: "MIX_KEN_1",
            played_at: 1_795_731_000,
            my_char_id: "ken",
            my_mr_reported: 1850,
            opp_cfn_id: 3_111_222_334,
          }),
        ],
        { archiveDir: mixedArchive },
      );
      await rebuildDatabase({ dbPath: mixedDbPath, archiveDir: mixedArchive });

      const mixedDb = openDatabase({ path: mixedDbPath, applySchema: false });
      try {
        const res = await exportDatabase(mixedDb, {
          outDir: join(dir, "mixed-out"),
          mainChar: "ryu",
        });
        expect(res.summary.activePhase?.matchesPlayed).toBe(2);
        expect(res.summary.activePhase?.startingMr).toBe(1600);
        expect(res.summary.activePhase?.currentMr).toBe(1600);
        expect(res.summary.activePhase?.peakMr).toBe(1600);
      } finally {
        mixedDb.close();
      }

      // 2. Fallback when mainChar (ryu) has 0 matches: Ken has 2 in Phase 13, Luke has 1 in Phase 14
      const fbArchive = join(dir, "fb-archive");
      const fbDbPath = join(dir, "fb.db");
      await appendMatchesToArchive(
        [
          makeArchiveMatch({
            replay_id: "FB_P13_KEN_1",
            played_at: 1_785_600_000,
            phase_id: 13,
            my_char_id: "ken",
            my_mr_reported: 1550,
          }),
          makeArchiveMatch({
            replay_id: "FB_P13_KEN_2",
            played_at: 1_785_600_200,
            phase_id: 13,
            my_char_id: "ken",
            my_mr_reported: 1558,
          }),
          makeArchiveMatch({
            replay_id: "FB_P14_LUKE_1",
            played_at: 1_795_730_400,
            phase_id: 14,
            my_char_id: "luke",
            my_mr_reported: 1620,
          }),
        ],
        { archiveDir: fbArchive },
      );
      await rebuildDatabase({ dbPath: fbDbPath, archiveDir: fbArchive });

      const fbDb = openDatabase({ path: fbDbPath, applySchema: false });
      try {
        const res = await exportDatabase(fbDb, {
          outDir: join(dir, "fb-out"),
          mainChar: "ryu",
        });
        expect(res.summary.activePhaseScope).toEqual({ charId: "luke", phaseId: 14 });
        expect(res.summary.topMatchups.length).toBe(1);
        expect(res.summary.topMatchups[0]?.games).toBe(1);
      } finally {
        fbDb.close();
      }
    });
  });

  test("exports optional latestProfileMr with linkedToLatestMatch status without mutating activePhase", async () => {
    await withTempDir(async (dir) => {
      const archiveDir = join(dir, "archive");
      const dbPath = join(dir, "sf6_stats.db");
      const outDir = join(dir, "export");

      const baseAt = 1_795_730_400;
      await appendMatchesToArchive(
        [
          makeArchiveMatch({
            replay_id: "EXP_SNAP_1",
            played_at: baseAt,
            phase_id: 14,
            my_char_id: "ryu",
            result: MATCH_RESULT.WIN,
            my_mr_reported: 1244,
            opp_mr: 1302,
          }),
        ],
        { archiveDir },
      );

      // 1. Snapshot settles tail match -> linkedToLatestMatch = true
      await appendRatingSnapshots(
        [
          {
            v: 1,
            captured_at: baseAt + 120,
            phase_id: 14,
            my_cfn_id: 1_155_748_759,
            my_char_id: "ryu",
            master_rating: 1253,
            master_rating_ranking: 531524,
            league_point: 35172,
            league_rank: RANK_CODE.MASTER,
            raw_source: "buckler-play",
          },
        ],
        { archiveDir },
      );
      await rebuildDatabase({ dbPath, archiveDir });

      const db1 = openDatabase({ path: dbPath, applySchema: false });
      try {
        const res1 = await exportDatabase(db1, { outDir });
        expect(res1.summary.activePhase?.currentMr).toBe(1253);
        expect(res1.summary.latestProfileMr).toEqual({
          charId: "ryu",
          phaseId: 14,
          masterRating: 1253,
          masterRatingRanking: 531524,
          leaguePoint: 35172,
          leagueRank: RANK_CODE.MASTER,
          capturedAt: baseAt + 120,
          linkedToLatestMatch: true,
        });
      } finally {
        db1.close();
      }

      // 2. Newer ahead snapshot rejected by Elo gate -> linkedToLatestMatch = false, activePhase unchanged
      await appendRatingSnapshots(
        [
          {
            v: 1,
            captured_at: baseAt + 600,
            phase_id: 14,
            my_cfn_id: 1_155_748_759,
            my_char_id: "ryu",
            master_rating: 1310,
            master_rating_ranking: 490000,
            league_point: 35500,
            league_rank: RANK_CODE.MASTER,
            raw_source: "buckler-play",
          },
        ],
        { archiveDir },
      );
      await rebuildDatabase({ dbPath, archiveDir });

      const db2 = openDatabase({ path: dbPath, applySchema: false });
      try {
        const res2 = await exportDatabase(db2, { outDir });
        expect(res2.summary.activePhase?.currentMr).toBe(1244);
        expect(res2.summary.latestProfileMr).toEqual({
          charId: "ryu",
          phaseId: 14,
          masterRating: 1310,
          masterRatingRanking: 490000,
          leaguePoint: 35500,
          leagueRank: RANK_CODE.MASTER,
          capturedAt: baseAt + 600,
          linkedToLatestMatch: false,
        });
      } finally {
        db2.close();
      }
    });
  });

  test("exports recentMatches capped at 25 newest-first with cross-phase char-scoped H2H and full session rollups", async () => {
    await withTempDir(async (dir) => {
      const archiveDir = join(dir, "archive");
      const dbPath = join(dir, "sf6_stats.db");
      const outDir = join(dir, "export");

      const p13Base = 1_785_600_000;
      const p14Base = 1_795_730_000;
      const rivalCfnId = 4_111_222_333;
      const matches: ArchiveMatch[] = [
        // Phase 13 Ryu match vs rival (should count toward Ryu lifetime H2H and alias count)
        makeArchiveMatch({
          replay_id: "RIVAL_P13_RYU",
          played_at: p13Base,
          phase_id: 13,
          my_char_id: "ryu",
          result: MATCH_RESULT.WIN,
          my_mr_reported: 1500,
          opp_cfn_id: rivalCfnId,
          opp_name: "RivalOldAlias",
          opp_char_id: "luke",
          opp_mr: 1510,
        }),
        // Phase 14 Ken match vs same rival (should be excluded from Ryu H2H and Ryu alias count)
        makeArchiveMatch({
          replay_id: "RIVAL_P14_KEN",
          played_at: p14Base - 10_000,
          phase_id: 14,
          my_char_id: "ken",
          result: MATCH_RESULT.LOSS,
          rounds_won: 1,
          rounds_lost: 2,
          round_finishes: ["W:KO", "L:OD", "L:KO"],
          my_mr_reported: 1700,
          opp_cfn_id: rivalCfnId,
          opp_name: "RivalKenOnlyAlias",
          opp_char_id: "luke",
          opp_mr: 1700,
        }),
      ];

      // 30 Phase 14 Ryu matches in one session (gaps of 180s < 2700s)
      // Matches 29 and 30 share the same played_at to verify replay_id DESC tie-breaking.
      for (let i = 1; i <= 30; i += 1) {
        const isLastTwo = i >= 29;
        const playedAt = isLastTwo ? p14Base + 29 * 180 : p14Base + i * 180;
        const replayId =
          i === 29
            ? "P14_SESSION_TIE_A"
            : i === 30
              ? "P14_SESSION_TIE_B"
              : `P14_SESSION_${String(i).padStart(2, "0")}`;
        const result = i % 3 === 0 ? MATCH_RESULT.LOSS : MATCH_RESULT.WIN;
        const isRivalMatch = i === 30;
        matches.push(
          makeArchiveMatch({
            replay_id: replayId,
            played_at: playedAt,
            phase_id: 14,
            my_char_id: "ryu",
            result,
            rounds_won: result === MATCH_RESULT.WIN ? 2 : 1,
            rounds_lost: result === MATCH_RESULT.WIN ? 1 : 2,
            round_finishes:
              result === MATCH_RESULT.WIN ? ["W:KO", "L:OD", "W:SA3"] : ["W:KO", "L:OD", "L:KO"],
            my_mr_reported: 1600 + i * 2,
            opp_cfn_id: isRivalMatch ? rivalCfnId : 5_000_000_000 + i,
            opp_name: isRivalMatch ? "RivalNewAlias" : `Opp_${i}`,
            opp_char_id: isRivalMatch ? "luke" : "ken",
            opp_mr: 1600,
          }),
        );
      }

      await appendMatchesToArchive(matches, { archiveDir });
      await rebuildDatabase({ dbPath, archiveDir });

      const db = openDatabase({ path: dbPath, applySchema: false });
      try {
        const res = await exportDatabase(db, { outDir, mainChar: "ryu" });
        const recent = res.summary.recentMatches;

        expect(recent.length).toBe(RECENT_MATCHES_LIMIT);
        // Tie-breaker: P14_SESSION_TIE_B > P14_SESSION_TIE_A at identical played_at
        expect(recent[0]!.replayId).toBe("P14_SESSION_TIE_B");
        expect(recent[1]!.replayId).toBe("P14_SESSION_TIE_A");
        expect(recent[24]!.replayId).toBe("P14_SESSION_06");

        // Strictly ordered newest-first (playedAt DESC, replayId DESC)
        for (let i = 1; i < recent.length; i += 1) {
          const prev = recent[i - 1]!;
          const curr = recent[i]!;
          const ordered =
            prev.playedAt > curr.playedAt ||
            (prev.playedAt === curr.playedAt && prev.replayId > curr.replayId);
          expect(ordered).toBe(true);
        }

        // Full session rollup covers all 30 matches in the session, not just the 25-row slice
        const newest = recent[0]!;
        expect(newest.sessionGames).toBe(30);
        expect(newest.sessionWins).toBe(20);
        expect(newest.sessionLosses).toBe(10);
        expect(newest.sessionDraws).toBe(0);
        expect(newest.sessionStartedAt).toBe(p14Base + 180);
        expect(newest.sessionEndedAt).toBe(p14Base + 29 * 180);

        // Cross-phase Ryu-scoped H2H vs rivalCfnId: 1 WIN in Phase 13 + 1 LOSS (i=30) in Phase 14;
        // excludes the Phase 14 Ken match and its "RivalKenOnlyAlias" name.
        expect(newest.oppCfnId).toBe(rivalCfnId);
        expect(newest.oppNameSnapshot).toBe("RivalNewAlias");
        expect(newest.oppLatestName).toBe("RivalNewAlias");
        expect(newest.oppAliasCount).toBe(2);
        expect(newest.oppLifeGames).toBe(2);
        expect(newest.oppLifeWins).toBe(1);
        expect(newest.oppLifeLosses).toBe(1);
        expect(newest.oppLifeDraws).toBe(0);
      } finally {
        db.close();
      }
    });
  });
});
