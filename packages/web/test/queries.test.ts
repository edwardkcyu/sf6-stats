import { describe, expect, test } from "bun:test";
import {
  buildFilterOptionsQueries,
  buildFilterWhereClause,
  buildFilterWhereClauseWithoutControl,
  buildFt2AdaptationQuery,
  buildMatchupMatrixQuery,
  buildMrTrajectoryQuery,
  buildOverviewKpisQuery,
  buildRivalsQuery,
  buildRoundFinishesQuery,
  buildSessionStaminaQuery,
  buildSideAuditQuery,
  mapFilterOptionsRows,
  mapFt2AdaptationRow,
  mapMatchupRows,
  mapMrTrajectoryRows,
  mapOverviewKpisRow,
  mapRivalRows,
  mapRoundFinishesRow,
  mapSessionStaminaRows,
  mapSideAuditRows,
  parseDateRangeToEpochSeconds,
} from "../src/db/queries";
import type { DashboardFilters } from "../src/types";

const BASE_FILTERS: DashboardFilters = {
  charId: "ryu",
  phaseId: 14,
  patchVersion: "4.02",
  oppControlType: "modern",
  dateFrom: "2026-11-25",
  dateTo: "2026-11-30",
};

describe("parseDateRangeToEpochSeconds", () => {
  test("parses valid YYYY-MM-DD bounds in UTC and rejects invalid dates", () => {
    const valid = parseDateRangeToEpochSeconds("2026-11-25", "2026-11-30");
    expect(valid.fromSec).toBe(Math.floor(Date.UTC(2026, 10, 25, 0, 0, 0) / 1000));
    expect(valid.toSec).toBe(Math.floor(Date.UTC(2026, 10, 30, 23, 59, 59) / 1000));

    const invalid = parseDateRangeToEpochSeconds("2026-02-31", "not-a-date");
    expect(invalid).toEqual({ fromSec: null, toSec: null });
  });
});

describe("buildFilterWhereClause & SQL builders", () => {
  test("uses positional ? placeholders for all active filters", () => {
    const { whereSql, params } = buildFilterWhereClause(BASE_FILTERS);
    expect(whereSql).toBe(
      "WHERE my_char_id = ? AND phase_id = ? AND patch_version = ? AND opp_control_type = ? AND played_at >= ? AND played_at <= ?",
    );
    expect(params).toEqual([
      "ryu",
      14,
      "4.02",
      "modern",
      Math.floor(Date.UTC(2026, 10, 25, 0, 0, 0) / 1000),
      Math.floor(Date.UTC(2026, 10, 30, 23, 59, 59) / 1000),
    ]);
  });

  test("returns empty WHERE clause when all filters are set to all/empty", () => {
    const { whereSql, params } = buildFilterWhereClause({
      charId: "all",
      phaseId: "all",
      patchVersion: "all",
      oppControlType: "all",
      dateFrom: "",
      dateTo: "",
    });
    expect(whereSql).toBe("");
    expect(params).toEqual([]);
  });

  test("builds parameterized KPI, trajectory, matchup, and options queries", () => {
    const kpiQ = buildOverviewKpisQuery(BASE_FILTERS);
    expect(kpiQ.sql).toContain("ARG_MAX(COALESCE(my_mr_after, my_mr_before)");
    expect(kpiQ.params).toHaveLength(6);

    const trajQ = buildMrTrajectoryQuery(BASE_FILTERS);
    expect(trajQ.sql).toContain("rating_type = 'MR'");
    expect(trajQ.sql).toContain("ORDER BY played_at ASC, replay_id ASC");
    expect(trajQ.params).toHaveLength(6);

    const muQ = buildMatchupMatrixQuery(BASE_FILTERS);
    expect(muQ.sql).toContain("GROUP BY opp_char_id, opp_control_type");
    expect(muQ.params).toHaveLength(6);

    const optQ = buildFilterOptionsQueries();
    expect(optQ.phasesSql).toContain("ORDER BY phase_id DESC");
    expect(optQ.charactersSql).toContain("GROUP BY my_char_id");
  });
});

describe("DuckDB row mappers", () => {
  test("coerces BigInt and nullable fields cleanly", () => {
    const kpis = mapOverviewKpisRow({
      matches: 100n,
      wins: 35n,
      losses: 65n,
      draws: 0n,
      completed_sets: 40n,
      sets_won: 11n,
      current_mr: 1252,
      current_rank_code: 36,
      peak_mr: 1322,
      low_mr: 1239,
      net_mr: -14n,
      lp_matches: 0n,
    });
    expect(kpis).toEqual({
      matches: 100,
      wins: 35,
      losses: 65,
      draws: 0,
      winRatePct: 35,
      completedSets: 40,
      setsWon: 11,
      setWinRatePct: 27.5,
      currentMr: 1252,
      currentRankCode: 36,
      peakMr: 1322,
      lowMr: 1239,
      netMr: -14,
      lpMatches: 0,
    });

    const opts = mapFilterOptionsRows({
      phaseRows: [{ phase_id: 14, phase_name: "Phase 14", season: 4, patch_version: "4.02" }],
      characterRows: [{ my_char_id: "ryu", games: 100n }],
      boundsRow: { min_played_at: 1795591272, max_played_at: 1796029900 },
    });
    expect(opts.phases).toHaveLength(1);
    expect(opts.patches).toEqual(["4.02"]);
    expect(opts.characters).toEqual(["ryu"]);

    const traj = mapMrTrajectoryRows([
      {
        replay_id: "R1",
        played_at: 1795591272,
        phase_id: 14,
        phase_name: "Phase 14",
        patch_version: "4.02",
        my_char_id: "ryu",
        mr: 1266,
        mr_before: 1272,
        mr_delta: -6,
        result: 0,
        opp_char_id: "ken",
        opp_control_type: "classic",
        opp_mr: 1280,
        set_outcome: "LOSS",
      },
    ]);
    expect(traj[0]!.mr).toBe(1266);
    expect(traj[0]!.myCharId).toBe("ryu");
    expect(traj[0]!.mrDelta).toBe(-6);

    const matchups = mapMatchupRows([
      {
        opp_char_id: "akuma",
        opp_control_type: "classic",
        games: 9n,
        wins: 8n,
        losses: 1n,
        draws: 0n,
        completed_sets: 3n,
        sets_won: 3n,
        net_mr: 59n,
        elo_samples: 9n,
        elo_edge: 0.4184,
      },
    ]);
    expect(matchups[0]).toEqual({
      oppCharId: "akuma",
      oppControlType: "classic",
      games: 9,
      wins: 8,
      losses: 1,
      draws: 0,
      winRatePct: 88.9,
      completedSets: 3,
      setsWon: 3,
      setsLost: 0,
      setWinRatePct: 100,
      netMr: 59,
      eloEdgePct: 41.8,
      eloSamples: 9,
    });
  });

  test("builds and maps FT2 adaptation, side audit, round finishes, stamina, and rivals", () => {
    const noCtrl = buildFilterWhereClauseWithoutControl(BASE_FILTERS);
    expect(noCtrl.whereSql).toBe(
      "WHERE my_char_id = ? AND phase_id = ? AND patch_version = ? AND played_at >= ? AND played_at <= ?",
    );
    expect(noCtrl.params).toHaveLength(5);

    const ft2Q = buildFt2AdaptationQuery(BASE_FILTERS);
    expect(ft2Q.sql).toContain("WITH per_set AS");
    expect(ft2Q.params).toHaveLength(6);

    const ft2Mapped = mapFt2AdaptationRow({
      completed_wins: 15n,
      completed_losses: 41n,
      one_and_done_wins: 1n,
      one_and_done_losses: 4n,
      set_draws: 1n,
      g1_games: 62n,
      g1_wins: 23n,
      g1_losses: 39n,
      g2_after_win_games: 22n,
      g2_after_win_wins: 9n,
      g2_after_win_losses: 13n,
      g2_after_loss_games: 35n,
      g2_after_loss_wins: 8n,
      g2_after_loss_losses: 27n,
      g3_games: 20n,
      g3_wins: 6n,
      g3_losses: 14n,
    });
    expect(ft2Mapped.completedWins).toBe(15);
    expect(ft2Mapped.g1.winRatePct).toBe(37.1);
    expect(ft2Mapped.g2AfterLoss.winRatePct).toBe(22.9);

    const sideQ = buildSideAuditQuery(BASE_FILTERS);
    expect(sideQ.sql).toContain("GROUP BY COALESCE(my_side, 0)");
    expect(sideQ.params).toHaveLength(6);

    const sideMapped = mapSideAuditRows([
      {
        side: 1,
        games: 75n,
        wins: 21n,
        losses: 54n,
        draws: 0n,
        rounds_won: 66n,
        rounds_lost: 119n,
        sa3_ca_finishes: 6n,
        net_mr: -40n,
      },
      {
        side: 2,
        games: 64n,
        wins: 25n,
        losses: 39n,
        draws: 0n,
        rounds_won: 63n,
        rounds_lost: 93n,
        sa3_ca_finishes: 8n,
        net_mr: -14n,
      },
      { side: 0, games: 2n },
    ]);
    expect(sideMapped.side1.winRatePct).toBe(28);
    expect(sideMapped.side2.sa3CaRatePct).toBe(12.7);
    expect(sideMapped.unknownSideGames).toBe(2);
    expect(sideMapped.winRateGapPct).toBe(-11.1);

    const finQ = buildRoundFinishesQuery(BASE_FILTERS);
    expect(finQ.sql).toContain('"W:SA3"');
    expect(finQ.params).toHaveLength(6);

    const finMapped = mapRoundFinishesRow({
      matches_with_finishes: 10n,
      w_ko: 8n,
      w_od: 2n,
      w_sa1: 1n,
      w_sa2: 0n,
      w_sa3: 3n,
      w_ca: 1n,
      w_p: 1n,
      w_to: 0n,
      w_chip: 0n,
      l_ko: 10n,
      l_od: 3n,
      l_sa1: 1n,
      l_sa2: 0n,
      l_sa3: 2n,
      l_ca: 0n,
      l_p: 2n,
      l_to: 0n,
      l_chip: 0n,
      draw_rounds: 0n,
    });
    expect(finMapped.totalWonRounds).toBe(16);
    expect(finMapped.sa3CaWonRatePct).toBe(25);
    expect(finMapped.meteredWonRatePct).toBe(43.8);

    const stamAllQ = buildSessionStaminaQuery({ ...BASE_FILTERS, oppControlType: "all" });
    expect(stamAllQ.sql).not.toContain("WHERE opp_control_type");
    expect(stamAllQ.sql).toContain("WHERE played_at >= ? AND played_at <= ?");
    expect(stamAllQ.params).toHaveLength(5);
    const stamModQ = buildSessionStaminaQuery(BASE_FILTERS);
    expect(stamModQ.sql).toContain("WHERE opp_control_type = ? AND played_at >= ? AND played_at <= ?");
    expect(stamModQ.params).toHaveLength(6);

    const stamMapped = mapSessionStaminaRows([
      {
        row_kind: "bucket",
        bucket_key: "1-10",
        games: 20n,
        wins: 12n,
        losses: 8n,
        draws: 0n,
        sessions_count: 2n,
        net_mr: 32n,
        avg_mr_delta: 1.6,
      },
      {
        row_kind: "tilt_after3",
        bucket_key: "",
        games: 4n,
        wins: 1n,
        losses: 3n,
        draws: 0n,
        net_mr: -16n,
        avg_mr_delta: -4,
      },
      {
        row_kind: "summary",
        bucket_key: "",
        games: 20n,
        sessions_count: 2n,
        max_game_num: 12n,
      },
    ]);
    expect(stamMapped.buckets).toHaveLength(4);
    expect(stamMapped.buckets[0]!.winRatePct).toBe(60);
    expect(stamMapped.buckets[3]!.games).toBe(0);
    expect(stamMapped.after3Losses.winRatePct).toBe(25);
    expect(stamMapped.avgMatchesPerSession).toBe(10);
    expect(stamMapped.longestSessionGames).toBe(12);

    const rivalsQ = buildRivalsQuery(BASE_FILTERS, 100);
    expect(rivalsQ.sql).toContain("filtered_opps AS (");
    expect(rivalsQ.params).toEqual([...buildFilterWhereClause(BASE_FILTERS).params, 100, "ryu"]);

    const rivalsSearchQ = buildRivalsQuery(BASE_FILTERS, 250, "Chun-Li");
    expect(rivalsSearchQ.sql).toContain("grouped_opps AS");
    expect(rivalsSearchQ.sql).toContain("alias_matched");
    expect(rivalsSearchQ.sql).toContain("primary_char_id IN (?)");
    expect(rivalsSearchQ.params).toEqual([
      "chun-li",
      ...buildFilterWhereClause(BASE_FILTERS).params,
      "chun-li",
      "chun-li",
      "chun-li",
      "chun-li",
      "chunli",
      250,
      "ryu",
    ]);

    const rivalMapped = mapRivalRows([
      {
        opp_cfn_id: 2337181302,
        latest_name: "kuroikenshi420",
        alias_count: 2n,
        primary_char_id: "sagat",
        primary_control_type: "classic",
        games: 6n,
        wins: 4n,
        losses: 2n,
        draws: 0n,
        completed_sets: 2n,
        sets_won: 2n,
        net_mr: 18n,
        last_opp_mr: 1281,
        first_seen_at: 1795591272,
        last_seen_at: 1796029900,
        life_games: 10n,
        life_wins: 6n,
        life_losses: 4n,
        life_draws: 0n,
        life_net_mr: 24n,
      },
    ]);
    expect(rivalMapped[0]!.cfnId).toBe(2337181302);
    expect(rivalMapped[0]!.aliasCount).toBe(2);
    expect(rivalMapped[0]!.setWinRatePct).toBe(100);
    expect(rivalMapped[0]!.lifeWinRatePct).toBe(60);
  });
});
