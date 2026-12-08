import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import type * as DuckDbModule from "@duckdb/duckdb-wasm/blocking";
import {
  buildFt2AdaptationQuery,
  buildGameHistoryPageQuery,
  buildGameHistorySummaryQuery,
  buildMatchupMatrixQuery,
  buildMrTrajectoryQuery,
  buildOverviewKpisQuery,
  buildRivalsQuery,
  buildRoundFinishesQuery,
  buildSessionStaminaQuery,
  buildSideAuditQuery,
  mapFt2AdaptationRow,
  mapGameHistoryPageRows,
  mapGameHistorySummaryRow,
  mapMatchupRows,
  mapMrTrajectoryRows,
  mapOverviewKpisRow,
  mapRivalRows,
  mapRoundFinishesRow,
  mapSessionStaminaRows,
  mapSideAuditRows,
} from "../src/db/queries";
import type { DashboardFilters } from "../src/types";

let duckdb: typeof DuckDbModule;
let db: DuckDbModule.DuckDBBindings;
let conn: DuckDbModule.DuckDBConnection;
let originalHome: string | undefined;

function queryDuckDb(
  sql: string,
  params: ReadonlyArray<string | number> = [],
): Array<Record<string, unknown>> {
  const stmt = conn.prepare(sql);
  try {
    const table = stmt.query(...params);
    return table.toArray().map((row) => row.toJSON() as Record<string, unknown>);
  } finally {
    stmt.close();
  }
}

beforeAll(async () => {
  originalHome = process.env.HOME;
  process.env.HOME = tmpdir();
  duckdb = await import("@duckdb/duckdb-wasm/blocking");

  const pkgJsonPath = Bun.fileURLToPath(import.meta.resolve("@duckdb/duckdb-wasm/package.json"));
  const distDir = resolve(dirname(pkgJsonPath), "dist");
  const bundles: DuckDbModule.DuckDBBundles = {
    mvp: {
      mainModule: resolve(distDir, "duckdb-mvp.wasm"),
      mainWorker: resolve(distDir, "duckdb-node-mvp.worker.cjs"),
    },
    eh: {
      mainModule: resolve(distDir, "duckdb-eh.wasm"),
      mainWorker: resolve(distDir, "duckdb-node-eh.worker.cjs"),
    },
  };

  db = await duckdb.createDuckDB(bundles, new duckdb.VoidLogger(), duckdb.NODE_RUNTIME);
  await db.instantiate(() => {});
  conn = db.connect();
});

afterAll(() => {
  conn?.close();
  if (originalHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = originalHome;
  }
});

describe("DuckDB-WASM query correctness on 36-column matches schema", () => {
  const filters: DashboardFilters = {
    charId: "ryu",
    phaseId: 14,
    patchVersion: "all",
    oppControlType: "all",
    dateFrom: "",
    dateTo: "",
  };

  test("executes all 8 dashboard queries accurately against seeded rows", () => {
    conn.query(`
      CREATE OR REPLACE TABLE matches (
        replay_id VARCHAR,
        played_at BIGINT,
        phase_id INTEGER,
        season INTEGER,
        phase_name VARCHAR,
        patch_version VARCHAR,
        session_id VARCHAR,
        set_id VARCHAR,
        game_in_set INTEGER,
        set_outcome VARCHAR,
        my_cfn_id BIGINT,
        my_char_id VARCHAR,
        my_control_type VARCHAR,
        my_side INTEGER,
        result INTEGER,
        rounds_won INTEGER,
        rounds_lost INTEGER,
        round_finishes VARCHAR,
        rating_type VARCHAR,
        my_mr_before INTEGER,
        my_mr_after INTEGER,
        mr_delta INTEGER,
        my_lp_before INTEGER,
        my_lp_after INTEGER,
        lp_delta INTEGER,
        my_rank_code INTEGER,
        opp_cfn_id BIGINT,
        opp_name_snapshot VARCHAR,
        opp_latest_name VARCHAR,
        opp_char_id VARCHAR,
        opp_control_type VARCHAR,
        opp_mr INTEGER,
        opp_lp INTEGER,
        opp_rank_code INTEGER,
        raw_source VARCHAR,
        ingested_at BIGINT
      );

      INSERT INTO matches VALUES
        -- Session 1 (Phase 14): 5 games -> 1 FT2 win (L, W, W) vs Rival 9001, then 2 losses (1-and-done + start of 3-loss streak)
        ('R1', 1796000000, 14, 4, 'Phase 14', '4.02', 'sess_1', 'set_1', 1, 'WIN', 1155748759, 'ryu', 'classic', 1, 0, 1, 2, '["W:KO","L:SA3","L:KO"]', 'MR', 1500, 1492, -8, 30000, 30040, 40, 36, 9001, 'OldRivalName', 'NewRivalName', 'ken', 'classic', 1510, 40000, 36, 'buckler-ext', 1796001000),
        ('R2', 1796000200, 14, 4, 'Phase 14', '4.02', 'sess_1', 'set_1', 2, 'WIN', 1155748759, 'ryu', 'classic', 1, 1, 2, 0, '["W:OD","W:SA3"]', 'MR', 1492, 1501, 9, 30040, 30290, 250, 36, 9001, 'NewRivalName', 'NewRivalName', 'ken', 'classic', 1502, 40040, 36, 'buckler-ext', 1796001000),
        ('R3', 1796000400, 14, 4, 'Phase 14', '4.02', 'sess_1', 'set_1', 3, 'WIN', 1155748759, 'ryu', 'classic', 2, 1, 2, 1, '["L:KO","W:P","W:CA"]', 'MR', 1501, 1510, 9, 30290, 30540, 250, 36, 9001, 'NewRivalName', 'NewRivalName', 'ken', 'classic', 1493, 40080, 36, 'buckler-ext', 1796001000),
        ('R4', 1796000600, 14, 4, 'Phase 14', '4.02', 'sess_1', 'set_2', 1, 'LOSS', 1155748759, 'ryu', 'classic', 2, 0, 0, 2, '["L:KO","L:OD"]', 'MR', 1510, 1502, -8, 30540, 30580, 40, 36, 9002, 'ModernLuke', 'ModernLuke', 'luke', 'modern', 1520, 41000, 36, 'buckler-ext', 1796001000),
        ('R5', 1796000800, 14, 4, 'Phase 14', '4.02', 'sess_1', 'set_2', 2, 'LOSS', 1155748759, 'ryu', 'classic', 2, 0, 0, 2, '["L:KO","L:KO"]', 'MR', 1502, 1494, -8, 30580, 30620, 40, 36, 9002, 'ModernLuke', 'ModernLuke', 'luke', 'modern', 1528, 41050, 36, 'buckler-ext', 1796001000),
        -- Phase 13 historical match vs Rival 9001 (should count in Rival lifetime H2H, excluded from Phase 14)
        ('R0', 1785000000, 13, 4, 'Phase 13', '3.05', 'sess_0', 'set_0', 1, 'ONE_AND_DONE_WIN', 1155748759, 'ryu', 'classic', 1, 1, 2, 0, '["W:KO","W:KO"]', 'MR', 1480, 1488, 8, 29000, 29250, 250, 36, 9001, 'OldRivalName', 'NewRivalName', 'ken', 'classic', 1490, 39000, 36, 'buckler-ext', 1785001000);
    `);

    const kpiQ = buildOverviewKpisQuery(filters);
    const kpis = mapOverviewKpisRow(queryDuckDb(kpiQ.sql, kpiQ.params)[0]);
    expect(kpis.matches).toBe(5);
    expect(kpis.wins).toBe(2);
    expect(kpis.losses).toBe(3);
    expect(kpis.netMr).toBe(-6);

    const trajQ = buildMrTrajectoryQuery(filters);
    const traj = mapMrTrajectoryRows(queryDuckDb(trajQ.sql, trajQ.params));
    expect(traj).toHaveLength(5);

    const muQ = buildMatchupMatrixQuery(filters);
    const matchups = mapMatchupRows(queryDuckDb(muQ.sql, muQ.params));
    expect(matchups).toHaveLength(2);

    const ft2Q = buildFt2AdaptationQuery(filters);
    const ft2 = mapFt2AdaptationRow(queryDuckDb(ft2Q.sql, ft2Q.params)[0]);
    expect(ft2.completedWins).toBe(1);
    expect(ft2.completedLosses).toBe(1);
    expect(ft2.g1).toEqual({ games: 2, wins: 0, losses: 2, winRatePct: 0 });
    expect(ft2.g2AfterLoss).toEqual({ games: 2, wins: 1, losses: 1, winRatePct: 50 });
    expect(ft2.g3Clutch).toEqual({ games: 1, wins: 1, losses: 0, winRatePct: 100 });

    const sideQ = buildSideAuditQuery(filters);
    const side = mapSideAuditRows(queryDuckDb(sideQ.sql, sideQ.params));
    expect(side.side1.games).toBe(2);
    expect(side.side1.sa3CaFinishes).toBe(1);
    expect(side.side2.games).toBe(3);
    expect(side.side2.sa3CaFinishes).toBe(1);

    const finQ = buildRoundFinishesQuery(filters);
    const finishes = mapRoundFinishesRow(queryDuckDb(finQ.sql, finQ.params)[0]);
    expect(finishes.matchesWithFinishes).toBe(5);
    expect(finishes.totalWonRounds).toBe(5);
    expect(finishes.totalLostRounds).toBe(7);
    expect(finishes.sa3Won).toBe(1);
    expect(finishes.caWon).toBe(1);

    const stamQ = buildSessionStaminaQuery(filters);
    const stamina = mapSessionStaminaRows(queryDuckDb(stamQ.sql, stamQ.params));
    expect(stamina.totalSessions).toBe(1);
    expect(stamina.totalGames).toBe(5);
    expect(stamina.longestSessionGames).toBe(5);
    expect(stamina.buckets[0]!.wins).toBe(2);

    const rivalsQ = buildRivalsQuery(filters);
    const rivals = mapRivalRows(queryDuckDb(rivalsQ.sql, rivalsQ.params));
    const rival9001 = rivals.find((r) => r.cfnId === 9001);
    expect(rival9001).toBeDefined();
    expect(rival9001!.latestName).toBe("NewRivalName");
    expect(rival9001!.aliasCount).toBe(2);
    expect(rival9001!.games).toBe(3);
    expect(rival9001!.lifeGames).toBe(4);
    expect(rival9001!.lifeNetMr).toBe(18);
  });

  test("preserves midnight-crossing session history before applying dateFrom/dateTo filters", () => {
    conn.query(`
      CREATE OR REPLACE TABLE matches (
        replay_id VARCHAR,
        played_at BIGINT,
        phase_id INTEGER,
        season INTEGER,
        phase_name VARCHAR,
        patch_version VARCHAR,
        session_id VARCHAR,
        set_id VARCHAR,
        game_in_set INTEGER,
        set_outcome VARCHAR,
        my_cfn_id BIGINT,
        my_char_id VARCHAR,
        my_control_type VARCHAR,
        my_side INTEGER,
        result INTEGER,
        rounds_won INTEGER,
        rounds_lost INTEGER,
        round_finishes VARCHAR,
        rating_type VARCHAR,
        my_mr_before INTEGER,
        my_mr_after INTEGER,
        mr_delta INTEGER,
        my_lp_before INTEGER,
        my_lp_after INTEGER,
        lp_delta INTEGER,
        my_rank_code INTEGER,
        opp_cfn_id BIGINT,
        opp_name_snapshot VARCHAR,
        opp_latest_name VARCHAR,
        opp_char_id VARCHAR,
        opp_control_type VARCHAR,
        opp_mr INTEGER,
        opp_lp INTEGER,
        opp_rank_code INTEGER,
        raw_source VARCHAR,
        ingested_at BIGINT
      );

      INSERT INTO matches VALUES
        ('M1', 1796082900, 14, 4, 'Phase 14', '4.02', 'sess_mid', 's_m1', 1, 'LOSS', 1155748759, 'ryu', 'classic', 1, 0, 0, 2, '["L:KO","L:KO"]', 'MR', 1500, 1492, -8, 30000, 30040, 40, 36, 9010, 'OppA', 'OppA', 'ken', 'classic', 1500, 40000, 36, 'buckler-ext', 1796084000),
        ('M2', 1796083020, 14, 4, 'Phase 14', '4.02', 'sess_mid', 's_m1', 2, 'LOSS', 1155748759, 'ryu', 'classic', 1, 0, 0, 2, '["L:KO","L:KO"]', 'MR', 1492, 1484, -8, 30040, 30080, 40, 36, 9010, 'OppA', 'OppA', 'ken', 'classic', 1508, 40040, 36, 'buckler-ext', 1796084000),
        ('M3', 1796083140, 14, 4, 'Phase 14', '4.02', 'sess_mid', 's_m2', 1, 'ONE_AND_DONE_LOSS', 1155748759, 'ryu', 'classic', 2, 0, 0, 2, '["L:KO","L:KO"]', 'MR', 1484, 1476, -8, 30080, 30120, 40, 36, 9011, 'OppB', 'OppB', 'luke', 'classic', 1510, 40100, 36, 'buckler-ext', 1796084000),
        ('M4', 1796083320, 14, 4, 'Phase 14', '4.02', 'sess_mid', 's_m3', 1, 'ONE_AND_DONE_WIN', 1155748759, 'ryu', 'classic', 2, 1, 2, 0, '["W:KO","W:KO"]', 'MR', 1476, 1485, 9, 30120, 30370, 250, 36, 9012, 'OppC', 'OppC', 'cammy', 'modern', 1505, 40200, 36, 'buckler-ext', 1796084000);
    `);

    // 1796083200 = 2026-12-01T00:00:00Z; M1..M3 are 2026-11-30T23:55..23:59Z, M4 is 2026-12-01T00:02Z.
    const day2Filters: DashboardFilters = {
      ...filters,
      dateFrom: "2026-12-01",
      dateTo: "2026-12-01",
    };

    const stamQ = buildSessionStaminaQuery(day2Filters);
    const stamina = mapSessionStaminaRows(queryDuckDb(stamQ.sql, stamQ.params));
    expect(stamina.totalGames).toBe(1);
    expect(stamina.longestSessionGames).toBe(4);
    expect(stamina.after3Losses).toEqual({
      games: 1,
      wins: 1,
      losses: 0,
      draws: 0,
      winRatePct: 100,
      netMr: 9,
      avgMrDelta: 9,
    });
    expect(stamina.baseline.games).toBe(0);
  });

  test("executes Game History summary and paginated queries with edge cases", () => {
    conn.query(`
      CREATE OR REPLACE TABLE matches (
        replay_id VARCHAR,
        played_at BIGINT,
        phase_id INTEGER,
        season INTEGER,
        phase_name VARCHAR,
        patch_version VARCHAR,
        session_id VARCHAR,
        set_id VARCHAR,
        game_in_set INTEGER,
        set_outcome VARCHAR,
        my_cfn_id BIGINT,
        my_char_id VARCHAR,
        my_control_type VARCHAR,
        my_side INTEGER,
        result INTEGER,
        rounds_won INTEGER,
        rounds_lost INTEGER,
        round_finishes VARCHAR,
        rating_type VARCHAR,
        my_mr_before INTEGER,
        my_mr_after INTEGER,
        mr_delta INTEGER,
        my_lp_before INTEGER,
        my_lp_after INTEGER,
        lp_delta INTEGER,
        my_rank_code INTEGER,
        opp_cfn_id BIGINT,
        opp_name_snapshot VARCHAR,
        opp_latest_name VARCHAR,
        opp_char_id VARCHAR,
        opp_control_type VARCHAR,
        opp_mr INTEGER,
        opp_lp INTEGER,
        opp_rank_code INTEGER,
        raw_source VARCHAR,
        ingested_at BIGINT
      );
    `);

    const insertRows: string[] = [];
    // Seed 24 baseline matches in Phase 14 (sess_bulk) vs unique opponents
    for (let i = 1; i <= 24; i++) {
      const ts = 1796000000 + i * 100;
      const result = i % 2 === 0 ? 1 : 0;
      const mrBefore = 1500;
      const mrAfter = result === 1 ? 1508 : 1492;
      const mrDelta = result === 1 ? 8 : -8;
      insertRows.push(
        `('R_BULK_${i}', ${ts}, 14, 4, 'Phase 14', '4.02', 'sess_bulk', 'set_bulk_${i}', 1, '${result === 1 ? "ONE_AND_DONE_WIN" : "ONE_AND_DONE_LOSS"}', 1155748759, 'ryu', 'classic', 1, ${result}, ${result === 1 ? 2 : 0}, ${result === 1 ? 0 : 2}, '["W:KO","W:KO"]', 'MR', ${mrBefore}, ${mrAfter}, ${mrDelta}, 30000, 30050, 50, 36, ${8000 + i}, 'Bulk_${i}', 'Bulk_${i}', 'guile', 'classic', 1500, 40000, 36, 'buckler-ext', 1796009000)`,
      );
    }

    // Add 3 special Phase 14 matches in sess_special (total 27 Ryu Phase 14 matches):
    // - R_LP: LP match vs Rival 9001 (Chun-Li) with old alias
    // - R_DRAW: Draw vs Rival 9001 (Chun-Li) with new alias
    // - R_TAIL: Unsettled tail match (my_mr_after = NULL, mr_delta = NULL) vs Rival 9002
    insertRows.push(
      `('R_LP', 1796010000, 14, 4, 'Phase 14', '4.02', 'sess_special', 'set_sp_1', 1, 'ONE_AND_DONE_WIN', 1155748759, 'ryu', 'classic', 1, 1, 2, 0, '["W:KO","W:SA3"]', 'LP', NULL, NULL, NULL, 24500, 24550, 50, 35, 9001, 'OldAlias', 'NewAlias', 'chunli', 'classic', NULL, 24400, 35, 'buckler-ext', 1796019000)`,
      `('R_DRAW', 1796010200, 14, 4, 'Phase 14', '4.02', 'sess_special', 'set_sp_2', 1, 'DRAW', 1155748759, 'ryu', 'classic', 2, 2, 1, 1, '["W:KO","L:KO","D:DRAW"]', 'MR', 1500, 1500, 0, 30000, 30000, 0, 36, 9001, 'NewAlias', 'NewAlias', 'chunli', 'classic', 1510, 40000, 36, 'buckler-ext', 1796019000)`,
      `('R_TAIL', 1796010400, 14, 4, 'Phase 14', '4.02', 'sess_special', 'set_sp_3', 1, 'ONE_AND_DONE_WIN', 1155748759, 'ryu', 'classic', 2, 1, 2, 1, '["L:KO","W:OD","W:CA"]', 'MR', 1500, NULL, NULL, 30000, 30250, 250, 36, 9002, 'TailOpp', 'TailOpp', 'ken', 'modern', 1525, 41000, 36, 'buckler-ext', 1796019000)`,
      // Phase 13 Ryu match vs Rival 9001 (must count toward Ryu lifetime H2H)
      `('R_P13_RYU', 1785000000, 13, 4, 'Phase 13', '3.05', 'sess_p13', 'set_p13_1', 1, 'ONE_AND_DONE_WIN', 1155748759, 'ryu', 'classic', 1, 1, 2, 0, '["W:KO","W:KO"]', 'MR', 1490, 1499, 9, 29000, 29250, 250, 36, 9001, 'OldAlias', 'NewAlias', 'chunli', 'classic', 1505, 39000, 36, 'buckler-ext', 1785001000)`,
      // Phase 14 Ken match vs Rival 9001 (must be excluded when charId = 'ryu')
      `('R_P14_KEN', 1796010500, 14, 4, 'Phase 14', '4.02', 'sess_ken', 'set_ken_1', 1, 'ONE_AND_DONE_LOSS', 1155748759, 'ken', 'classic', 1, 0, 0, 2, '["L:KO","L:KO"]', 'MR', 1400, 1392, -8, 25000, 25040, 40, 36, 9001, 'NewAlias', 'NewAlias', 'chunli', 'classic', 1410, 38000, 36, 'buckler-ext', 1796019000)`,
    );

    conn.query(`INSERT INTO matches VALUES ${insertRows.join(",")}`);

    const baseOpts = {
      searchQuery: "",
      resultFilter: "all" as const,
      rivalCfnId: null,
      recurringOnly: false,
    };

    // 1. Summary & multi-page pagination (27 matches -> page 1 = 25, page 2 = 2)
    const sumQ = buildGameHistorySummaryQuery(filters, baseOpts);
    const sum = mapGameHistorySummaryRow(queryDuckDb(sumQ.sql, sumQ.params)[0]);
    expect(sum.totalMatches).toBe(27);
    expect(sum.wins).toBe(14);
    expect(sum.losses).toBe(12);
    expect(sum.draws).toBe(1);
    expect(sum.netMr).toBe(0);
    expect(sum.pinnedRival).toBeNull();

    const p1Q = buildGameHistoryPageQuery(filters, {
      ...baseOpts,
      sortKey: "playedAt",
      sortDirection: "descending",
      page: 1,
      pageSize: 25,
    });
    const p1 = mapGameHistoryPageRows(queryDuckDb(p1Q.sql, p1Q.params));
    expect(p1.rows).toHaveLength(25);
    expect(p1.rows[0]!.replayId).toBe("R_TAIL");
    expect(p1.rows[0]!.myMrAfter).toBeNull();
    expect(p1.rows[0]!.mrDelta).toBeNull();
    expect(p1.rows[1]!.replayId).toBe("R_DRAW");
    expect(p1.rows[1]!.oppLifeGames).toBe(3); // R_LP + R_DRAW + R_P13_RYU (excludes R_P14_KEN)
    expect(p1.rows[1]!.oppAliasCount).toBe(2); // OldAlias + NewAlias
    expect(p1.rows[2]!.replayId).toBe("R_LP");
    expect(p1.rows[2]!.ratingType).toBe("LP");
    expect(p1.rows[2]!.lpDelta).toBe(50);
    expect(p1.sessions.sess_special!.games).toBe(3);
    expect(p1.sessions.sess_special!.draws).toBe(1);

    const p2Q = buildGameHistoryPageQuery(filters, {
      ...baseOpts,
      sortKey: "playedAt",
      sortDirection: "descending",
      page: 2,
      pageSize: 25,
    });
    const p2 = mapGameHistoryPageRows(queryDuckDb(p2Q.sql, p2Q.params));
    expect(p2.rows).toHaveLength(2);
    expect(p2.rows.map((r) => r.replayId)).toEqual(["R_BULK_2", "R_BULK_1"]);

    // 2. Search query (character display name expansion + case-insensitive replay_id)
    const chunSumQ = buildGameHistorySummaryQuery(filters, {
      ...baseOpts,
      searchQuery: "Chun-Li",
    });
    expect(mapGameHistorySummaryRow(queryDuckDb(chunSumQ.sql, chunSumQ.params)[0]).totalMatches).toBe(2);

    const replayQ = buildGameHistoryPageQuery(filters, {
      ...baseOpts,
      searchQuery: "r_tail",
      sortKey: "playedAt",
      sortDirection: "descending",
      page: 1,
      pageSize: 25,
    });
    const replayPage = mapGameHistoryPageRows(queryDuckDb(replayQ.sql, replayQ.params));
    expect(replayPage.rows.map((r) => r.replayId)).toEqual(["R_TAIL"]);

    // 3. Result filter & recurringOnly
    const drawSumQ = buildGameHistorySummaryQuery(filters, {
      ...baseOpts,
      resultFilter: "draw",
    });
    expect(mapGameHistorySummaryRow(queryDuckDb(drawSumQ.sql, drawSumQ.params)[0]).draws).toBe(1);

    const recSumQ = buildGameHistorySummaryQuery(filters, {
      ...baseOpts,
      recurringOnly: true,
    });
    const recPageQ = buildGameHistoryPageQuery(filters, {
      ...baseOpts,
      recurringOnly: true,
      sortKey: "playedAt",
      sortDirection: "descending",
      page: 1,
      pageSize: 25,
    });
    const recSum = mapGameHistorySummaryRow(queryDuckDb(recSumQ.sql, recSumQ.params)[0]);
    const recPage = mapGameHistoryPageRows(queryDuckDb(recPageQ.sql, recPageQ.params));
    expect(recSum.totalMatches).toBe(2);
    expect(recPage.rows.map((r) => r.replayId)).toEqual(["R_DRAW", "R_LP"]);

    // 4. Pinned rival (char-scoped lifetime stats, 0-match filter scope, and nonexistent CFN)
    const pinnedQ = buildGameHistorySummaryQuery(
      { ...filters, patchVersion: "9.99" },
      { ...baseOpts, rivalCfnId: 9001 },
    );
    const pinnedSum = mapGameHistorySummaryRow(queryDuckDb(pinnedQ.sql, pinnedQ.params)[0]);
    expect(pinnedSum.totalMatches).toBe(0);
    expect(pinnedSum.pinnedRival).toEqual({
      cfnId: 9001,
      latestName: "NewAlias",
      primaryCharId: "chunli",
      primaryControlType: "classic",
      lifeGames: 3,
      lifeWins: 2,
      lifeLosses: 0,
      lifeDraws: 1,
      lifeNetMr: 9,
    });

    const missingPinnedQ = buildGameHistorySummaryQuery(filters, {
      ...baseOpts,
      rivalCfnId: 99999999,
    });
    expect(mapGameHistorySummaryRow(queryDuckDb(missingPinnedQ.sql, missingPinnedQ.params)[0]).pinnedRival).toBeNull();

    // 5. Sort keys with NULLS LAST (mrDelta DESC puts +8 before 0 and NULL last)
    const mrDeltaQ = buildGameHistoryPageQuery(filters, {
      ...baseOpts,
      sortKey: "mrDelta",
      sortDirection: "descending",
      page: 1,
      pageSize: 50,
    });
    const mrDeltaPage = mapGameHistoryPageRows(queryDuckDb(mrDeltaQ.sql, mrDeltaQ.params));
    expect(mrDeltaPage.rows[0]!.mrDelta).toBe(8);
    expect(mrDeltaPage.rows.at(-1)!.mrDelta).toBeNull();
  });
});

describe("DuckDB-WASM 100k-row query latency (< 200 ms per filter update)", () => {
  test("all 5 new views + overview queries stay under 200 ms at 100,000 rows", () => {
    conn.query(`
      CREATE OR REPLACE TABLE matches AS
      SELECT
        'R' || CAST(i AS VARCHAR) AS replay_id,
        CAST(1722470400 + i * 240 AS BIGINT) AS played_at,
        CAST(5 + (i // 10000) AS INTEGER) AS phase_id,
        CAST(2 + ((i // 10000) // 4) AS INTEGER) AS season,
        'Phase ' || CAST(5 + (i // 10000) AS VARCHAR) AS phase_name,
        '4.0' || CAST((i // 25000) AS VARCHAR) AS patch_version,
        'sess_' || CAST(i // 25 AS VARCHAR) AS session_id,
        'set_' || CAST(i // 2 AS VARCHAR) AS set_id,
        CAST(1 + (i % 3) AS INTEGER) AS game_in_set,
        CASE (i % 5)
          WHEN 0 THEN 'WIN'
          WHEN 1 THEN 'LOSS'
          WHEN 2 THEN 'WIN'
          WHEN 3 THEN 'LOSS'
          ELSE 'ONE_AND_DONE_WIN'
        END AS set_outcome,
        CAST(1155748759 AS BIGINT) AS my_cfn_id,
        'ryu' AS my_char_id,
        'classic' AS my_control_type,
        CAST(1 + (i % 2) AS INTEGER) AS my_side,
        CAST(i % 2 AS INTEGER) AS result,
        CAST(CASE WHEN i % 2 = 1 THEN 2 ELSE 1 END AS INTEGER) AS rounds_won,
        CAST(CASE WHEN i % 2 = 1 THEN 1 ELSE 2 END AS INTEGER) AS rounds_lost,
        CASE (i % 4)
          WHEN 0 THEN '["W:KO","L:OD","W:SA3"]'
          WHEN 1 THEN '["L:KO","L:CA"]'
          WHEN 2 THEN '["W:P","W:OD"]'
          ELSE '["W:SA1","L:CHIP","L:TO"]'
        END AS round_finishes,
        'MR' AS rating_type,
        CAST(1500 + (i % 300) AS INTEGER) AS my_mr_before,
        CAST(1500 + ((i + 8) % 300) AS INTEGER) AS my_mr_after,
        CAST(CASE WHEN i % 2 = 1 THEN 8 ELSE -8 END AS INTEGER) AS mr_delta,
        CAST(30000 AS INTEGER) AS my_lp_before,
        CAST(30050 AS INTEGER) AS my_lp_after,
        CAST(50 AS INTEGER) AS lp_delta,
        CAST(36 AS INTEGER) AS my_rank_code,
        CAST(2000000000 + (CASE WHEN i % 8 = 0 THEN i % 30 ELSE i % 20000 END) AS BIGINT) AS opp_cfn_id,
        'Opp_' || CAST(i % 20000 AS VARCHAR) AS opp_name_snapshot,
        'Opp_' || CAST(i % 20000 AS VARCHAR) AS opp_latest_name,
        CASE (i % 10)
          WHEN 0 THEN 'ken' WHEN 1 THEN 'akuma' WHEN 2 THEN 'cammy'
          WHEN 3 THEN 'guile' WHEN 4 THEN 'luke' WHEN 5 THEN 'jp'
          WHEN 6 THEN 'juri' WHEN 7 THEN 'jamie' WHEN 8 THEN 'zangief'
          ELSE 'ryu'
        END AS opp_char_id,
        CASE WHEN i % 5 = 0 THEN 'modern' ELSE 'classic' END AS opp_control_type,
        CAST(1520 + (i % 250) AS INTEGER) AS opp_mr,
        CAST(40000 AS INTEGER) AS opp_lp,
        CAST(36 AS INTEGER) AS opp_rank_code,
        'buckler-ext' AS raw_source,
        CAST(1796000000 AS BIGINT) AS ingested_at
      FROM range(100000) t(i);
    `);

    const allPhasesFilters: DashboardFilters = {
      charId: "ryu",
      phaseId: "all",
      patchVersion: "all",
      oppControlType: "all",
      dateFrom: "",
      dateTo: "",
    };

    const queries = [
      buildOverviewKpisQuery(allPhasesFilters),
      buildFt2AdaptationQuery(allPhasesFilters),
      buildSideAuditQuery(allPhasesFilters),
      buildRoundFinishesQuery(allPhasesFilters),
      buildSessionStaminaQuery(allPhasesFilters),
      buildRivalsQuery(allPhasesFilters, 250),
    ];

    // Warm up prepared statement execution once, then assert every filter query stays < 200 ms
    // (allowing 350 ms on shared 2-vCPU CI runners to avoid noisy-neighbor flakes).
    const maxLatencyMs = process.env.CI ? 350 : 200;
    queryDuckDb(queries[0]!.sql, queries[0]!.params);

    for (const q of queries) {
      const t0 = performance.now();
      const rows = queryDuckDb(q.sql, q.params);
      const elapsedMs = performance.now() - t0;
      expect(rows.length).toBeGreaterThan(0);
      expect(elapsedMs).toBeLessThan(maxLatencyMs);
    }

    // Verify full-dataset rival search reaches opponents ranked beyond the 250-row cap under latency budget
    const searchQ = buildRivalsQuery(allPhasesFilters, 250, "Opp_19999");
    const tSearch0 = performance.now();
    const searchRows = mapRivalRows(queryDuckDb(searchQ.sql, searchQ.params));
    const searchElapsedMs = performance.now() - tSearch0;
    expect(searchRows.some((r) => r.latestName === "Opp_19999")).toBe(true);
    expect(searchElapsedMs).toBeLessThan(maxLatencyMs);

    // Verify 100k-row Game History summary + paginated queries stay under latency budget
    const historyFilterOpts = {
      searchQuery: "",
      resultFilter: "all" as const,
      rivalCfnId: null,
      recurringOnly: false,
    };
    const historyQueries = [
      buildGameHistorySummaryQuery(allPhasesFilters, historyFilterOpts),
      buildGameHistorySummaryQuery(allPhasesFilters, {
        ...historyFilterOpts,
        rivalCfnId: 2000000000,
      }),
      buildGameHistoryPageQuery(allPhasesFilters, {
        ...historyFilterOpts,
        sortKey: "playedAt",
        sortDirection: "descending",
        page: 1,
        pageSize: 25,
      }),
      buildGameHistoryPageQuery(allPhasesFilters, {
        ...historyFilterOpts,
        recurringOnly: true,
        sortKey: "playedAt",
        sortDirection: "descending",
        page: 1,
        pageSize: 25,
      }),
      buildGameHistoryPageQuery(allPhasesFilters, {
        ...historyFilterOpts,
        searchQuery: "Opp_19999",
        sortKey: "playedAt",
        sortDirection: "descending",
        page: 1,
        pageSize: 25,
      }),
    ];

    for (const hq of historyQueries) {
      const t0 = performance.now();
      const rows = queryDuckDb(hq.sql, hq.params);
      const elapsedMs = performance.now() - t0;
      expect(rows.length).toBeGreaterThan(0);
      expect(elapsedMs).toBeLessThan(maxLatencyMs);
    }
  });
});
