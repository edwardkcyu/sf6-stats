import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CFN_ID,
  MATCH_RESULT,
  RANK_CODE,
  type PhaseDefinition,
} from "@sf6-stats/shared";
import { runCli } from "../src";
import { runLogCommand } from "../src/commands/log";
import {
  appendMatchesToArchive,
  loadPhaseDefinitions,
  openDatabase,
  readArchiveMatches,
} from "../src/db";
import {
  MAX_INGEST_BODY_BYTES,
  NormalizationError,
  decodeRoundResults,
  extractBucklerRawMatches,
  ingestBucklerPayload,
  ingestInbox,
  normalizeBucklerMatch,
  normalizeBucklerPayload,
  startIngestServer,
  watchInbox,
} from "../src/ingest";

const TEST_PHASES: PhaseDefinition[] = [
  {
    phaseId: 14,
    season: 4,
    name: "Phase 14",
    patchVersion: "4.02",
    startsAt: 1793491200,
    endsAt: null,
    startsAtIso: "2026-11-01T00:00:00Z",
    endsAtIso: null,
  },
];

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sf6-ingest-test-"));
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

function makeRawBucklerMatch(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    replay_id: "RPL_TEST_001",
    replay_battle_type: 1,
    uploaded_at: 1795730400,
    player1_info: {
      player: { short_id: DEFAULT_CFN_ID, fighter_id: "EdRyuMain" },
      character_id: 1,
      character_tool_name: "ryu",
      battle_input_type: 0,
      master_rating: 1684,
      master_rating_ranking: 0,
      league_point: 38210,
      league_rank: 37,
      round_results: [1, 0, 7],
    },
    player2_info: {
      player: { short_id: 2948103741, fighter_id: "KenMainJP" },
      character_id: 10,
      character_tool_name: "ken",
      battle_input_type: 0,
      master_rating: 1702,
      master_rating_ranking: 0,
      league_point: 41200,
      league_rank: 38,
      round_results: [0, 5, 0],
    },
    ...overrides,
  };
}

describe("Buckler normalizer", () => {
  test("assigns my_side=1 and my_side=2, resolves aliases, control types, MR/LP & Legend", () => {
    const phases = TEST_PHASES;

    const p1Match = normalizeBucklerMatch(makeRawBucklerMatch(), {
      phases,
      ingestedAt: 1795731000,
    });
    expect(p1Match.my_side).toBe(1);
    expect(p1Match.my_char_id).toBe("ryu");
    expect(p1Match.opp_char_id).toBe("ken");
    expect(p1Match.result).toBe(MATCH_RESULT.WIN);
    expect(p1Match.rounds_won).toBe(2);
    expect(p1Match.rounds_lost).toBe(1);
    expect(p1Match.round_finishes).toEqual(["W:KO", "L:OD", "W:CA"]);
    expect(p1Match.rating_type).toBe("MR");
    expect(p1Match.my_mr_reported).toBe(1684);
    expect(p1Match.my_rank_code).toBe(RANK_CODE.HIGH_MASTER);

    // Tracked player on P2 side, opponent using alias 'gouki' -> 'akuma', Modern control
    const p2Raw = makeRawBucklerMatch({
      replay_id: "RPL_TEST_002",
      player1_info: {
        player: { short_id: 333444555, fighter_id: "AkumaJP" },
        character_id: 22,
        character_tool_name: "gouki",
        battle_input_type: 1,
        master_rating: 1850,
        master_rating_ranking: 120,
        league_point: 55000,
        league_rank: null,
        round_results: [8, 6],
      },
      player2_info: {
        player: { short_id: DEFAULT_CFN_ID, fighter_id: "EdRyuMain" },
        character_id: 1,
        character_tool_name: "ryu",
        battle_input_type: 0,
        master_rating: 0,
        master_rating_ranking: 0,
        league_point: 24500,
        league_rank: RANK_CODE.DIAMOND_5,
        round_results: [0, 0],
      },
    });
    const p2Match = normalizeBucklerMatch(p2Raw, { phases, ingestedAt: 1795731000 });
    expect(p2Match.my_side).toBe(2);
    expect(p2Match.result).toBe(MATCH_RESULT.LOSS);
    expect(p2Match.round_finishes).toEqual(["L:P", "L:SA3"]);
    expect(p2Match.rating_type).toBe("LP");
    expect(p2Match.my_mr_reported).toBeNull();
    expect(p2Match.my_lp_reported).toBe(24500);
    expect(p2Match.my_rank_code).toBe(RANK_CODE.DIAMOND_5);
    expect(p2Match.opp_char_id).toBe("akuma");
    expect(p2Match.opp_control_type).toBe("modern");
    expect(p2Match.opp_rank_code).toBe(RANK_CODE.LEGEND);
  });

  test("decodeRoundResults handles draws, empty arrays, unknown finish codes, and errors", () => {
    expect(decodeRoundResults([], [])).toEqual({
      result: MATCH_RESULT.DRAW,
      roundsWon: 0,
      roundsLost: 0,
      roundFinishes: null,
    });

    expect(decodeRoundResults([4, 3, 2], [4, 0, 0])).toEqual({
      result: MATCH_RESULT.WIN,
      roundsWon: 2,
      roundsLost: 0,
      roundFinishes: ["D:DRAW", "W:TO", "W:CHIP"],
    });

    expect(decodeRoundResults([99, 0], [0, 88])).toEqual({
      result: MATCH_RESULT.DRAW,
      roundsWon: 1,
      roundsLost: 1,
      roundFinishes: ["W:KO", "L:KO"],
    });

    expect(() => decodeRoundResults([1], [1])).toThrow(NormalizationError);
  });

  test("rejects dynamic my_control_type and unknown phase, and skips non-ranked/other-player", () => {
    expect(() =>
      normalizeBucklerMatch(
        makeRawBucklerMatch({
          player1_info: {
            ...(makeRawBucklerMatch().player1_info as Record<string, unknown>),
            battle_input_type: 2,
          },
        }),
        { phases: TEST_PHASES },
      ),
    ).toThrow(NormalizationError);

    expect(() =>
      normalizeBucklerMatch(makeRawBucklerMatch({ uploaded_at: 1000 }), { phases: TEST_PHASES }),
    ).toThrow(NormalizationError);

    const payloadResult = normalizeBucklerPayload(
      [
        makeRawBucklerMatch({ replay_id: "RPL_OK" }),
        makeRawBucklerMatch({ replay_id: "RPL_CASUAL", replay_battle_type: 2 }),
        makeRawBucklerMatch({
          replay_id: "RPL_OTHER",
          player1_info: {
            ...(makeRawBucklerMatch().player1_info as Record<string, unknown>),
            player: { short_id: 999888777, fighter_id: "Other1" },
          },
        }),
      ],
      { phases: TEST_PHASES },
    );

    expect(payloadResult.receivedCount).toBe(3);
    expect(payloadResult.matches).toHaveLength(1);
    expect(payloadResult.skippedNonRanked).toBe(1);
    expect(payloadResult.skippedOtherPlayer).toBe(1);
    expect(payloadResult.errors).toHaveLength(0);
  });

  test("extractBucklerRawMatches supports all 4 capture shapes and rejects invalid payloads", () => {
    const m = makeRawBucklerMatch();
    expect(extractBucklerRawMatches([m])).toHaveLength(1);
    expect(extractBucklerRawMatches({ matches: [m] })).toHaveLength(1);
    expect(extractBucklerRawMatches({ pageProps: { replay_list: [m] } })).toHaveLength(1);
    expect(extractBucklerRawMatches({ props: { pageProps: { replay_list: [m] } } })).toHaveLength(
      1,
    );
    expect(() => extractBucklerRawMatches({ unexpected: true })).toThrow(NormalizationError);
  });
});

describe("Ingestion pipeline & inbox watcher", () => {
  test("ingests Buckler payload idempotently into SQLite + phase_XX.jsonl with reconstruction", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "sf6_stats.db");
    const archiveDir = join(dir, "archive");
    const notesPath = join(dir, "notes.json");

    const batch = {
      matches: [
        makeRawBucklerMatch({
          replay_id: "RPL_1",
          uploaded_at: 1795730400,
          player1_info: {
            ...(makeRawBucklerMatch().player1_info as Record<string, unknown>),
            master_rating: 1684,
            round_results: [1, 1],
          },
          player2_info: {
            ...(makeRawBucklerMatch().player2_info as Record<string, unknown>),
            round_results: [0, 0],
          },
        }),
        makeRawBucklerMatch({
          replay_id: "RPL_2",
          uploaded_at: 1795730580,
          player1_info: {
            ...(makeRawBucklerMatch().player1_info as Record<string, unknown>),
            master_rating: 1692,
            round_results: [1, 1],
          },
          player2_info: {
            ...(makeRawBucklerMatch().player2_info as Record<string, unknown>),
            round_results: [0, 0],
          },
        }),
        // Intra-batch duplicate
        makeRawBucklerMatch({ replay_id: "RPL_1", uploaded_at: 1795730400 }),
      ],
    };

    const first = await ingestBucklerPayload(batch, {
      dbPath,
      archiveDir,
      notesPath,
      phases: TEST_PHASES,
    });
    expect(first.insertedCount).toBe(2);
    expect(first.duplicateCount).toBe(1);
    expect(first.archivedCount).toBe(2);
    expect(first.sessionsCount).toBe(1);
    expect(first.setsCount).toBe(1);

    // Re-ingest overlapping batch
    const second = await ingestBucklerPayload(batch, {
      dbPath,
      archiveDir,
      notesPath,
      phases: TEST_PHASES,
    });
    expect(second.insertedCount).toBe(0);
    expect(second.duplicateCount).toBe(3);
    expect(second.archivedCount).toBe(0);

    const archived = await readArchiveMatches(archiveDir);
    expect(archived).toHaveLength(2);

    const db = openDatabase({ path: dbPath });
    try {
      const m1 = db
        .query<{ mr_delta: number | null }, [string]>(
          "SELECT mr_delta FROM matches WHERE replay_id = ?1",
        )
        .get("RPL_1");
      const m2 = db
        .query<{ mr_delta: number | null }, [string]>(
          "SELECT mr_delta FROM matches WHERE replay_id = ?1",
        )
        .get("RPL_2");
      expect(m1?.mr_delta).toBe(8);
      expect(m2?.mr_delta).toBeNull();
    } finally {
      db.close();
    }
  });

  test("hydrates cold DB from existing archive before inserting new matches", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "sf6_stats.db");
    const archiveDir = join(dir, "archive");
    const notesPath = join(dir, "notes.json");

    const seedMatch = normalizeBucklerMatch(
      makeRawBucklerMatch({ replay_id: "RPL_PRIOR", uploaded_at: 1795730000 }),
      { phases: TEST_PHASES },
    );
    await appendMatchesToArchive([seedMatch], { archiveDir });

    const res = await ingestBucklerPayload(
      [makeRawBucklerMatch({ replay_id: "RPL_NEW", uploaded_at: 1795730200 })],
      { dbPath, archiveDir, notesPath, phases: TEST_PHASES },
    );
    expect(res.insertedCount).toBe(1);
    expect(res.totalMatches).toBe(2);
  });

  test("ingestInbox processes multiple files, moves processed, and isolates malformed JSON", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "sf6_stats.db");
    const archiveDir = join(dir, "archive");
    const inboxDir = join(dir, "inbox");
    const notesPath = join(dir, "notes.json");

    await Bun.write(
      join(inboxDir, "01_batch.json"),
      JSON.stringify([makeRawBucklerMatch({ replay_id: "INBOX_1" })]),
    );
    await Bun.write(join(inboxDir, "02_bad.json"), "{not-valid-json");
    await Bun.write(join(inboxDir, "ignore.txt"), "ignored");
    await Bun.write(join(inboxDir, ".hidden.json"), "{}");

    const summary = await ingestInbox({
      inboxDir,
      dbPath,
      archiveDir,
      notesPath,
      phases: TEST_PHASES,
      moveProcessed: true,
    });

    expect(summary.filesFound).toBe(2);
    expect(summary.filesProcessed).toBe(1);
    expect(summary.filesFailed).toBe(1);
    expect(summary.insertedCount).toBe(1);

    const processedEntries = await readdir(join(inboxDir, "processed"));
    expect(processedEntries).toEqual(["01_batch.json"]);
    expect(await Bun.file(join(inboxDir, "02_bad.json")).exists()).toBe(true);
  });

  test("watchInbox automatically ingests newly dropped JSON files and closes cleanly", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "sf6_stats.db");
    const archiveDir = join(dir, "archive");
    const inboxDir = join(dir, "inbox");
    const notesPath = join(dir, "notes.json");

    let resolvedOutcome: ((value: boolean) => void) | null = null;
    const ingestedPromise = new Promise<boolean>((resolve) => {
      resolvedOutcome = resolve;
    });

    const handle = watchInbox({
      inboxDir,
      dbPath,
      archiveDir,
      notesPath,
      phases: TEST_PHASES,
      debounceMs: 30,
      onIngest: (outcome) => {
        if (outcome.ok && outcome.insertedCount > 0) {
          resolvedOutcome?.(true);
        }
      },
    });

    try {
      await handle.ready;
      await Bun.write(
        join(inboxDir, "live_drop.json"),
        JSON.stringify([makeRawBucklerMatch({ replay_id: "WATCH_1" })]),
      );

      const ok = await Promise.race([
        ingestedPromise,
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
      ]);
      expect(ok).toBe(true);
    } finally {
      handle.close();
    }
  });
});

describe("Bun.serve() ingest HTTP server", () => {
  test("serves /health, /known-replays, /ingest, CORS allowlist, error codes & concurrency", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "sf6_stats.db");
    const archiveDir = join(dir, "archive");
    const notesPath = join(dir, "notes.json");

    await expect(
      startIngestServer({ host: "0.0.0.0", port: 0, dbPath, archiveDir, notesPath }),
    ).rejects.toThrow();

    const server = await startIngestServer({
      host: "127.0.0.1",
      port: 0,
      dbPath,
      archiveDir,
      notesPath,
      phases: TEST_PHASES,
    });

    try {
      const healthRes = await fetch(`${server.url}/health`, {
        headers: { Origin: "https://www.streetfighter.com" },
      });
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get("access-control-allow-origin")).toBe(
        "https://www.streetfighter.com",
      );
      expect(healthRes.headers.get("access-control-allow-private-network")).toBe("true");
      const healthBody = (await healthRes.json()) as { status: string; cfnId: number };
      expect(healthBody.status).toBe("ok");
      expect(healthBody.cfnId).toBe(DEFAULT_CFN_ID);

      // Untrusted origin rejected
      const evilRes = await fetch(`${server.url}/health`, {
        headers: { Origin: "https://evil.example" },
      });
      expect(evilRes.status).toBe(403);

      // Valid chrome-extension origin preflight
      const extOrigin = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const optRes = await fetch(`${server.url}/ingest`, {
        method: "OPTIONS",
        headers: { Origin: extOrigin },
      });
      expect(optRes.status).toBe(204);
      expect(optRes.headers.get("access-control-allow-origin")).toBe(extOrigin);

      // Wrong Content-Type -> 415
      const wrongCt = await fetch(`${server.url}/ingest`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "{}",
      });
      expect(wrongCt.status).toBe(415);

      // Oversized body -> 413
      const hugeRes = await fetch(`${server.url}/ingest`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: "x".repeat(MAX_INGEST_BODY_BYTES + 1),
      });
      expect(hugeRes.status).toBe(413);

      // Wrong method / unknown path / bad query limit
      expect((await fetch(`${server.url}/ingest`, { method: "GET" })).status).toBe(405);
      expect((await fetch(`${server.url}/unknown`)).status).toBe(404);
      expect((await fetch(`${server.url}/known-replays?limit=0`)).status).toBe(400);

      // Concurrent POST /ingest requests serialize cleanly
      const [resA, resB] = await Promise.all([
        fetch(`${server.url}/ingest`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify([
            makeRawBucklerMatch({ replay_id: "HTTP_1", uploaded_at: 1795730400 }),
          ]),
        }),
        fetch(`${server.url}/ingest`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify([
            makeRawBucklerMatch({ replay_id: "HTTP_1", uploaded_at: 1795730400 }),
            makeRawBucklerMatch({ replay_id: "HTTP_2", uploaded_at: 1795730500 }),
          ]),
        }),
      ]);
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);

      const knownRes = await fetch(`${server.url}/known-replays?limit=1`);
      expect(knownRes.status).toBe(200);
      const knownBody = (await knownRes.json()) as { count: number; replayIds: string[] };
      expect(knownBody.count).toBe(2);
      expect(knownBody.replayIds).toEqual(["HTTP_2"]);
    } finally {
      await server.stop();
    }
  });
});

describe("Manual sf6 log & CLI dispatch", () => {
  test("logs MR and LP matches via flags and interactive promptFn, and rejects invalid inputs", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "sf6_stats.db");
    const archiveDir = join(dir, "archive");
    const notesPath = join(dir, "notes.json");
    const phasesPath = join(dir, "phases.json");
    const defaultPhases = await loadPhaseDefinitions();
    await Bun.write(phasesPath, JSON.stringify(defaultPhases));

    const mrExit = await runCli([
      "log",
      "--result",
      "win",
      "--opp-char",
      "ken",
      "--opp-cfn",
      "2948103741",
      "--opp-name",
      "KenMain",
      "--mr",
      "1684",
      "--opp-mr",
      "1700",
      "--rounds",
      "2-1",
      "--finishes",
      "W:KO,L:OD,W:SA3",
      "--played-at",
      "1795730400",
      "--replay-id",
      "MANUAL_MR_1",
      "--db",
      dbPath,
      "--archive",
      archiveDir,
      "--phases",
      phasesPath,
      "--notes",
      notesPath,
    ]);
    expect(mrExit).toBe(0);

    const lpExit = await runCli([
      "log",
      "--result",
      "loss",
      "--opp-char",
      "akuma",
      "--opp-cfn",
      "333444555",
      "--lp",
      "24500",
      "--rank",
      String(RANK_CODE.DIAMOND_5),
      "--played-at",
      "1795730600",
      "--replay-id",
      "MANUAL_LP_1",
      "--db",
      dbPath,
      "--archive",
      archiveDir,
      "--phases",
      phasesPath,
      "--notes",
      notesPath,
    ]);
    expect(lpExit).toBe(0);

    // Interactive prompt flow
    const answers = ["win", "guile", "777888999", "GuilePro", "classic", "1695", "1710", "2-0", "1"];
    let answerIdx = 0;
    const interactiveExit = await runLogCommand(
      [
        "--interactive",
        "--played-at",
        "1795730800",
        "--replay-id",
        "MANUAL_PROMPT_1",
        "--db",
        dbPath,
        "--archive",
        archiveDir,
        "--phases",
        phasesPath,
        "--notes",
        notesPath,
      ],
      {
        promptFn: async () => answers[answerIdx++] ?? "",
      },
    );
    expect(interactiveExit).toBe(0);

    const archived = await readArchiveMatches(archiveDir);
    expect(archived).toHaveLength(3);
    expect(archived.every((m) => m.raw_source === "manual-cli")).toBe(true);

    // Reject missing MR/LP and self-CFN opponent
    const badExit = await runCli([
      "log",
      "--result",
      "win",
      "--opp-char",
      "ken",
      "--opp-cfn",
      String(DEFAULT_CFN_ID),
      "--mr",
      "1684",
    ]);
    expect(badExit).toBe(1);

    // Reject conflicting --phase override for timestamp inside Phase 14
    const conflictPhaseExit = await runCli([
      "log",
      "--result",
      "win",
      "--opp-char",
      "ken",
      "--opp-cfn",
      "2948103741",
      "--mr",
      "1684",
      "--played-at",
      "1795730400",
      "--phase",
      "13",
      "--db",
      dbPath,
      "--archive",
      archiveDir,
      "--phases",
      phasesPath,
      "--notes",
      notesPath,
    ]);
    expect(conflictPhaseExit).toBe(1);

    // Logging an alternate character keeps primary Ryu phase watermarks intact
    const altCharExit = await runCli([
      "log",
      "--char",
      "ken",
      "--result",
      "loss",
      "--opp-char",
      "luke",
      "--opp-cfn",
      "444555666",
      "--mr",
      "1520",
      "--played-at",
      "1795731000",
      "--replay-id",
      "MANUAL_ALT_KEN",
      "--db",
      dbPath,
      "--archive",
      archiveDir,
      "--phases",
      phasesPath,
      "--notes",
      notesPath,
    ]);
    expect(altCharExit).toBe(0);

    const db = openDatabase({ path: dbPath });
    try {
      const wm = db
        .query<{ starting_mr: number | null; ending_mr: number | null }, [number]>(
          "SELECT starting_mr, ending_mr FROM phases WHERE phase_id = ?1",
        )
        .get(14);
      expect(wm?.starting_mr).toBe(1684);
      expect(wm?.ending_mr).toBe(1695);
    } finally {
      db.close();
    }

    // Retry archive repair when SQLite already has a replay missing from phase_XX.jsonl
    const phase14Path = join(archiveDir, "phase_14.jsonl");
    const lines = (await Bun.file(phase14Path).text()).trim().split("\n");
    await Bun.write(phase14Path, `${lines.slice(0, -1).join("\n")}\n`);
    expect(await readArchiveMatches(archiveDir)).toHaveLength(3);

    const repairRes = await runCli([
      "log",
      "--char",
      "ken",
      "--result",
      "loss",
      "--opp-char",
      "luke",
      "--opp-cfn",
      "444555666",
      "--mr",
      "1520",
      "--played-at",
      "1795731000",
      "--replay-id",
      "MANUAL_ALT_KEN",
      "--db",
      dbPath,
      "--archive",
      archiveDir,
      "--phases",
      phasesPath,
      "--notes",
      notesPath,
    ]);
    expect(repairRes).toBe(0);
    expect(await readArchiveMatches(archiveDir)).toHaveLength(4);

    const helpExit = await runCli(["--help"]);
    expect(helpExit).toBe(0);
  });
});
