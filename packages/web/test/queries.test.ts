import { describe, expect, test } from "bun:test";
import {
  buildFilterOptionsQueries,
  buildFilterWhereClause,
  buildMatchupMatrixQuery,
  buildMrTrajectoryQuery,
  buildOverviewKpisQuery,
  mapFilterOptionsRows,
  mapMatchupRows,
  mapMrTrajectoryRows,
  mapOverviewKpisRow,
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
});
