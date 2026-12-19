import { describe, expect, test } from "bun:test";
import { DEFAULT_CFN_ID, localDayEpochBounds } from "@sf6-stats/shared";
import type { WorkerEnv } from "../src/env";
import { handleWorkerRequest } from "../src/index";
import { DEFAULT_PATCHES } from "../src/patches";
import { applyMigrationFile, createMigratedTestDb, SqliteD1Adapter } from "./d1-adapter";

const VALID_TOKEN = "test-secret-ingest-token-123456";

function makeMatch(replayId: string, uploadedAt: number, win = true, mr = 1500) {
  return {
    replay_id: replayId,
    replay_battle_type: 1,
    uploaded_at: uploadedAt,
    player1_info: {
      player: { short_id: DEFAULT_CFN_ID, fighter_id: "edwardkcyu" },
      character_id: 1,
      character_tool_name: "ryu",
      battle_input_type: 0,
      master_rating: mr,
      master_rating_ranking: 0,
      league_point: 33000,
      league_rank: 36,
      round_results: win ? [1, 1] : [0, 0],
    },
    player2_info: {
      player: { short_id: 2000001, fighter_id: "RivalOne" },
      character_id: 10,
      character_tool_name: "ken",
      battle_input_type: 0,
      master_rating: 1500,
      master_rating_ranking: 0,
      league_point: 33000,
      league_rank: 36,
      round_results: win ? [0, 0] : [1, 1],
    },
  };
}

function createSeededEnv() {
  const db = createMigratedTestDb();
  const env: WorkerEnv = {
    DB: db,
    INGEST_TOKEN: VALID_TOKEN,
    TRACKED_CFN_ID: String(DEFAULT_CFN_ID),
    PRIMARY_CHAR_ID: "ryu",
  };
  return { db, env };
}

describe("Worker epoch-bounded query filters (fromTs / toTs)", () => {
  test("filters /api/trajectory and /api/history accurately across UTC midnight using NZ local bounds", async () => {
    const { db, env } = createSeededEnv();
    try {
      // 2026-12-10 in Pacific/Auckland = 2026-12-09T11:00:00Z .. 2026-12-10T10:59:59Z
      const nzDec10 = localDayEpochBounds("2026-12-10", "Pacific/Auckland");

      const ingestRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            matches: [
              // 1 second before NZ 2026-12-10 midnight (belongs to NZ Dec 9)
              makeMatch("BEFORE_NZ", nzDec10.fromTs - 1, true, 1500),
              // Exact NZ Dec 10 start (2026-12-09 11:00:00 UTC)
              makeMatch("NZ_START", nzDec10.fromTs, true, 1508),
              // Inside NZ Dec 10 after UTC midnight (2026-12-10 02:00:00 UTC)
              makeMatch("NZ_MID", Date.UTC(2026, 11, 10, 2, 0, 0) / 1000, false, 1516),
              // Exact NZ Dec 10 end (2026-12-10 10:59:59 UTC)
              makeMatch("NZ_END", nzDec10.toTs, true, 1508),
              // 1 second after NZ Dec 10 end (belongs to NZ Dec 11)
              makeMatch("AFTER_NZ", nzDec10.toTs + 1, true, 1516),
            ],
          }),
        }),
        env,
      );
      expect(ingestRes.status).toBe(200);

      const trajRes = await handleWorkerRequest(
        new Request(
          `https://sf6-stats.example.workers.dev/api/trajectory?char=ryu&phase=14&fromTs=${nzDec10.fromTs}&toTs=${nzDec10.toTs}`,
        ),
        env,
      );
      expect(trajRes.status).toBe(200);
      const traj = (await trajRes.json()) as {
        kpis: { matches: number; wins: number; losses: number };
        points: Array<{ replayId: string }>;
      };
      expect(traj.kpis.matches).toBe(3);
      expect(traj.kpis.wins).toBe(2);
      expect(traj.kpis.losses).toBe(1);
      expect(traj.points.map((p) => p.replayId)).toEqual(["NZ_START", "NZ_MID", "NZ_END"]);

      const histRes = await handleWorkerRequest(
        new Request(
          `https://sf6-stats.example.workers.dev/api/history?char=ryu&phase=14&fromTs=${nzDec10.fromTs}&toTs=${nzDec10.toTs}`,
        ),
        env,
      );
      expect(histRes.status).toBe(200);
      const hist = (await histRes.json()) as {
        summary: { totalMatches: number };
        rows: Array<{ replayId: string }>;
      };
      expect(hist.summary.totalMatches).toBe(3);
      expect(hist.rows.map((r) => r.replayId)).toEqual(["NZ_END", "NZ_MID", "NZ_START"]);

      // Single-sided bounds and backwards-compatible YYYY-MM-DD bounds
      const singleFromTsRes = await handleWorkerRequest(
        new Request(
          `https://sf6-stats.example.workers.dev/api/history?char=ryu&phase=14&fromTs=${nzDec10.toTs}`,
        ),
        env,
      );
      expect(singleFromTsRes.status).toBe(200);
      const singleFromTs = (await singleFromTsRes.json()) as {
        rows: Array<{ replayId: string }>;
      };
      expect(singleFromTs.rows.map((r) => r.replayId)).toEqual(["AFTER_NZ", "NZ_END"]);

      const legacyDateRes = await handleWorkerRequest(
        new Request(
          "https://sf6-stats.example.workers.dev/api/history?char=ryu&phase=14&from=2026-12-09&to=2026-12-09",
        ),
        env,
      );
      expect(legacyDateRes.status).toBe(200);
      const legacyDate = (await legacyDateRes.json()) as {
        rows: Array<{ replayId: string }>;
      };
      expect(legacyDate.rows.map((r) => r.replayId)).toEqual(["NZ_START", "BEFORE_NZ"]);

      // Mixed valid pair: from (YYYY-MM-DD) + toTs
      const mixedRes = await handleWorkerRequest(
        new Request(
          `https://sf6-stats.example.workers.dev/api/history?char=ryu&phase=14&from=2026-12-10&toTs=${nzDec10.toTs}`,
        ),
        env,
      );
      expect(mixedRes.status).toBe(200);
      const mixed = (await mixedRes.json()) as {
        rows: Array<{ replayId: string }>;
      };
      expect(mixed.rows.map((r) => r.replayId)).toEqual(["NZ_END", "NZ_MID"]);
    } finally {
      db.close();
    }
  });

  test("rejects malformed, conflicting, and inverted bounds with HTTP 400", async () => {
    const { db, env } = createSeededEnv();
    try {
      const badUrls = [
        "https://sf6-stats.example.workers.dev/api/trajectory?fromTs=-1",
        "https://sf6-stats.example.workers.dev/api/trajectory?toTs=12.5",
        "https://sf6-stats.example.workers.dev/api/history?fromTs=abc",
        "https://sf6-stats.example.workers.dev/api/history?toTs=1e5",
        "https://sf6-stats.example.workers.dev/api/history?fromTs=9007199254740993",
        "https://sf6-stats.example.workers.dev/api/trajectory?from=2026-12-10&fromTs=1796860800",
        "https://sf6-stats.example.workers.dev/api/history?to=2026-12-10&toTs=1796947199",
        "https://sf6-stats.example.workers.dev/api/trajectory?fromTs=2000&toTs=1000",
        "https://sf6-stats.example.workers.dev/api/history?from=2026-12-11&to=2026-12-10",
      ];

      for (const badUrl of badUrls) {
        const res = await handleWorkerRequest(new Request(badUrl), env);
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(typeof body.error).toBe("string");
        expect(body.error.length).toBeGreaterThan(0);
      }
    } finally {
      db.close();
    }
  });
});

describe("Decoupled balance patch filtering (patches table)", () => {
  test("0003_patches.sql seeds patches matching DEFAULT_PATCHES row-for-row", async () => {
    const { db } = createSeededEnv();
    try {
      const rows = await db
        .prepare(
          "SELECT patch_version, season, name, starts_at, ends_at FROM patches ORDER BY starts_at ASC",
        )
        .all<{
          patch_version: string;
          season: number;
          name: string;
          starts_at: number;
          ends_at: number | null;
        }>();

      expect(rows.results).toEqual(
        DEFAULT_PATCHES.map((p) => ({
          patch_version: p.patchVersion,
          season: p.season,
          name: p.name,
          starts_at: p.startsAt,
          ends_at: p.endsAt,
        })),
      );
    } finally {
      db.close();
    }
  });

  test("filters mid-phase balance patches across Dec 17 2026 08:00 UTC without splitting phase 14 MR deltas", async () => {
    const DEC_17_UTC = 1797494400; // 2026-12-17T08:00:00Z
    const { db, env } = createSeededEnv();
    try {
      const ingestRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            matches: [
              makeMatch("PRE_PATCH", DEC_17_UTC - 1, true, 1500),
              makeMatch("POST_PATCH_1", DEC_17_UTC, false, 1508),
              makeMatch("POST_PATCH_2", DEC_17_UTC + 600, true, 1500),
            ],
          }),
        }),
        env,
      );
      expect(ingestRes.status).toBe(200);

      // Phase 14 stays unbroken with continuous intra-phase MR deltas across the patch boundary.
      const trajAllRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/trajectory?char=ryu&phase=14"),
        env,
      );
      expect(trajAllRes.status).toBe(200);
      const trajAll = (await trajAllRes.json()) as {
        filterOptions: {
          patches: string[];
          patchDetails: Array<{
            patchVersion: string;
            name: string;
            season: number;
            startsAt: number;
            endsAt: number | null;
          }>;
        };
        points: Array<{
          replayId: string;
          phaseId: number;
          patchVersion: string;
          mrDelta: number | null;
        }>;
      };

      expect(trajAll.filterOptions.patches).toEqual(["4.02.1", "4.02"]);
      expect(trajAll.filterOptions.patchDetails).toEqual([
        {
          patchVersion: "4.02.1",
          name: "Dec 17, 2026 Balance",
          season: 4,
          startsAt: DEC_17_UTC,
          endsAt: null,
        },
        {
          patchVersion: "4.02",
          name: "Phase 14 Launch",
          season: 4,
          startsAt: 1793491200,
          endsAt: DEC_17_UTC,
        },
      ]);
      expect(trajAll.points.map((p) => [p.replayId, p.phaseId, p.patchVersion, p.mrDelta])).toEqual([
        ["PRE_PATCH", 14, "4.02", 8],
        ["POST_PATCH_1", 14, "4.02.1", -8],
        ["POST_PATCH_2", 14, "4.02.1", null],
      ]);

      // /api/trajectory filtered by patch=4.02 and patch=4.02.1
      const trajPreRes = await handleWorkerRequest(
        new Request(
          "https://sf6-stats.example.workers.dev/api/trajectory?char=ryu&phase=14&patch=4.02",
        ),
        env,
      );
      const trajPre = (await trajPreRes.json()) as {
        kpis: { matches: number };
        points: Array<{ replayId: string }>;
      };
      expect(trajPre.kpis.matches).toBe(1);
      expect(trajPre.points.map((p) => p.replayId)).toEqual(["PRE_PATCH"]);

      const trajPostRes = await handleWorkerRequest(
        new Request(
          "https://sf6-stats.example.workers.dev/api/trajectory?char=ryu&phase=14&patch=4.02.1",
        ),
        env,
      );
      const trajPost = (await trajPostRes.json()) as {
        kpis: { matches: number };
        points: Array<{ replayId: string }>;
      };
      expect(trajPost.kpis.matches).toBe(2);
      expect(trajPost.points.map((p) => p.replayId)).toEqual(["POST_PATCH_1", "POST_PATCH_2"]);

      // /api/history standard path and needsFullOppCte (q=) path
      const histPreRes = await handleWorkerRequest(
        new Request(
          "https://sf6-stats.example.workers.dev/api/history?char=ryu&phase=14&patch=4.02",
        ),
        env,
      );
      const histPre = (await histPreRes.json()) as {
        summary: { totalMatches: number };
        rows: Array<{ replayId: string; patchVersion: string }>;
      };
      expect(histPre.summary.totalMatches).toBe(1);
      expect(histPre.rows.map((r) => [r.replayId, r.patchVersion])).toEqual([
        ["PRE_PATCH", "4.02"],
      ]);

      const histPostSearchRes = await handleWorkerRequest(
        new Request(
          "https://sf6-stats.example.workers.dev/api/history?char=ryu&phase=14&patch=4.02.1&q=RivalOne",
        ),
        env,
      );
      const histPostSearch = (await histPostSearchRes.json()) as {
        summary: { totalMatches: number };
        rows: Array<{ replayId: string; patchVersion: string }>;
      };
      expect(histPostSearch.summary.totalMatches).toBe(2);
      expect(histPostSearch.rows.map((r) => [r.replayId, r.patchVersion])).toEqual([
        ["POST_PATCH_2", "4.02.1"],
        ["POST_PATCH_1", "4.02.1"],
      ]);

      // Unknown patch returns HTTP 200 with 0 matches cleanly.
      const unknownPatchRes = await handleWorkerRequest(
        new Request(
          "https://sf6-stats.example.workers.dev/api/history?char=ryu&phase=14&patch=9.99",
        ),
        env,
      );
      expect(unknownPatchRes.status).toBe(200);
      const unknownPatch = (await unknownPatchRes.json()) as {
        summary: { totalMatches: number };
        rows: unknown[];
      };
      expect(unknownPatch.summary.totalMatches).toBe(0);
      expect(unknownPatch.rows).toEqual([]);

      // Intersection of patch=4.02.1 and fromTs/toTs narrows to the matching subset.
      const intersectedRes = await handleWorkerRequest(
        new Request(
          `https://sf6-stats.example.workers.dev/api/history?char=ryu&phase=14&patch=4.02.1&fromTs=${DEC_17_UTC + 100}&toTs=${DEC_17_UTC + 1000}`,
        ),
        env,
      );
      const intersected = (await intersectedRes.json()) as {
        summary: { totalMatches: number };
        rows: Array<{ replayId: string }>;
      };
      expect(intersected.summary.totalMatches).toBe(1);
      expect(intersected.rows.map((r) => r.replayId)).toEqual(["POST_PATCH_2"]);
    } finally {
      db.close();
    }
  });
});

function insertMatchRow(
  db: SqliteD1Adapter,
  overrides: Partial<{
    replayId: string;
    playedAt: number;
    phaseId: number;
    myCharId: string;
    result: number;
    ratingType: "MR" | "LP";
    myMrBefore: number | null;
    myMrAfter: number | null;
    mrDelta: number | null;
    myLpBefore: number | null;
    myLpAfter: number | null;
    lpDelta: number | null;
    myRankCode: number;
    ingestedAt: number;
  }> = {},
) {
  const replayId = overrides.replayId ?? "TEST_REPLAY_1";
  const playedAt = overrides.playedAt ?? 1796000000;
  const phaseId = overrides.phaseId ?? 14;
  const myCharId = overrides.myCharId ?? "ryu";
  const result = overrides.result ?? 1;
  const ratingType = overrides.ratingType ?? "MR";
  const myMrBefore = overrides.myMrBefore !== undefined ? overrides.myMrBefore : 1500;
  const myMrAfter = overrides.myMrAfter !== undefined ? overrides.myMrAfter : 1508;
  const mrDelta = overrides.mrDelta !== undefined ? overrides.mrDelta : 8;
  const myLpBefore = overrides.myLpBefore !== undefined ? overrides.myLpBefore : 33000;
  const myLpAfter = overrides.myLpAfter !== undefined ? overrides.myLpAfter : 33050;
  const lpDelta = overrides.lpDelta !== undefined ? overrides.lpDelta : 50;
  const myRankCode = overrides.myRankCode ?? 36;
  const ingestedAt = overrides.ingestedAt ?? 1796000100;

  db.db
    .query(
      `INSERT INTO matches (
        replay_id, played_at, phase_id, my_cfn_id, my_char_id, my_control_type, my_side,
        result, rounds_won, rounds_lost, round_finishes, rating_type,
        my_mr_reported, my_mr_before, my_mr_after, mr_delta,
        my_lp_reported, my_lp_before, my_lp_after, lp_delta,
        my_rank_code, opp_cfn_id, opp_name_snapshot, opp_char_id, opp_control_type,
        opp_mr, opp_lp, opp_rank_code, raw_source, ingested_at
      ) VALUES (?, ?, ?, ?, ?, 'classic', 1, ?, 2, 0, '["W:KO","W:KO"]', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2000001, 'Rival', 'ken', 'classic', 1500, 32000, 36, 'buckler-ext', ?)`,
    )
    .run(
      replayId,
      playedAt,
      phaseId,
      DEFAULT_CFN_ID,
      myCharId,
      result,
      ratingType,
      myMrBefore,
      myMrBefore,
      myMrAfter,
      mrDelta,
      myLpBefore,
      myLpBefore,
      myLpAfter,
      lpDelta,
      myRankCode,
      ingestedAt,
    );
}

function explainQueryPlan(db: SqliteD1Adapter, sql: string): string[] {
  const rows = db.db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all();
  return rows.map((r) => r.detail);
}

describe("D1 read optimization (0002_read_stats, query plans, triggers, single-pass KPIs)", () => {
  test("0002_read_stats backfills existing matches idempotently", () => {
    const db = new SqliteD1Adapter();
    try {
      applyMigrationFile(db, "0001_init.sql");
      insertMatchRow(db, { replayId: "PRE_1", phaseId: 13, myCharId: "ryu", playedAt: 1790000100 });
      insertMatchRow(db, { replayId: "PRE_2", phaseId: 14, myCharId: "ryu", playedAt: 1796000100 });
      insertMatchRow(db, { replayId: "PRE_3", phaseId: 14, myCharId: "ken", playedAt: 1796000200 });

      applyMigrationFile(db, "0002_read_stats.sql");
      // Re-applying migration statements is idempotent.
      applyMigrationFile(db, "0002_read_stats.sql");

      const charRows = db.db
        .query<{ my_char_id: string; games: number }, []>(
          "SELECT my_char_id, games FROM match_char_stats ORDER BY my_char_id ASC",
        )
        .all();
      expect(charRows).toEqual([
        { my_char_id: "ken", games: 1 },
        { my_char_id: "ryu", games: 2 },
      ]);

      const phaseRows = db.db
        .query<{ phase_id: number; games: number }, []>(
          "SELECT phase_id, games FROM match_phase_stats ORDER BY phase_id ASC",
        )
        .all();
      expect(phaseRows).toEqual([
        { phase_id: 13, games: 1 },
        { phase_id: 14, games: 2 },
      ]);
    } finally {
      db.close();
    }
  });

  test("triggers maintain match_char_stats and match_phase_stats across INSERT, INSERT OR IGNORE, upsert, dimension UPDATE, and DELETE", () => {
    const db = createMigratedTestDb();
    try {
      insertMatchRow(db, { replayId: "TRG_1", phaseId: 14, myCharId: "ryu", playedAt: 1796000100 });
      insertMatchRow(db, { replayId: "TRG_2", phaseId: 14, myCharId: "ryu", playedAt: 1796000200 });

      // Duplicate INSERT OR IGNORE must not fire AFTER INSERT or increment counters.
      db.db
        .query(
          `INSERT OR IGNORE INTO matches (
            replay_id, played_at, phase_id, my_cfn_id, my_char_id, my_control_type, my_side,
            result, rounds_won, rounds_lost, round_finishes, rating_type,
            my_mr_reported, my_mr_before, my_mr_after, mr_delta,
            my_lp_reported, my_lp_before, my_lp_after, lp_delta,
            my_rank_code, opp_cfn_id, opp_name_snapshot, opp_char_id, opp_control_type,
            opp_mr, opp_lp, opp_rank_code, raw_source, ingested_at
          ) VALUES ('TRG_1', 1796000100, 14, ${DEFAULT_CFN_ID}, 'ryu', 'classic', 1, 1, 2, 0, NULL, 'MR', 1500, 1500, 1508, 8, 33000, 33000, 33050, 50, 36, 2000001, 'Rival', 'ken', 'classic', 1500, 32000, 36, 'buckler-ext', 1796000100)`,
        )
        .run();

      // Backfill ON CONFLICT DO UPDATE (non-dimension columns) must not alter counters.
      db.db
        .query(
          `INSERT INTO matches (
            replay_id, played_at, phase_id, my_cfn_id, my_char_id, my_control_type, my_side,
            result, rounds_won, rounds_lost, round_finishes, rating_type,
            my_mr_reported, my_mr_before, my_mr_after, mr_delta,
            my_lp_reported, my_lp_before, my_lp_after, lp_delta,
            my_rank_code, opp_cfn_id, opp_name_snapshot, opp_char_id, opp_control_type,
            opp_mr, opp_lp, opp_rank_code, raw_source, ingested_at
          ) VALUES ('TRG_1', 1796000100, 14, ${DEFAULT_CFN_ID}, 'ryu', 'classic', 1, 1, 2, 0, NULL, 'MR', 1500, 1500, 1510, 10, 33000, 33000, 33050, 50, 36, 2000001, 'Rival', 'ken', 'classic', 1500, 32000, 36, 'buckler-ext', 1796000100)
          ON CONFLICT(replay_id) DO UPDATE SET my_mr_after = excluded.my_mr_after, mr_delta = excluded.mr_delta`,
        )
        .run();

      // Regular UPDATE on mr_delta must not alter counters.
      db.db.query("UPDATE matches SET mr_delta = 9 WHERE replay_id = 'TRG_1'").run();

      expect(
        db.db.query<{ games: number }, []>("SELECT games FROM match_char_stats WHERE my_char_id = 'ryu'").get()?.games,
      ).toBe(2);
      expect(
        db.db.query<{ games: number }, []>("SELECT games FROM match_phase_stats WHERE phase_id = 14").get()?.games,
      ).toBe(2);

      // Update my_char_id only: ryu -> ken
      db.db.query("UPDATE matches SET my_char_id = 'ken' WHERE replay_id = 'TRG_1'").run();
      expect(
        db.db.query<{ my_char_id: string; games: number }, []>("SELECT my_char_id, games FROM match_char_stats ORDER BY my_char_id").all(),
      ).toEqual([
        { my_char_id: "ken", games: 1 },
        { my_char_id: "ryu", games: 1 },
      ]);
      expect(
        db.db.query<{ games: number }, []>("SELECT games FROM match_phase_stats WHERE phase_id = 14").get()?.games,
      ).toBe(2);

      // Update phase_id only: 14 -> 13
      db.db.query("UPDATE matches SET phase_id = 13 WHERE replay_id = 'TRG_1'").run();
      expect(
        db.db.query<{ phase_id: number; games: number }, []>("SELECT phase_id, games FROM match_phase_stats ORDER BY phase_id").all(),
      ).toEqual([
        { phase_id: 13, games: 1 },
        { phase_id: 14, games: 1 },
      ]);

      // Update both my_char_id and phase_id: (ken, 13) -> (luke, 12), pruning empty ken & 13
      db.db.query("UPDATE matches SET my_char_id = 'luke', phase_id = 12 WHERE replay_id = 'TRG_1'").run();
      expect(
        db.db.query<{ my_char_id: string; games: number }, []>("SELECT my_char_id, games FROM match_char_stats ORDER BY my_char_id").all(),
      ).toEqual([
        { my_char_id: "luke", games: 1 },
        { my_char_id: "ryu", games: 1 },
      ]);
      expect(
        db.db.query<{ phase_id: number; games: number }, []>("SELECT phase_id, games FROM match_phase_stats ORDER BY phase_id").all(),
      ).toEqual([
        { phase_id: 12, games: 1 },
        { phase_id: 14, games: 1 },
      ]);

      // Delete both rows -> counters prune to empty
      db.db.query("DELETE FROM matches WHERE replay_id = 'TRG_1'").run();
      db.db.query("DELETE FROM matches WHERE replay_id = 'TRG_2'").run();
      expect(db.db.query("SELECT * FROM match_char_stats").all()).toHaveLength(0);
      expect(db.db.query("SELECT * FROM match_phase_stats").all()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("EXPLAIN QUERY PLAN uses covering indexes and counter tables without full matches/snapshots scans", () => {
    const db = createMigratedTestDb();
    try {
      const minPlayedPlan = explainQueryPlan(db, "SELECT MIN(played_at) AS min_played_at FROM matches");
      expect(minPlayedPlan.join(" ")).toContain("idx_matches_time");
      expect(minPlayedPlan.join(" ")).not.toContain("SCAN matches");

      const maxPlayedPlan = explainQueryPlan(db, "SELECT MAX(played_at) AS max_played_at FROM matches");
      expect(maxPlayedPlan.join(" ")).toContain("idx_matches_time");
      expect(maxPlayedPlan.join(" ")).not.toContain("SCAN matches");

      const maxIngestedPlan = explainQueryPlan(db, "SELECT MAX(ingested_at) AS max_ingested_at FROM matches");
      expect(maxIngestedPlan.join(" ")).toContain("idx_matches_ingested_at");
      expect(maxIngestedPlan.join(" ")).not.toContain("SCAN matches");

      const maxCapturedPlan = explainQueryPlan(db, "SELECT MAX(captured_at) AS max_captured_at FROM rating_snapshots");
      expect(maxCapturedPlan.join(" ")).toContain("idx_rating_snapshots_captured_at");
      expect(maxCapturedPlan.join(" ")).not.toContain("SCAN rating_snapshots");

      const healthCountPlan = explainQueryPlan(db, "SELECT COALESCE(SUM(games), 0) AS c FROM match_char_stats");
      expect(healthCountPlan.join(" ")).toContain("match_char_stats");
      expect(healthCountPlan.join(" ")).not.toContain("matches");

      const filterCharsPlan = explainQueryPlan(
        db,
        "SELECT my_char_id, games FROM match_char_stats WHERE games > 0 ORDER BY games DESC, my_char_id ASC",
      );
      expect(filterCharsPlan.join(" ")).toContain("match_char_stats");
      expect(filterCharsPlan.join(" ")).not.toContain("matches");

      const filterPhasesPlan = explainQueryPlan(
        db,
        "SELECT p.phase_id, p.name AS phase_name, p.season, p.patch_version FROM match_phase_stats mps JOIN phases p ON p.phase_id = mps.phase_id WHERE mps.games > 0 ORDER BY p.phase_id DESC",
      );
      expect(filterPhasesPlan.join(" ")).toContain("mps");
      expect(filterPhasesPlan.join(" ")).not.toContain("matches");

      const latestPhaseAllPlan = explainQueryPlan(
        db,
        "SELECT MAX(phase_id) AS latest_phase FROM match_phase_stats WHERE games > 0",
      );
      expect(latestPhaseAllPlan.join(" ")).toContain("match_phase_stats");
      expect(latestPhaseAllPlan.join(" ")).not.toContain("matches");

      const latestPhaseCharPlan = explainQueryPlan(
        db,
        "SELECT MAX(phase_id) AS latest_phase FROM matches WHERE my_char_id = 'ryu'",
      );
      expect(latestPhaseCharPlan.join(" ")).toContain("idx_matches_char_phase_time");
    } finally {
      db.close();
    }
  });

  test("single-pass handleTrajectory preserves exact KPIs, NULL semantics, filterOptions, and reduced query count", async () => {
    const db = createMigratedTestDb();
    const env: WorkerEnv = {
      DB: db,
      INGEST_TOKEN: VALID_TOKEN,
      TRACKED_CFN_ID: String(DEFAULT_CFN_ID),
      PRIMARY_CHAR_ID: "ryu",
    };

    try {
      // 1. Empty slice
      const emptyRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/trajectory?char=ryu&phase=14"),
        env,
      );
      expect(emptyRes.status).toBe(200);
      const emptyBody = (await emptyRes.json()) as {
        kpis: {
          matches: number;
          wins: number;
          losses: number;
          draws: number;
          winRatePct: number | null;
          startingMr: number | null;
          currentMr: number | null;
          currentRankCode: number | null;
          peakMr: number | null;
          lowMr: number | null;
          netMr: number | null;
          lpMatches: number;
        };
      };
      expect(emptyBody.kpis).toEqual({
        matches: 0,
        wins: 0,
        losses: 0,
        draws: 0,
        winRatePct: null,
        startingMr: null,
        currentMr: null,
        currentRankCode: null,
        peakMr: null,
        lowMr: null,
        netMr: null,
        lpMatches: 0,
      });

      // 2. Unsettled single MR match (my_mr_after = null, mr_delta = null) -> netMr is null, peak/low = my_mr_before
      insertMatchRow(db, {
        replayId: "UNSETTLED_1",
        playedAt: 1796000100,
        phaseId: 14,
        myCharId: "ryu",
        result: 1,
        ratingType: "MR",
        myMrBefore: 1520,
        myMrAfter: null,
        mrDelta: null,
        myRankCode: 36,
      });

      const unsettledRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/trajectory?char=ryu&phase=14"),
        env,
      );
      const unsettledBody = (await unsettledRes.json()) as {
        kpis: {
          matches: number;
          peakMr: number | null;
          lowMr: number | null;
          netMr: number | null;
          startingMr: number | null;
          currentMr: number | null;
          currentRankCode: number | null;
        };
      };
      expect(unsettledBody.kpis.matches).toBe(1);
      expect(unsettledBody.kpis.peakMr).toBe(1520);
      expect(unsettledBody.kpis.lowMr).toBe(1520);
      expect(unsettledBody.kpis.netMr).toBeNull();
      expect(unsettledBody.kpis.startingMr).toBe(1520);
      expect(unsettledBody.kpis.currentMr).toBe(1520);
      expect(unsettledBody.kpis.currentRankCode).toBe(36);

      // 3. LP-only slice -> lpMatches > 0, MR KPIs remain null
      insertMatchRow(db, {
        replayId: "LP_ONLY_1",
        playedAt: 1796000200,
        phaseId: 13,
        myCharId: "ken",
        result: 0,
        ratingType: "LP",
        myMrBefore: null,
        myMrAfter: null,
        mrDelta: null,
        myLpBefore: 24000,
        myLpAfter: 23960,
        lpDelta: -40,
        myRankCode: 31,
      });

      const lpRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/trajectory?char=ken&phase=13"),
        env,
      );
      const lpBody = (await lpRes.json()) as {
        kpis: {
          matches: number;
          losses: number;
          lpMatches: number;
          peakMr: number | null;
          lowMr: number | null;
          netMr: number | null;
          currentRankCode: number | null;
        };
      };
      expect(lpBody.kpis.matches).toBe(1);
      expect(lpBody.kpis.losses).toBe(1);
      expect(lpBody.kpis.lpMatches).toBe(1);
      expect(lpBody.kpis.peakMr).toBeNull();
      expect(lpBody.kpis.lowMr).toBeNull();
      expect(lpBody.kpis.netMr).toBeNull();
      expect(lpBody.kpis.currentRankCode).toBe(31);

      // 4. Canceling MR deltas (+8 and -8) + draw + LP match -> netMr === 0 (not null)
      db.db.query("DELETE FROM matches WHERE replay_id = 'UNSETTLED_1'").run();
      insertMatchRow(db, {
        replayId: "MIX_1",
        playedAt: 1796000100,
        phaseId: 14,
        myCharId: "ryu",
        result: 1,
        ratingType: "MR",
        myMrBefore: 1500,
        myMrAfter: 1508,
        mrDelta: 8,
        myRankCode: 36,
      });
      insertMatchRow(db, {
        replayId: "MIX_2",
        playedAt: 1796000200,
        phaseId: 14,
        myCharId: "ryu",
        result: 0,
        ratingType: "MR",
        myMrBefore: 1508,
        myMrAfter: 1500,
        mrDelta: -8,
        myRankCode: 36,
      });
      insertMatchRow(db, {
        replayId: "MIX_3",
        playedAt: 1796000300,
        phaseId: 14,
        myCharId: "ryu",
        result: 2,
        ratingType: "LP",
        myMrBefore: null,
        myMrAfter: null,
        mrDelta: null,
        myLpBefore: 33000,
        myLpAfter: 33000,
        lpDelta: 0,
        myRankCode: 37,
      });

      db.queryCount = 0;
      const mixRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/trajectory?char=ryu&phase=14"),
        env,
      );
      expect(mixRes.status).toBe(200);
      // 5 loadFilterOptions queries (includes indexed patches EXISTS) + 1 loadPatches + 2 (matchesRes + snapQuery) = 8
      expect(db.queryCount).toBe(8);

      const mixBody = (await mixRes.json()) as {
        filterOptions: {
          characters: string[];
          minPlayedAt: number | null;
          maxPlayedAt: number | null;
          phases: Array<{ phaseId: number }>;
        };
        kpis: {
          matches: number;
          wins: number;
          losses: number;
          draws: number;
          winRatePct: number | null;
          startingMr: number | null;
          currentMr: number | null;
          currentRankCode: number | null;
          peakMr: number | null;
          lowMr: number | null;
          netMr: number | null;
          lpMatches: number;
        };
      };
      expect(mixBody.kpis).toEqual({
        matches: 3,
        wins: 1,
        losses: 1,
        draws: 1,
        winRatePct: 33.3,
        startingMr: 1500,
        currentMr: 1500,
        currentRankCode: 37,
        peakMr: 1508,
        lowMr: 1500,
        netMr: 0,
        lpMatches: 1,
      });
      expect(mixBody.filterOptions.characters).toEqual(["ryu", "ken"]);
      expect(mixBody.filterOptions.minPlayedAt).toBe(1796000100);
      expect(mixBody.filterOptions.maxPlayedAt).toBe(1796000300);
      expect(mixBody.filterOptions.phases.map((p) => p.phaseId)).toEqual([14, 13]);

      // 5. char=all resolves latest phase via match_phase_stats
      const allCharRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/trajectory?char=all"),
        env,
      );
      expect(allCharRes.status).toBe(200);
      const allCharBody = (await allCharRes.json()) as {
        scope: { charId: string; phaseId: number };
        kpis: { matches: number; netMr: number | null };
      };
      expect(allCharBody.scope).toEqual({ charId: "all", phaseId: 14 });
      expect(allCharBody.kpis.matches).toBe(3);
      expect(allCharBody.kpis.netMr).toBe(0);
    } finally {
      db.close();
    }
  });
});
