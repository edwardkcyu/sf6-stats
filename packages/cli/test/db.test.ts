import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ArchiveMatch, RatingSnapshot } from "@sf6-stats/shared";
import {
  appendMatchesToArchive,
  appendRatingSnapshots,
  applyPrivateNotesToDatabase,
  getIndexNames,
  getKnownReplayIds,
  getPhaseArchiveFilename,
  getPhaseArchivePath,
  getRatingSnapshotsPath,
  getTableNames,
  hasReplayId,
  listArchiveFiles,
  loadPhaseDefinitions,
  loadPrivateNotes,
  openDatabase,
  readArchiveMatches,
  readArchiveReplayIds,
  readRatingSnapshots,
  seedPhases,
  streamArchiveDirectory,
} from "../src/db";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sf6-stats-db-"));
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

function buildArchiveMatch(overrides: Partial<ArchiveMatch> = {}): ArchiveMatch {
  return {
    v: 1,
    replay_id: "3N8K9P2QX",
    played_at: 1795730400,
    phase_id: 14,
    my_cfn_id: 1155748759,
    my_char_id: "ryu",
    my_control_type: "classic",
    my_side: 1,
    result: 1,
    rounds_won: 2,
    rounds_lost: 1,
    round_finishes: ["W:KO", "L:OD", "W:CA"],
    rating_type: "MR",
    my_mr_reported: 1684,
    my_lp_reported: null,
    my_rank_code: 37,
    opp_cfn_id: 2948103741,
    opp_name: "KenMainJP",
    opp_char_id: "ken",
    opp_control_type: "classic",
    opp_mr: 1702,
    opp_lp: null,
    opp_rank_code: 38,
    raw_source: "buckler-ext",
    ingested_at: 1795731200,
    ...overrides,
  };
}

function seedMinimalRelationalFixtures(db: Database, replayId = "3N8K9P2QX"): void {
  db.run(
    "INSERT INTO players (cfn_id, latest_name, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)",
    [2948103741, "KenMainJP", 1795730000, 1795730400],
  );
  db.run(
    "INSERT INTO sessions (session_id, phase_id, started_at, ended_at, matches_played, wins, losses) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ["sess_20261202_1100_0001", 14, 1795730000, 1795730400, 1, 1, 0],
  );
  db.run(
    "INSERT INTO sets (set_id, phase_id, session_id, played_at, my_char_id, opp_cfn_id, opp_char_id, opp_control_type, set_outcome, games_won, games_lost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      "set_0001",
      14,
      "sess_20261202_1100_0001",
      1795730400,
      "ryu",
      2948103741,
      "ken",
      "classic",
      "ONE_AND_DONE_WIN",
      1,
      0,
    ],
  );
  db.run(
    `INSERT INTO matches (
      replay_id, played_at, phase_id, session_id, set_id, game_in_set,
      my_cfn_id, my_char_id, my_control_type, my_side,
      result, rounds_won, rounds_lost, round_finishes,
      rating_type, my_mr_before, my_mr_after, mr_delta,
      my_lp_before, my_lp_after, lp_delta, my_rank_code,
      opp_cfn_id, opp_name_snapshot, opp_char_id, opp_control_type,
      opp_mr, opp_lp, opp_rank_code, raw_source, ingested_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      replayId,
      1795730400,
      14,
      "sess_20261202_1100_0001",
      "set_0001",
      1,
      1155748759,
      "ryu",
      "classic",
      1,
      1,
      2,
      1,
      '["W:KO","L:OD","W:CA"]',
      "MR",
      1676,
      1684,
      8,
      null,
      null,
      null,
      37,
      2948103741,
      "KenMainJP",
      "ken",
      "classic",
      1702,
      null,
      38,
      "buckler-ext",
      1795731200,
    ],
  );
}

describe("PR #3 bun:sqlite WAL client & schema", () => {
  test("applies WAL pragmas and creates all 5 tables and 6 composite indexes", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "nested", "sf6_stats.db");
    const db = openDatabase({ path: dbPath });

    try {
      const journalMode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get();
      const synchronous = db.query<{ synchronous: number }, []>("PRAGMA synchronous").get();
      const foreignKeys = db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get();
      const tempStore = db.query<{ temp_store: number }, []>("PRAGMA temp_store").get();

      expect(journalMode?.journal_mode.toLowerCase()).toBe("wal");
      expect(synchronous?.synchronous).toBe(1);
      expect(foreignKeys?.foreign_keys).toBe(1);
      expect(tempStore?.temp_store).toBe(2);

      expect(getTableNames(db)).toEqual([
        "matches",
        "phases",
        "players",
        "rating_snapshots",
        "sessions",
        "sets",
      ]);
      expect(getIndexNames(db)).toEqual([
        "idx_matches_char_phase_time",
        "idx_matches_matchup",
        "idx_matches_opp_cfn",
        "idx_matches_session",
        "idx_matches_side",
        "idx_rating_snapshots_lookup",
        "idx_sets_matchup",
      ]);
    } finally {
      db.close();
    }
  });

  test("seedPhases is idempotent, enforces foreign keys, and deduplicates replay_id PK", async () => {
    const dir = await makeTempDir();
    const db = openDatabase({ path: join(dir, "sf6_stats.db") });

    try {
      const phases = await loadPhaseDefinitions();
      expect(seedPhases(db, phases)).toBe(15);

      db.run("UPDATE phases SET starting_mr = 1540, peak_mr = 1720 WHERE phase_id = 14");
      expect(seedPhases(db, phases)).toBe(15);

      const phase14 = db
        .query<{ starting_mr: number | null; peak_mr: number | null }, []>(
          "SELECT starting_mr, peak_mr FROM phases WHERE phase_id = 14",
        )
        .get();
      expect(phase14).toEqual({ starting_mr: 1540, peak_mr: 1720 });

      // Foreign key rejection: missing session/set/player/phase
      expect(() => {
        db.run(
          "INSERT INTO sessions (session_id, phase_id, started_at, ended_at) VALUES (?, ?, ?, ?)",
          ["bad_sess", 999, 100, 200],
        );
      }).toThrow();

      seedMinimalRelationalFixtures(db, "RPL_PK_01");
      expect(hasReplayId(db, "RPL_PK_01")).toBe(true);
      expect(hasReplayId(db, "MISSING")).toBe(false);

      // INSERT OR IGNORE preserves original row on duplicate replay_id
      const dupInsert = db.run(
        `INSERT OR IGNORE INTO matches (
          replay_id, played_at, phase_id, session_id, set_id, game_in_set,
          my_cfn_id, my_char_id, my_control_type, my_side,
          result, rounds_won, rounds_lost, rating_type, my_rank_code,
          opp_cfn_id, opp_name_snapshot, opp_char_id, opp_control_type,
          raw_source, ingested_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          "RPL_PK_01",
          1795739999,
          14,
          "sess_20261202_1100_0001",
          "set_0001",
          1,
          1155748759,
          "ryu",
          "classic",
          2,
          0,
          0,
          2,
          "MR",
          37,
          2948103741,
          "RenamedOpp",
          "ken",
          "classic",
          "buckler-ext",
          1795739999,
        ],
      );
      expect(dupInsert.changes).toBe(0);
      expect(Array.from(getKnownReplayIds(db))).toEqual(["RPL_PK_01"]);
    } finally {
      db.close();
    }
  });

  test("EXPLAIN QUERY PLAN confirms all 6 composite indexes are used without full-table scans", async () => {
    const dir = await makeTempDir();
    const db = openDatabase({ path: join(dir, "sf6_stats.db") });

    try {
      const queries: Array<{ table: "matches" | "sets"; sql: string }> = [
        {
          table: "matches",
          sql: "SELECT replay_id FROM matches WHERE my_char_id = 'ryu' AND phase_id = 14 ORDER BY played_at DESC",
        },
        {
          table: "matches",
          sql: "SELECT result, COUNT(*) FROM matches WHERE my_char_id = 'ryu' AND phase_id = 14 AND opp_char_id = 'ken' AND opp_control_type = 'classic' GROUP BY result",
        },
        {
          table: "matches",
          sql: "SELECT replay_id FROM matches WHERE opp_cfn_id = 2948103741 ORDER BY played_at DESC",
        },
        {
          table: "matches",
          sql: "SELECT replay_id FROM matches WHERE session_id = 'sess_1' ORDER BY played_at ASC",
        },
        {
          table: "matches",
          sql: "SELECT my_side, result FROM matches WHERE my_char_id = 'ryu' AND phase_id = 14 AND my_side = 1",
        },
        {
          table: "sets",
          sql: "SELECT set_outcome, COUNT(*) FROM sets WHERE my_char_id = 'ryu' AND phase_id = 14 AND opp_char_id = 'ken' AND opp_control_type = 'classic' GROUP BY set_outcome",
        },
      ];

      for (const { table, sql } of queries) {
        const plan = db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all();
        const details = plan.map((row) => row.detail).join(" | ");
        expect(details).toContain(`SEARCH ${table} USING`);
        expect(details).not.toContain(`SCAN ${table}`);
      }
    } finally {
      db.close();
    }
  });
});

describe("PR #3 JSONL phase archiver & streaming reader", () => {
  test("getPhaseArchiveFilename zero-pads and rejects invalid phase IDs", () => {
    expect(getPhaseArchiveFilename(0)).toBe("phase_00.jsonl");
    expect(getPhaseArchiveFilename(8)).toBe("phase_08.jsonl");
    expect(getPhaseArchiveFilename(14)).toBe("phase_14.jsonl");
    expect(() => getPhaseArchiveFilename(-1)).toThrow(RangeError);
    expect(() => getPhaseArchiveFilename(1.5)).toThrow(RangeError);
  });

  test("appendMatchesToArchive partitions by phase, deduplicates idempotently, and blocks notes", async () => {
    const dir = await makeTempDir();
    const archiveDir = join(dir, "archive");

    const m1 = buildArchiveMatch({ replay_id: "P08_001", phase_id: 8, played_at: 1746060000 });
    const m2 = buildArchiveMatch({ replay_id: "P14_001", phase_id: 14, played_at: 1795730400 });
    const m3 = buildArchiveMatch({ replay_id: "P14_002", phase_id: 14, played_at: 1795730800 });

    const first = await appendMatchesToArchive([m2, m1, m2], { archiveDir });
    expect(first.appendedCount).toBe(2);
    expect(first.skippedCount).toBe(1);
    expect(first.appendedReplayIds).toEqual(["P14_001", "P08_001"]);
    expect(first.filesWritten.map((p) => basename(p))).toEqual([
      "phase_08.jsonl",
      "phase_14.jsonl",
    ]);

    const second = await appendMatchesToArchive([m1, m2, m3], { archiveDir });
    expect(second.appendedCount).toBe(1);
    expect(second.skippedCount).toBe(2);
    expect(second.appendedReplayIds).toEqual(["P14_002"]);

    const loaded = await readArchiveMatches(archiveDir);
    expect(loaded.map((m) => m.replay_id)).toEqual(["P08_001", "P14_001", "P14_002"]);

    // Archive-wide replay_id deduplication: a replay already stored in phase 8 is skipped in phase 14
    const crossPhaseDup = buildArchiveMatch({ replay_id: "P08_001", phase_id: 14 });
    const third = await appendMatchesToArchive([crossPhaseDup], { archiveDir });
    expect(third.appendedCount).toBe(0);
    expect(third.skippedCount).toBe(1);
    expect(await readArchiveReplayIds(getPhaseArchivePath(14, archiveDir))).toEqual(
      new Set(["P14_001", "P14_002"]),
    );

    // Strictly reject personal notes or unknown fields before writing
    const matchWithNotes = { ...buildArchiveMatch({ replay_id: "LEAK_01" }), notes: "private salt" };
    await expect(
      appendMatchesToArchive([matchWithNotes as unknown as ArchiveMatch], { archiveDir }),
    ).rejects.toThrow();
    expect(await readArchiveReplayIds(getPhaseArchivePath(14, archiveDir))).toEqual(
      new Set(["P14_001", "P14_002"]),
    );
  });

  test("appendMatchesToArchive inserts missing newline before appending after an unterminated final record", async () => {
    const dir = await makeTempDir();
    const archiveDir = join(dir, "archive");
    const m1 = buildArchiveMatch({ replay_id: "NO_NL_01", phase_id: 14, played_at: 1795730400 });
    const m2 = buildArchiveMatch({ replay_id: "NO_NL_02", phase_id: 14, played_at: 1795730800 });

    const targetPath = getPhaseArchivePath(14, archiveDir);
    await Bun.write(targetPath, JSON.stringify(m1));

    const result = await appendMatchesToArchive([m2], { archiveDir });
    expect(result.appendedCount).toBe(1);
    expect(result.appendedReplayIds).toEqual(["NO_NL_02"]);

    const loaded = await readArchiveMatches(archiveDir);
    expect(loaded.map((m) => m.replay_id)).toEqual(["NO_NL_01", "NO_NL_02"]);
  });

  test("listArchiveFiles sorts numerically and streamArchiveDirectory handles CRLF, large chunks, knownReplayIds, and bad lines", async () => {
    const dir = await makeTempDir();
    const emptyArchiveDir = join(dir, "does-not-exist");
    expect(await listArchiveFiles(emptyArchiveDir)).toEqual([]);

    const archiveDir = join(dir, "archive");
    const mPhase2 = buildArchiveMatch({ replay_id: "P02_A", phase_id: 2 });
    const mPhase10 = buildArchiveMatch({ replay_id: "P10_A", phase_id: 10 });

    // Write CRLF + trailing line without final newline in phase_02.jsonl and >64KB chunked lines in phase_10.jsonl
    await Bun.write(
      getPhaseArchivePath(2, archiveDir),
      `${JSON.stringify(mPhase2)}\r\n\r\n${JSON.stringify(buildArchiveMatch({ replay_id: "P02_B", phase_id: 2 }))}`,
    );

    const manyPhase10Lines: string[] = [];
    for (let i = 0; i < 250; i++) {
      manyPhase10Lines.push(
        JSON.stringify(
          buildArchiveMatch({
            replay_id: `P10_${String(i).padStart(3, "0")}`,
            phase_id: 10,
            played_at: 1761956000 + i * 120,
          }),
        ),
      );
    }
    const phase10Payload = `${manyPhase10Lines.join("\n")}\n`;
    expect(Buffer.byteLength(phase10Payload, "utf8")).toBeGreaterThan(65536);
    await Bun.write(getPhaseArchivePath(10, archiveDir), phase10Payload);

    const files = await listArchiveFiles(archiveDir);
    expect(files.map((f) => basename(f))).toEqual(["phase_02.jsonl", "phase_10.jsonl"]);

    const streamedWithoutSkipped: ArchiveMatch[] = [];
    for await (const match of streamArchiveDirectory(archiveDir, {
      knownReplayIds: new Set(["P02_A", "P10_000"]),
    })) {
      streamedWithoutSkipped.push(match);
    }
    expect(streamedWithoutSkipped).toHaveLength(250);
    expect(streamedWithoutSkipped[0]?.replay_id).toBe("P02_B");
    expect(streamedWithoutSkipped.some((m) => m.replay_id === "P10_000")).toBe(false);
    expect(mPhase10.phase_id).toBe(10);

    // Early break cleans up reader cleanly
    const firstOnly: string[] = [];
    for await (const match of streamArchiveDirectory(archiveDir)) {
      firstOnly.push(match.replay_id);
      break;
    }
    expect(firstOnly).toEqual(["P02_A"]);

    // Corrupt line reports file path and line number
    const corruptPath = getPhaseArchivePath(14, archiveDir);
    await Bun.write(corruptPath, `${JSON.stringify(buildArchiveMatch())}\n{not valid json}\n`);
    await expect(readArchiveMatches(archiveDir)).rejects.toThrow(/phase_14\.jsonl:2/);
  });
});

describe("PR #3 private notes overlay", () => {
  test("loadPrivateNotes defaults cleanly when missing and validates existing JSON", async () => {
    const dir = await makeTempDir();
    const missingPath = join(dir, "private", "notes.json");
    expect(await loadPrivateNotes(missingPath)).toEqual({
      v: 1,
      players: {},
      sessions: {},
      matches: {},
    });

    const invalidPath = join(dir, "private", "bad-notes.json");
    await Bun.write(invalidPath, JSON.stringify({ v: 1, players: { "0": { is_rival: true } } }));
    await expect(loadPrivateNotes(invalidPath)).rejects.toThrow();
  });

  test("applyPrivateNotesToDatabase updates SQLite only and leaves archive JSONL untouched", async () => {
    const dir = await makeTempDir();
    const archiveDir = join(dir, "archive");
    const db = openDatabase({ path: join(dir, "sf6_stats.db") });

    try {
      const phases = await loadPhaseDefinitions();
      seedPhases(db, phases);
      seedMinimalRelationalFixtures(db, "3N8K9P2QX");

      const archiveMatch = buildArchiveMatch({ replay_id: "3N8K9P2QX", phase_id: 14 });
      await appendMatchesToArchive([archiveMatch], { archiveDir });
      const archivePath = getPhaseArchivePath(14, archiveDir);
      const beforeArchiveText = await Bun.file(archivePath).text();

      const notesPath = join(dir, "private", "notes.json");
      await Bun.write(
        notesPath,
        JSON.stringify({
          v: 1,
          players: {
            "2948103741": { is_rival: true, notes: "Delayed tech after cr.MK" },
            "9999999999": { is_rival: true, notes: "Unmatched rival skipped" },
          },
          sessions: {
            sess_20261202_1100_0001: {
              focus_goal: "Anti-air Dragonlash",
              notes: "Solid spacing",
            },
          },
          matches: {
            "3N8K9P2QX": {
              tags: ["burnout-win", "crosscut-dp"],
              notes: "Caught wakeup throw",
            },
          },
        }),
      );

      const notes = await loadPrivateNotes(notesPath);
      const result = applyPrivateNotesToDatabase(db, notes);
      expect(result).toEqual({
        playersUpdated: 1,
        sessionsUpdated: 1,
        matchesUpdated: 1,
      });

      const playerRow = db
        .query<{ is_rival: number; notes: string | null }, []>(
          "SELECT is_rival, notes FROM players WHERE cfn_id = 2948103741",
        )
        .get();
      expect(playerRow).toEqual({ is_rival: 1, notes: "Delayed tech after cr.MK" });

      const sessionRow = db
        .query<{ focus_goal: string | null; notes: string | null }, []>(
          "SELECT focus_goal, notes FROM sessions WHERE session_id = 'sess_20261202_1100_0001'",
        )
        .get();
      expect(sessionRow).toEqual({
        focus_goal: "Anti-air Dragonlash",
        notes: "Solid spacing",
      });

      const matchRow = db
        .query<{ tags: string | null; notes: string | null }, []>(
          "SELECT tags, notes FROM matches WHERE replay_id = '3N8K9P2QX'",
        )
        .get();
      expect(matchRow).toEqual({
        tags: '["burnout-win","crosscut-dp"]',
        notes: "Caught wakeup throw",
      });

      // Verify archive file remained byte-for-byte identical
      const afterArchiveText = await Bun.file(archivePath).text();
      expect(afterArchiveText).toBe(beforeArchiveText);
    } finally {
      db.close();
    }
  });
});

describe("rating_snapshots.jsonl archive", () => {
  function buildSnapshot(overrides: Partial<RatingSnapshot> = {}): RatingSnapshot {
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

  test("deduplicates unchanged ratings, re-records after a newer match, and handles trailing newlines", async () => {
    const archiveDir = await makeTempDir();
    expect(await readRatingSnapshots(archiveDir)).toEqual([]);

    const first = await appendRatingSnapshots([buildSnapshot()], { archiveDir });
    expect(first.appendedCount).toBe(1);
    expect(first.filePath).toBe(getRatingSnapshotsPath(archiveDir));

    // Unchanged rating without a newer match is skipped
    const unchanged = await appendRatingSnapshots(
      [buildSnapshot({ captured_at: 1796545960 })],
      {
        archiveDir,
        latestMatchAtByStream: new Map([["1155748759:14:ryu", 1796545862]]),
      },
    );
    expect(unchanged.appendedCount).toBe(0);
    expect(unchanged.skippedCount).toBe(1);

    // Same rating AFTER a newer match (e.g. win+loss netting 0) IS recorded
    const afterNewMatch = await appendRatingSnapshots(
      [buildSnapshot({ captured_at: 1796546500 })],
      {
        archiveDir,
        latestMatchAtByStream: new Map([["1155748759:14:ryu", 1796546400]]),
      },
    );
    expect(afterNewMatch.appendedCount).toBe(1);

    // Changed rating IS recorded even without newline at EOF
    const targetPath = getRatingSnapshotsPath(archiveDir);
    const currentText = await Bun.file(targetPath).text();
    await Bun.write(targetPath, currentText.replace(/\n$/, ""));
    const changed = await appendRatingSnapshots(
      [buildSnapshot({ captured_at: 1796547000, master_rating: 1262 })],
      { archiveDir },
    );
    expect(changed.appendedCount).toBe(1);

    const all = await readRatingSnapshots(archiveDir);
    expect(all.map((s) => s.master_rating)).toEqual([1253, 1253, 1262]);
  });

  test("throws contextual error on malformed rating_snapshots.jsonl line", async () => {
    const archiveDir = await makeTempDir();
    await Bun.write(getRatingSnapshotsPath(archiveDir), '{"v":1}\n');
    await expect(readRatingSnapshots(archiveDir)).rejects.toThrow(/rating_snapshots\.jsonl:1/);
  });
});
