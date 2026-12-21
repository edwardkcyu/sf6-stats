import { describe, expect, test } from "bun:test";
import { DEFAULT_CFN_ID, localDayEpochBounds } from "@sf6-stats/shared";
import type { WorkerEnv } from "../src/env";
import { handleWorkerRequest } from "../src/index";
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
        db.db
          .query<{ games: number }, []>(
            "SELECT games FROM match_char_stats WHERE my_char_id = 'ryu'",
          )
          .get()?.games,
      ).toBe(2);
      expect(
        db.db
          .query<{ games: number }, []>("SELECT games FROM match_phase_stats WHERE phase_id = 14")
          .get()?.games,
      ).toBe(2);

      // Update my_char_id only: ryu -> ken
      db.db.query("UPDATE matches SET my_char_id = 'ken' WHERE replay_id = 'TRG_1'").run();
      expect(
        db.db
          .query<{ my_char_id: string; games: number }, []>(
            "SELECT my_char_id, games FROM match_char_stats ORDER BY my_char_id",
          )
          .all(),
      ).toEqual([
        { my_char_id: "ken", games: 1 },
        { my_char_id: "ryu", games: 1 },
      ]);
      expect(
        db.db
          .query<{ games: number }, []>("SELECT games FROM match_phase_stats WHERE phase_id = 14")
          .get()?.games,
      ).toBe(2);

      // Update phase_id only: 14 -> 13
      db.db.query("UPDATE matches SET phase_id = 13 WHERE replay_id = 'TRG_1'").run();
      expect(
        db.db
          .query<{ phase_id: number; games: number }, []>(
            "SELECT phase_id, games FROM match_phase_stats ORDER BY phase_id",
          )
          .all(),
      ).toEqual([
        { phase_id: 13, games: 1 },
        { phase_id: 14, games: 1 },
      ]);

      // Update both my_char_id and phase_id: (ken, 13) -> (luke, 12), pruning empty ken & 13
      db.db
        .query("UPDATE matches SET my_char_id = 'luke', phase_id = 12 WHERE replay_id = 'TRG_1'")
        .run();
      expect(
        db.db
          .query<{ my_char_id: string; games: number }, []>(
            "SELECT my_char_id, games FROM match_char_stats ORDER BY my_char_id",
          )
          .all(),
      ).toEqual([
        { my_char_id: "luke", games: 1 },
        { my_char_id: "ryu", games: 1 },
      ]);
      expect(
        db.db
          .query<{ phase_id: number; games: number }, []>(
            "SELECT phase_id, games FROM match_phase_stats ORDER BY phase_id",
          )
          .all(),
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
      const minPlayedPlan = explainQueryPlan(
        db,
        "SELECT MIN(played_at) AS min_played_at FROM matches",
      );
      expect(minPlayedPlan.join(" ")).toContain("idx_matches_time");
      expect(minPlayedPlan.join(" ")).not.toContain("SCAN matches");

      const maxPlayedPlan = explainQueryPlan(
        db,
        "SELECT MAX(played_at) AS max_played_at FROM matches",
      );
      expect(maxPlayedPlan.join(" ")).toContain("idx_matches_time");
      expect(maxPlayedPlan.join(" ")).not.toContain("SCAN matches");

      const maxIngestedPlan = explainQueryPlan(
        db,
        "SELECT MAX(ingested_at) AS max_ingested_at FROM matches",
      );
      expect(maxIngestedPlan.join(" ")).toContain("idx_matches_ingested_at");
      expect(maxIngestedPlan.join(" ")).not.toContain("SCAN matches");

      const maxCapturedPlan = explainQueryPlan(
        db,
        "SELECT MAX(captured_at) AS max_captured_at FROM rating_snapshots",
      );
      expect(maxCapturedPlan.join(" ")).toContain("idx_rating_snapshots_captured_at");
      expect(maxCapturedPlan.join(" ")).not.toContain("SCAN rating_snapshots");

      const healthCountPlan = explainQueryPlan(
        db,
        "SELECT COALESCE(SUM(games), 0) AS c FROM match_char_stats",
      );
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
        "SELECT p.phase_id, p.name AS phase_name, p.season FROM match_phase_stats mps JOIN phases p ON p.phase_id = mps.phase_id WHERE mps.games > 0 ORDER BY p.phase_id DESC",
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
      // 4 loadFilterOptions queries + 2 (matchesRes + snapQuery) batched into 1 D1 RPC.
      expect(db.queryCount).toBe(1);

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
      expect("patches" in mixBody.filterOptions).toBe(false);
      expect(mixBody.filterOptions.phases.every((p) => !("patchVersion" in p))).toBe(true);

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

function insertBattleStatsRow(
  db: SqliteD1Adapter,
  overrides: Partial<{
    capturedAt: number;
    phaseId: number;
    myCfnId: number;
    seasonId: number | null;
    cornerTimeSec: number;
    corneredTimeSec: number;
    rankCount: number;
    casualCount: number;
    hubCount: number;
    customCount: number;
  }> = {},
) {
  db.db
    .query(
      `INSERT INTO battle_stats_snapshots (
        captured_at, phase_id, my_cfn_id, season_id,
        corner_time_sec, cornered_time_sec,
        rank_match_play_count, casual_match_play_count,
        battle_hub_match_play_count, custom_room_match_play_count,
        extra_stats_json, raw_source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 'buckler-play')`,
    )
    .run(
      overrides.capturedAt ?? 1796000100,
      overrides.phaseId ?? 14,
      overrides.myCfnId ?? DEFAULT_CFN_ID,
      overrides.seasonId ?? 14,
      overrides.cornerTimeSec ?? 4.8,
      overrides.corneredTimeSec ?? 12.5,
      overrides.rankCount ?? 3358,
      overrides.casualCount ?? 3294,
      overrides.hubCount ?? 111,
      overrides.customCount ?? 46,
    );
}

describe("GET /api/play-stats (Corner Pressure snapshots)", () => {
  test("returns empty response when no matches or snapshots exist", async () => {
    const { db, env } = createSeededEnv();
    try {
      const res = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/play-stats"),
        env,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        scope: { cfnId: number; phaseId: number | "all"; profileWide: boolean };
        latest: unknown;
        snapshots: unknown[];
      };
      expect(body).toEqual({
        scope: { cfnId: DEFAULT_CFN_ID, phaseId: "all", profileWide: true },
        latest: null,
        snapshots: [],
      });
    } finally {
      db.close();
    }
  });

  test("resolves default phase via battle_stats_snapshots fallback and match_phase_stats first", async () => {
    const { db, env } = createSeededEnv();
    try {
      insertBattleStatsRow(db, { capturedAt: 1790000100, phaseId: 13 });
      const fallbackRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/play-stats"),
        env,
      );
      expect(fallbackRes.status).toBe(200);
      const fallbackBody = (await fallbackRes.json()) as {
        scope: { phaseId: number | "all" };
        snapshots: Array<{ phaseId: number }>;
      };
      expect(fallbackBody.scope.phaseId).toBe(13);
      expect(fallbackBody.snapshots).toHaveLength(1);

      insertMatchRow(db, { replayId: "PHASE_PREF_1", phaseId: 14, playedAt: 1796000000 });
      const matchPrefRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/play-stats"),
        env,
      );
      expect(matchPrefRes.status).toBe(200);
      const matchPrefBody = (await matchPrefRes.json()) as {
        scope: { phaseId: number | "all" };
        snapshots: Array<{ phaseId: number }>;
      };
      expect(matchPrefBody.scope.phaseId).toBe(14);
      expect(matchPrefBody.snapshots).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("filters by phase and date bounds, ignores char/control, and computes boundary deltas", async () => {
    const { db, env } = createSeededEnv();
    try {
      // Phase 13 prior row
      insertBattleStatsRow(db, {
        capturedAt: 1790000100,
        phaseId: 13,
        cornerTimeSec: 4.5,
        corneredTimeSec: 13.0,
        rankCount: 3350,
        casualCount: 3290,
        hubCount: 110,
        customCount: 45,
      });
      // Phase 14 first row (excluded when fromTs = 1796000200, used as prior boundary)
      insertBattleStatsRow(db, {
        capturedAt: 1796000100,
        phaseId: 14,
        cornerTimeSec: 4.8,
        corneredTimeSec: 12.5,
        rankCount: 3358,
        casualCount: 3294,
        hubCount: 111,
        customCount: 46,
      });
      // Phase 14 second row
      insertBattleStatsRow(db, {
        capturedAt: 1796000200,
        phaseId: 14,
        cornerTimeSec: 5.2,
        corneredTimeSec: 11.8,
        rankCount: 3360,
        casualCount: 3298,
        hubCount: 111,
        customCount: 46,
      });

      // char and control are ignored even when set to non-default/unusual values
      const allRes = await handleWorkerRequest(
        new Request(
          "https://sf6-stats.example.workers.dev/api/play-stats?phase=all&char=ken&control=modern",
        ),
        env,
      );
      expect(allRes.status).toBe(200);
      const allBody = (await allRes.json()) as {
        scope: { cfnId: number; phaseId: number | "all"; profileWide: boolean };
        latest: {
          cornerDiffSec: number;
          cornerSharePct: number | null;
          deltas: {
            totalDelta: number | null;
            rankDelta: number | null;
            casualDelta: number | null;
          };
        };
        snapshots: Array<{
          cornerDiffSec: number;
          cornerSharePct: number | null;
          deltas: {
            totalDelta: number | null;
            rankDelta: number | null;
            casualDelta: number | null;
            battleHubDelta: number | null;
            customRoomDelta: number | null;
            cornerTimeDelta: number | null;
            corneredTimeDelta: number | null;
            cornerDiffDelta: number | null;
          };
        }>;
      };
      expect(allBody.scope).toEqual({ cfnId: DEFAULT_CFN_ID, phaseId: "all", profileWide: true });
      expect(allBody.snapshots).toHaveLength(3);
      // First-ever snapshot has null deltas
      expect(allBody.snapshots[0]!.deltas.totalDelta).toBeNull();
      // Second snapshot matches calibrated live metrics
      expect(allBody.snapshots[1]!.cornerDiffSec).toBe(-7.7);
      expect(allBody.snapshots[1]!.cornerSharePct).toBe(27.7);
      // Latest snapshot delta vs second
      expect(allBody.latest.cornerDiffSec).toBe(-6.6);
      expect(allBody.latest.cornerSharePct).toBe(30.6);
      expect(allBody.latest.deltas.rankDelta).toBe(2);
      expect(allBody.latest.deltas.casualDelta).toBe(4);
      expect(allBody.latest.deltas.totalDelta).toBe(6);

      // Filtered by phase=14 and fromTs=1796000200 still fetches the prior boundary row
      const filteredRes = await handleWorkerRequest(
        new Request(
          "https://sf6-stats.example.workers.dev/api/play-stats?phase=14&fromTs=1796000200",
        ),
        env,
      );
      expect(filteredRes.status).toBe(200);
      const filteredBody = (await filteredRes.json()) as {
        snapshots: Array<{
          capturedAt: number;
          deltas: {
            totalDelta: number | null;
            rankDelta: number | null;
            casualDelta: number | null;
          };
        }>;
      };
      expect(filteredBody.snapshots).toHaveLength(1);
      expect(filteredBody.snapshots[0]!.capturedAt).toBe(1796000200);
      expect(filteredBody.snapshots[0]!.deltas.rankDelta).toBe(2);
      expect(filteredBody.snapshots[0]!.deltas.casualDelta).toBe(4);
      expect(filteredBody.snapshots[0]!.deltas.totalDelta).toBe(6);

      // Invalid params return 400
      for (const badUrl of [
        "https://sf6-stats.example.workers.dev/api/play-stats?phase=-1",
        "https://sf6-stats.example.workers.dev/api/play-stats?from=2026-12-10&fromTs=1796000000",
        "https://sf6-stats.example.workers.dev/api/play-stats?fromTs=2000&toTs=1000",
      ]) {
        const badRes = await handleWorkerRequest(new Request(badUrl), env);
        expect(badRes.status).toBe(400);
      }
    } finally {
      db.close();
    }
  });

  test("EXPLAIN QUERY PLAN uses covering indexes for all battle_stats_snapshots queries", () => {
    const db = createMigratedTestDb();
    try {
      const latestPlan = explainQueryPlan(
        db,
        `SELECT phase_id, corner_time_sec FROM battle_stats_snapshots
         WHERE my_cfn_id = ${DEFAULT_CFN_ID}
         ORDER BY captured_at DESC, snapshot_id DESC
         LIMIT 1`,
      ).join(" ");
      expect(latestPlan).toContain("idx_battle_stats_cfn_time");
      expect(latestPlan).not.toContain("SCAN battle_stats_snapshots");
      expect(latestPlan).not.toContain("TEMP B-TREE");

      const phasePlan = explainQueryPlan(
        db,
        `SELECT snapshot_id, captured_at FROM battle_stats_snapshots
         WHERE my_cfn_id = ${DEFAULT_CFN_ID} AND phase_id = 14
         ORDER BY captured_at ASC, snapshot_id ASC`,
      ).join(" ");
      expect(phasePlan).toContain("idx_battle_stats_cfn_phase_time");
      expect(phasePlan).not.toContain("SCAN battle_stats_snapshots");
      expect(phasePlan).not.toContain("TEMP B-TREE");

      const allPhasePlan = explainQueryPlan(
        db,
        `SELECT snapshot_id, captured_at FROM battle_stats_snapshots
         WHERE my_cfn_id = ${DEFAULT_CFN_ID}
         ORDER BY captured_at ASC, snapshot_id ASC`,
      ).join(" ");
      expect(allPhasePlan).toContain("idx_battle_stats_cfn_time");
      expect(allPhasePlan).not.toContain("SCAN battle_stats_snapshots");
      expect(allPhasePlan).not.toContain("TEMP B-TREE");

      const priorBoundaryPlan = explainQueryPlan(
        db,
        `SELECT snapshot_id, captured_at FROM battle_stats_snapshots
         WHERE my_cfn_id = ${DEFAULT_CFN_ID}
           AND captured_at <= 1796000200
           AND (captured_at < 1796000200 OR snapshot_id < 5)
         ORDER BY captured_at DESC, snapshot_id DESC
         LIMIT 1`,
      ).join(" ");
      expect(priorBoundaryPlan).toContain("idx_battle_stats_cfn_time");
      expect(priorBoundaryPlan).not.toContain("SCAN battle_stats_snapshots");
      expect(priorBoundaryPlan).not.toContain("TEMP B-TREE");

      const fallbackPhasePlan = explainQueryPlan(
        db,
        `SELECT MAX(phase_id) AS latest_phase FROM battle_stats_snapshots
         WHERE my_cfn_id = ${DEFAULT_CFN_ID}`,
      ).join(" ");
      expect(fallbackPhasePlan).toContain("idx_battle_stats_cfn_phase_time");
      expect(fallbackPhasePlan).not.toContain("SCAN battle_stats_snapshots");
    } finally {
      db.close();
    }
  });
});

describe("D1 read batching & trajectory Round-trip 3 elimination", () => {
  test("batches /api/health, /api/known-replays, /api/history, /api/play-stats, and /api/trajectory", async () => {
    const { db, env } = createSeededEnv();
    try {
      await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            matches: [
              makeMatch("BAT_1", 1796000100, true, 1500),
              makeMatch("BAT_2", 1796000200, true, 1508),
            ],
            playSnapshot: {
              capturedAt: 1796000300,
              cfnId: DEFAULT_CFN_ID,
              seasonId: 14,
              characters: [
                {
                  character_id: 1,
                  character_tool_name: "ryu",
                  league_info: {
                    league_point: 35000,
                    league_rank: 36,
                    master_rating: 1516,
                    master_rating_ranking: 0,
                  },
                },
              ],
            },
          }),
        }),
        env,
      );

      db.queryCount = 0;
      const healthRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/health"),
        env,
      );
      expect(healthRes.status).toBe(200);
      expect(db.queryCount).toBe(1);

      db.queryCount = 0;
      const knownRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/known-replays?limit=10", {
          headers: { Authorization: `Bearer ${VALID_TOKEN}` },
        }),
        env,
      );
      expect(knownRes.status).toBe(200);
      expect(db.queryCount).toBe(1);

      db.queryCount = 0;
      const histDefaultRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/history?char=ryu"),
        env,
      );
      expect(histDefaultRes.status).toBe(200);
      expect(db.queryCount).toBe(2);

      db.queryCount = 0;
      const histExplicitPhaseRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/history?char=ryu&phase=14"),
        env,
      );
      expect(histExplicitPhaseRes.status).toBe(200);
      expect(db.queryCount).toBe(1);

      db.queryCount = 0;
      const playStatsEmptyRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/play-stats"),
        env,
      );
      expect(playStatsEmptyRes.status).toBe(200);
      expect(db.queryCount).toBe(2);

      // Default unfiltered /api/trajectory with rating_snapshot eliminates Round-trip 3:
      // Batch 1 (filterOptions + resolveEffectivePhase) + Batch 2 (matches + latestSnap) = 2 RPCs.
      db.queryCount = 0;
      const trajDefaultRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/trajectory"),
        env,
      );
      expect(trajDefaultRes.status).toBe(200);
      expect(db.queryCount).toBe(2);
      const trajDefault = (await trajDefaultRes.json()) as {
        latestProfileMr: { masterRating: number; linkedToLatestMatch: boolean } | null;
      };
      expect(trajDefault.latestProfileMr?.masterRating).toBe(1516);
      expect(trajDefault.latestProfileMr?.linkedToLatestMatch).toBe(true);

      // Filtered /api/trajectory (control=modern) excludes BAT_2 (classic), so it falls back
      // to SQL for newestMatchForSnap and still reports linkedToLatestMatch: true.
      db.queryCount = 0;
      const trajFilteredRes = await handleWorkerRequest(
        new Request(
          "https://sf6-stats.example.workers.dev/api/trajectory?char=ryu&phase=14&control=modern",
        ),
        env,
      );
      expect(trajFilteredRes.status).toBe(200);
      expect(db.queryCount).toBe(2);
      const trajFiltered = (await trajFilteredRes.json()) as {
        kpis: { matches: number };
        latestProfileMr: { masterRating: number; linkedToLatestMatch: boolean } | null;
      };
      expect(trajFiltered.kpis.matches).toBe(0);
      expect(trajFiltered.latestProfileMr?.linkedToLatestMatch).toBe(true);
    } finally {
      db.close();
    }
  });
});
