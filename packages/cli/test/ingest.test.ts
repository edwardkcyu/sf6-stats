import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CFN_ID, MATCH_RESULT, RANK_CODE, type PhaseDefinition } from "@sf6-stats/shared";
import { runCli } from "../src";
import { runLogCommand } from "../src/commands/log";
import {
  appendMatchesToArchive,
  loadPhaseDefinitions,
  openDatabase,
  readArchiveMatches,
  readRatingSnapshots,
} from "../src/db";
import { rebuildDatabase } from "../src/commands/rebuild";
import {
  MAX_INGEST_BODY_BYTES,
  NormalizationError,
  createIngestHandler,
  decodeRoundResults,
  extractBucklerRawMatches,
  extractPlaySnapshotFromPayload,
  ingestBucklerPayload,
  ingestInbox,
  normalizeBucklerMatch,
  normalizeBucklerPayload,
  normalizePlaySnapshot,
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

    const handler = await createIngestHandler({
      host: "127.0.0.1",
      port: 47654,
      dbPath,
      archiveDir,
      notesPath,
      phases: TEST_PHASES,
    });

    try {
      const healthRes = await handler.fetch(
        new Request(`${handler.url}/health`, {
          headers: { Origin: "https://www.streetfighter.com" },
        }),
      );
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get("access-control-allow-origin")).toBe(
        "https://www.streetfighter.com",
      );
      expect(healthRes.headers.get("access-control-allow-private-network")).toBe("true");
      const healthBody = (await healthRes.json()) as { status: string; cfnId: number };
      expect(healthBody.status).toBe("ok");
      expect(healthBody.cfnId).toBe(DEFAULT_CFN_ID);

      // Untrusted origin rejected
      const evilRes = await handler.fetch(
        new Request(`${handler.url}/health`, {
          headers: { Origin: "https://evil.example" },
        }),
      );
      expect(evilRes.status).toBe(403);

      // Valid chrome-extension origin preflight
      const extOrigin = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const optRes = await handler.fetch(
        new Request(`${handler.url}/ingest`, {
          method: "OPTIONS",
          headers: { Origin: extOrigin },
        }),
      );
      expect(optRes.status).toBe(204);
      expect(optRes.headers.get("access-control-allow-origin")).toBe(extOrigin);

      // Wrong Content-Type -> 415
      const wrongCt = await handler.fetch(
        new Request(`${handler.url}/ingest`, {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: "{}",
        }),
      );
      expect(wrongCt.status).toBe(415);

      // Oversized body -> 413
      const hugeRes = await handler.fetch(
        new Request(`${handler.url}/ingest`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: "x".repeat(MAX_INGEST_BODY_BYTES + 1),
        }),
      );
      expect(hugeRes.status).toBe(413);

      // Wrong method / unknown path / bad query limit
      expect(
        (await handler.fetch(new Request(`${handler.url}/ingest`, { method: "GET" }))).status,
      ).toBe(405);
      expect((await handler.fetch(new Request(`${handler.url}/unknown`))).status).toBe(404);
      expect(
        (await handler.fetch(new Request(`${handler.url}/known-replays?limit=0`))).status,
      ).toBe(400);

      // Concurrent POST /ingest requests serialize cleanly
      const [resA, resB] = await Promise.all([
        handler.fetch(
          new Request(`${handler.url}/ingest`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify([
              makeRawBucklerMatch({ replay_id: "HTTP_1", uploaded_at: 1795730400 }),
            ]),
          }),
        ),
        handler.fetch(
          new Request(`${handler.url}/ingest`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify([
              makeRawBucklerMatch({ replay_id: "HTTP_1", uploaded_at: 1795730400 }),
              makeRawBucklerMatch({ replay_id: "HTTP_2", uploaded_at: 1795730500 }),
            ]),
          }),
        ),
      ]);
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);

      const knownRes = await handler.fetch(new Request(`${handler.url}/known-replays?limit=1`));
      expect(knownRes.status).toBe(200);
      const knownBody = (await knownRes.json()) as { count: number; replayIds: string[] };
      expect(knownBody.count).toBe(2);
      expect(knownBody.replayIds).toEqual(["HTTP_2"]);
    } finally {
      await handler.close();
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
    const answers = [
      "win",
      "guile",
      "777888999",
      "GuilePro",
      "classic",
      "1695",
      "1710",
      "2-0",
      "1",
    ];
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

describe("Buckler /play snapshot normalization, ingest, and rebuild", () => {
  test("normalizes live /play.json quirks (sentinels, Random 254, aliases, Legend <= 500)", () => {
    const rawPlayJson = {
      capturedAt: 1796545900,
      pageProps: {
        sid: "1155748759",
        play: {
          current_season_id: 4,
          character_league_infos: [
            {
              character_id: 1,
              character_tool_name: "ryu",
              is_played: true,
              league_info: {
                league_point: 35172,
                league_rank: 36,
                master_league: 36,
                master_rating: 1253,
                master_rating_ranking: 531524,
              },
            },
            {
              character_id: 22,
              character_tool_name: "gouki",
              is_played: true,
              league_info: {
                league_point: -1,
                league_rank: 39,
                master_league: 0,
                master_rating: 0,
                master_rating_ranking: 0,
              },
            },
            {
              character_id: 26,
              character_tool_name: "vega",
              is_played: true,
              league_info: {
                league_point: 41000,
                league_rank: 39,
                master_league: 40,
                master_rating: 2150,
                master_rating_ranking: 120,
              },
            },
            {
              character_id: 254,
              character_tool_name: "random",
              is_played: false,
              league_info: {
                league_point: -1,
                league_rank: 39,
                master_league: 0,
                master_rating: 0,
                master_rating_ranking: 0,
              },
            },
          ],
        },
      },
    };

    const extracted = extractPlaySnapshotFromPayload(rawPlayJson);
    expect(extracted).not.toBeNull();
    const res = normalizePlaySnapshot(extracted, { phases: TEST_PHASES });
    expect(res.skippedSynthetic).toBe(1);
    expect(res.skippedUnranked).toBe(1);
    expect(res.snapshots).toHaveLength(2);

    const ryu = res.snapshots.find((s) => s.my_char_id === "ryu")!;
    expect(ryu.master_rating).toBe(1253);
    expect(ryu.master_rating_ranking).toBe(531524);
    expect(ryu.league_rank).toBe(RANK_CODE.MASTER); // NOT Legend despite ranking > 0

    const bison = res.snapshots.find((s) => s.my_char_id === "bison")!;
    expect(bison.league_rank).toBe(RANK_CODE.LEGEND); // ranking 120 <= 500
    expect(bison.season_id).toBe(4);
  });

  test("ingests { matches: [], playSnapshot } via POST /ingest and preserves settlement across sf6 rebuild", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "sf6_stats.db");
    const archiveDir = join(dir, "archive");
    const phasesPath = join(dir, "phases.json");
    const notesPath = join(dir, "notes.json");
    await Bun.write(phasesPath, JSON.stringify(TEST_PHASES));

    const handler = await createIngestHandler({
      port: 47654,
      dbPath,
      archiveDir,
      phasesConfigPath: phasesPath,
      notesPath,
    });

    try {
      // 1. Ingest a pre-match win (1244 vs 1302 Jamie -> expected +9)
      const matchRes = await handler.fetch(
        new Request(`${handler.url}/ingest`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            matches: [
              {
                replay_id: "SJSCX8Y6B",
                replay_battle_type: 1,
                uploaded_at: 1796545862,
                player1_info: {
                  player: { short_id: DEFAULT_CFN_ID, fighter_id: "EdRyu" },
                  character_id: 1,
                  character_tool_name: "ryu",
                  battle_input_type: 0,
                  master_rating: 1244,
                  master_rating_ranking: 0,
                  league_point: 34500,
                  league_rank: 36,
                  round_results: [1, 1],
                },
                player2_info: {
                  player: { short_id: 2147146972, fighter_id: "JamieOpp" },
                  character_id: 21,
                  character_tool_name: "jamie",
                  battle_input_type: 0,
                  master_rating: 1302,
                  master_rating_ranking: 0,
                  league_point: 59000,
                  league_rank: 36,
                  round_results: [0, 0],
                },
              },
            ],
          }),
        }),
      );
      expect(matchRes.status).toBe(200);

      // 2. Follow up with a playSnapshot-only POST (matches: [])
      const snapRes = await handler.fetch(
        new Request(`${handler.url}/ingest`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            matches: [],
            playSnapshot: {
              capturedAt: 1796545900,
              cfnId: DEFAULT_CFN_ID,
              seasonId: 4,
              characters: [
                {
                  character_id: 1,
                  character_tool_name: "ryu",
                  league_info: {
                    league_point: 35172,
                    league_rank: 36,
                    master_league: 36,
                    master_rating: 1253,
                    master_rating_ranking: 531524,
                  },
                },
              ],
            },
          }),
        }),
      );
      expect(snapRes.status).toBe(200);
      const snapBody = (await snapRes.json()) as {
        snapshotsArchived: number;
        tailSettlements: Array<{ status: string; delta?: number }>;
      };
      expect(snapBody.snapshotsArchived).toBe(1);
      expect(snapBody.tailSettlements[0]?.status).toBe("settled");
      expect(snapBody.tailSettlements[0]?.delta).toBe(9);
      expect(await readRatingSnapshots(archiveDir)).toHaveLength(1);
    } finally {
      await handler.close();
    }

    // 3. Rebuild from scratch and verify settled MR survives deterministically
    const rebuiltDbPath = join(dir, "rebuilt.db");
    const rebuildRes = await rebuildDatabase({
      dbPath: rebuiltDbPath,
      archiveDir,
      phasesConfigPath: phasesPath,
      notesPath,
    });
    expect(rebuildRes.snapshotsInserted).toBe(1);

    const rebuiltDb = openDatabase({ path: rebuiltDbPath, applySchema: false });
    try {
      const row = rebuiltDb
        .query<{ my_mr_before: number; my_mr_after: number; mr_delta: number }, []>(
          "SELECT my_mr_before, my_mr_after, mr_delta FROM matches WHERE replay_id = 'SJSCX8Y6B'",
        )
        .get();
      expect(row).toEqual({ my_mr_before: 1244, my_mr_after: 1253, mr_delta: 9 });
    } finally {
      rebuiltDb.close();
    }
  });

  test("rejects raw /play.json without capturedAt, preserves live-vs-rebuild parity, and hydrates snapshot-only archives", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "sf6_stats.db");
    const archiveDir = join(dir, "archive");
    const phasesPath = join(dir, "phases.json");
    const notesPath = join(dir, "notes.json");
    await Bun.write(phasesPath, JSON.stringify(TEST_PHASES));

    // 1. Raw /play.json without capturedAt must be rejected (no import-time fallback)
    await expect(
      ingestBucklerPayload(
        {
          pageProps: {
            sid: "1155748759",
            play: {
              character_league_infos: [
                {
                  character_id: 1,
                  character_tool_name: "ryu",
                  league_info: {
                    league_point: 35172,
                    league_rank: 36,
                    master_league: 36,
                    master_rating: 1253,
                    master_rating_ranking: 531524,
                  },
                },
              ],
            },
          },
        },
        { dbPath, archiveDir, phasesConfigPath: phasesPath, notesPath },
      ),
    ).rejects.toThrow(/Invalid playSnapshot/);

    // 2. Live DB stores only snapshots that were actually archived (parity with sf6 rebuild)
    const firstSnapPayload = {
      matches: [],
      playSnapshot: {
        capturedAt: 1796545000,
        cfnId: DEFAULT_CFN_ID,
        characters: [
          {
            character_id: 1,
            character_tool_name: "ryu",
            league_info: {
              league_point: 35172,
              league_rank: 36,
              master_league: 36,
              master_rating: 1253,
              master_rating_ranking: 531524,
            },
          },
        ],
      },
    };
    const r1 = await ingestBucklerPayload(firstSnapPayload, {
      dbPath,
      archiveDir,
      phasesConfigPath: phasesPath,
      notesPath,
    });
    expect(r1.snapshotsArchived).toBe(1);

    // Unchanged snapshot with later capturedAt and no newer match is skipped by archive AND not stored in live DB
    const r2 = await ingestBucklerPayload(
      {
        ...firstSnapPayload,
        playSnapshot: { ...firstSnapPayload.playSnapshot, capturedAt: 1796546000 },
      },
      { dbPath, archiveDir, phasesConfigPath: phasesPath, notesPath },
    );
    expect(r2.snapshotsArchived).toBe(0);

    const liveDb = openDatabase({ path: dbPath, applySchema: false });
    try {
      const liveRows = liveDb
        .query<{ captured_at: number }, []>("SELECT captured_at FROM rating_snapshots")
        .all();
      expect(liveRows).toEqual([{ captured_at: 1796545000 }]);
    } finally {
      liveDb.close();
    }

    // 3. Cold-DB hydration works when only rating_snapshots.jsonl exists (zero phase_XX.jsonl files)
    const coldDbPath = join(dir, "cold.db");
    await ingestBucklerPayload(
      {
        matches: [],
        playSnapshot: {
          capturedAt: 1796547000,
          cfnId: DEFAULT_CFN_ID,
          characters: [
            {
              character_id: 1,
              character_tool_name: "ryu",
              league_info: {
                league_point: 35272,
                league_rank: 36,
                master_league: 36,
                master_rating: 1262,
                master_rating_ranking: 500000,
              },
            },
          ],
        },
      },
      { dbPath: coldDbPath, archiveDir, phasesConfigPath: phasesPath, notesPath },
    );

    const coldDb = openDatabase({ path: coldDbPath, applySchema: false });
    try {
      const count = coldDb
        .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM rating_snapshots")
        .get()?.c;
      expect(count).toBe(2);
    } finally {
      coldDb.close();
    }

    // 4. Retry after failed reconstruction recovers archived-but-unapplied snapshots into SQLite
    const retryDbPath = join(dir, "retry.db");
    const seedMatchPayload = [
      {
        replay_id: "RETRY_M1",
        replay_battle_type: 1,
        uploaded_at: 1796545862,
        player1_info: {
          player: { short_id: DEFAULT_CFN_ID, fighter_id: "EdRyu" },
          character_id: 1,
          character_tool_name: "ryu",
          battle_input_type: 0,
          master_rating: 1244,
          master_rating_ranking: 0,
          league_point: 34500,
          league_rank: 36,
          round_results: [1, 1],
        },
        player2_info: {
          player: { short_id: 2147146972, fighter_id: "JamieOpp" },
          character_id: 21,
          character_tool_name: "jamie",
          battle_input_type: 0,
          master_rating: 1302,
          master_rating_ranking: 0,
          league_point: 59000,
          league_rank: 36,
          round_results: [0, 0],
        },
      },
    ];
    const retryArchiveDir = join(dir, "retry-archive");
    await ingestBucklerPayload(seedMatchPayload, {
      dbPath: retryDbPath,
      archiveDir: retryArchiveDir,
      phasesConfigPath: phasesPath,
      notesPath,
    });

    const snapPayload = {
      matches: [],
      playSnapshot: {
        capturedAt: 1796545900,
        cfnId: DEFAULT_CFN_ID,
        characters: [
          {
            character_id: 1,
            character_tool_name: "ryu",
            league_info: {
              league_point: 35172,
              league_rank: 36,
              master_league: 36,
              master_rating: 1253,
              master_rating_ranking: 531524,
            },
          },
        ],
      },
    };
    // Simulate failure during reconstructDatabase (e.g. conflicting snapshotTiming) after archive append
    await expect(
      ingestBucklerPayload(snapPayload, {
        dbPath: retryDbPath,
        archiveDir: retryArchiveDir,
        phasesConfigPath: phasesPath,
        notesPath,
        snapshotTiming: "post-match",
      }),
    ).rejects.toThrow(/snapshotTiming/);

    // Corrected retry must recover the archived snapshot and settle RETRY_M1
    const recovered = await ingestBucklerPayload(snapPayload, {
      dbPath: retryDbPath,
      archiveDir: retryArchiveDir,
      phasesConfigPath: phasesPath,
      notesPath,
    });
    expect(recovered.snapshotsArchived).toBe(0);
    expect(recovered.tailSettlements[0]?.status).toBe("settled");
    expect(recovered.tailSettlements[0]?.delta).toBe(9);
  });
});
