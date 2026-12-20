import { describe, expect, test } from "bun:test";
import {
  ArchiveMatchSchema,
  BattleStatsSnapshotSchema,
  DEFAULT_CFN_ID,
  RatingSnapshotSchema,
  computeDailyPerformance,
  computeMatchRatings,
} from "@sf6-stats/shared";
import { handleWorkerRequest } from "../src/index";
import {
  buildLocalSeedDataset,
  buildLocalSeedSql,
  runSeedLocalCli,
} from "../src/scripts/seed-local";
import { createMigratedTestDb } from "./d1-adapter";

const FIXED_NOW_SEC = 1797724800; // 2026-12-20T00:00:00Z (Phase 14)
const SECRET_PATTERN_RE =
  /(gh[opsu]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|BEGIN (OPENSSH|RSA|EC) PRIVATE KEY)/;

describe("local D1 fixture seeder", () => {
  test("generates strictly valid, deterministic, zero-PII synthetic matches and snapshots", () => {
    const datasetA = buildLocalSeedDataset({ nowSec: FIXED_NOW_SEC, timeZone: "UTC" });
    const datasetB = buildLocalSeedDataset({ nowSec: FIXED_NOW_SEC, timeZone: "UTC" });

    expect(datasetA).toEqual(datasetB);
    expect(datasetA.matches.length).toBeGreaterThanOrEqual(36);
    expect(datasetA.snapshots.length).toBe(1);
    expect(datasetA.battleStatsSnapshots.length).toBe(6);

    for (const bs of datasetA.battleStatsSnapshots) {
      expect(() => BattleStatsSnapshotSchema.parse(bs)).not.toThrow();
    }

    for (const match of datasetA.matches) {
      expect(() => ArchiveMatchSchema.parse(match)).not.toThrow();
      expect(match.replay_id.startsWith("SEED_")).toBe(true);
      expect(match.opp_cfn_id).toBeGreaterThanOrEqual(900000000);
      expect(match.opp_cfn_id).toBeLessThanOrEqual(900000099);
      expect(match.opp_name.startsWith("BOT_")).toBe(true);
      expect(match.opp_name).not.toContain("@");
    }

    for (const snapshot of datasetA.snapshots) {
      expect(() => RatingSnapshotSchema.parse(snapshot)).not.toThrow();
    }

    const sql = buildLocalSeedSql({ nowSec: FIXED_NOW_SEC, timeZone: "UTC" });
    expect(SECRET_PATTERN_RE.test(sql)).toBe(false);
    expect(sql).not.toContain("@");
  });

  test("covers phase 13->14 reset, MR+LP, multi-char, rival alias history, Elo tail settlement, and today", () => {
    const dataset = buildLocalSeedDataset({ nowSec: FIXED_NOW_SEC, timeZone: "UTC" });
    const computed = computeMatchRatings(dataset.matches, {
      trackedCfnId: DEFAULT_CFN_ID,
      primaryCharId: "ryu",
      ratingSnapshots: dataset.snapshots,
    });

    // Zero Elo anomalies across the entire synthetic history.
    expect(computed.anomalies).toEqual([]);

    // Phase 13 -> Phase 14 reset boundary: Phase 13 tail MR match remains unsettled (no cross-phase leak).
    const p13TailIdx = dataset.matches.findIndex((m) => m.replay_id === "SEED_P13_MR_04");
    expect(p13TailIdx).toBeGreaterThanOrEqual(0);
    expect(computed.ratings[p13TailIdx]?.myMrAfter).toBeNull();
    expect(computed.ratings[p13TailIdx]?.mrDelta).toBeNull();

    // Both MR and LP rating regimes + multiple player characters (`ryu` and `ken`).
    const regimes = new Set(dataset.matches.map((m) => m.rating_type));
    expect(regimes.has("MR")).toBe(true);
    expect(regimes.has("LP")).toBe(true);
    const myChars = new Set(dataset.matches.map((m) => m.my_char_id));
    expect(myChars.has("ryu")).toBe(true);
    expect(myChars.has("ken")).toBe(true);

    // At least 26 Phase 14 Ryu matches so default pageSize=25 yields >= 2 pages.
    const p14RyuCount = dataset.matches.filter(
      (m) => m.phase_id === 14 && m.my_char_id === "ryu",
    ).length;
    expect(p14RyuCount).toBeGreaterThanOrEqual(26);

    // Recurring rival 900000001 with alias snapshot history.
    const rivalMatches = dataset.matches.filter((m) => m.opp_cfn_id === 900000001);
    expect(rivalMatches.length).toBeGreaterThanOrEqual(6);
    const rivalAliases = new Set(rivalMatches.map((m) => m.opp_name));
    expect(rivalAliases.has("BOT_KEN_ALPHA")).toBe(true);
    expect(rivalAliases.has("BOT_KEN_PRIME")).toBe(true);

    // Tail rating snapshot settles the newest Phase 14 Ryu MR match via the 6-part Elo gate.
    const p14TailIdx = dataset.matches.findIndex((m) => m.replay_id === "SEED_P14_TODAY_05");
    expect(p14TailIdx).toBeGreaterThanOrEqual(0);
    expect(computed.ratings[p14TailIdx]?.myMrAfter).not.toBeNull();
    expect(computed.ratings[p14TailIdx]?.mrDelta).not.toBeNull();
    expect(computed.tailSettlements.some((s) => s.status === "settled")).toBe(true);

    // Daily performance reports `latestDayIsToday === true` with non-null netMr.
    const p14MrPoints = dataset.matches
      .map((m, i) => ({ m, r: computed.ratings[i]! }))
      .filter(({ m }) => m.phase_id === 14 && m.my_char_id === "ryu" && m.rating_type === "MR")
      .map(({ m, r }) => ({
        replayId: m.replay_id,
        playedAt: m.played_at,
        phaseId: m.phase_id,
        myCharId: m.my_char_id,
        mr: r.myMrAfter ?? r.myMrBefore ?? 0,
        mrBefore: r.myMrBefore,
        mrDelta: r.mrDelta,
        result: m.result,
        oppMr: m.opp_mr,
      }));
    const daily = computeDailyPerformance(p14MrPoints, [], {
      timeZone: "UTC",
      nowMs: FIXED_NOW_SEC * 1000,
    });
    expect(daily.latestDayIsToday).toBe(true);
    expect(daily.latestDay?.date).toBe(dataset.todayDate);
    expect(daily.latestDay?.netMr).not.toBeNull();
  });

  test("SQL applies cleanly with 0001/0002 triggers and stays idempotent on repeat runs", async () => {
    const dataset = buildLocalSeedDataset({ nowSec: FIXED_NOW_SEC, timeZone: "UTC" });
    const sqlDay1 = buildLocalSeedSql({ nowSec: FIXED_NOW_SEC, timeZone: "UTC" });
    const sqlDay2 = buildLocalSeedSql({ nowSec: FIXED_NOW_SEC + 86400, timeZone: "UTC" });

    const adapter = createMigratedTestDb();
    try {
      adapter.db.exec(sqlDay1);
      adapter.db.exec(sqlDay1);
      adapter.db.exec(sqlDay2);

      const matchCount = await adapter
        .prepare("SELECT COUNT(*) AS c FROM matches")
        .first<{ c: number }>();
      expect(matchCount?.c).toBe(dataset.matches.length);

      const snapCount = await adapter
        .prepare("SELECT COUNT(*) AS c FROM rating_snapshots")
        .first<{ c: number }>();
      expect(snapCount?.c).toBe(dataset.snapshots.length);

      const battleStatsCount = await adapter
        .prepare("SELECT COUNT(*) AS c FROM battle_stats_snapshots")
        .first<{ c: number }>();
      expect(battleStatsCount?.c).toBe(dataset.battleStatsSnapshots.length);

      const expectedRyu = dataset.matches.filter((m) => m.my_char_id === "ryu").length;
      const expectedKen = dataset.matches.filter((m) => m.my_char_id === "ken").length;
      const ryuStat = await adapter
        .prepare("SELECT games FROM match_char_stats WHERE my_char_id = 'ryu'")
        .first<{ games: number }>();
      const kenStat = await adapter
        .prepare("SELECT games FROM match_char_stats WHERE my_char_id = 'ken'")
        .first<{ games: number }>();
      expect(ryuStat?.games).toBe(expectedRyu);
      expect(kenStat?.games).toBe(expectedKen);

      const expectedP13 = dataset.matches.filter((m) => m.phase_id === 13).length;
      const expectedP14 = dataset.matches.filter((m) => m.phase_id === 14).length;
      const p13Stat = await adapter
        .prepare("SELECT games FROM match_phase_stats WHERE phase_id = 13")
        .first<{ games: number }>();
      const p14Stat = await adapter
        .prepare("SELECT games FROM match_phase_stats WHERE phase_id = 14")
        .first<{ games: number }>();
      expect(p13Stat?.games).toBe(expectedP13);
      expect(p14Stat?.games).toBe(expectedP14);
    } finally {
      adapter.close();
    }
  });

  test("seeded DB serves valid /api/health, /api/trajectory, and /api/history responses", async () => {
    const dataset = buildLocalSeedDataset({ nowSec: FIXED_NOW_SEC, timeZone: "UTC" });
    const sql = buildLocalSeedSql({ nowSec: FIXED_NOW_SEC, timeZone: "UTC" });
    const db = createMigratedTestDb();
    const env = {
      DB: db,
      TRACKED_CFN_ID: String(DEFAULT_CFN_ID),
      PRIMARY_CHAR_ID: "ryu",
    };

    try {
      db.db.exec(sql);

      const healthRes = await handleWorkerRequest(
        new Request("https://sf6-stats.local/api/health"),
        env,
      );
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { knownMatchesCount: number; mainChar: string };
      expect(health.knownMatchesCount).toBe(dataset.matches.length);
      expect(health.mainChar).toBe("ryu");

      const trajRes = await handleWorkerRequest(
        new Request("https://sf6-stats.local/api/trajectory"),
        env,
      );
      expect(trajRes.status).toBe(200);
      const traj = (await trajRes.json()) as {
        scope: { charId: string; phaseId: number };
        filterOptions: { characters: string[]; phases: Array<{ phaseId: number }> };
        points: unknown[];
      };
      expect(traj.scope.charId).toBe("ryu");
      expect(traj.scope.phaseId).toBe(14);
      expect(traj.filterOptions.characters).toEqual(["ryu", "ken"]);
      expect(traj.filterOptions.phases.map((p) => p.phaseId)).toEqual([14, 13]);
      expect(traj.points.length).toBe(26);

      const histRes = await handleWorkerRequest(
        new Request("https://sf6-stats.local/api/history?rival=900000001"),
        env,
      );
      expect(histRes.status).toBe(200);
      const hist = (await histRes.json()) as {
        summary: {
          pinnedRival: { latestName: string; lifeGames: number } | null;
        };
        rows: Array<{ oppAliasCount: number; oppLifeGames: number }>;
      };
      expect(hist.summary.pinnedRival?.latestName).toBe("BOT_KEN_PRIME");
      expect(hist.summary.pinnedRival?.lifeGames).toBeGreaterThanOrEqual(6);
      expect(hist.rows[0]?.oppAliasCount).toBe(2);

      const pagedRes = await handleWorkerRequest(
        new Request("https://sf6-stats.local/api/history?pageSize=25"),
        env,
      );
      expect(pagedRes.status).toBe(200);
      const paged = (await pagedRes.json()) as {
        pagination: { totalPages: number; totalMatches: number };
      };
      expect(paged.pagination.totalMatches).toBe(26);
      expect(paged.pagination.totalPages).toBe(2);

      const playStatsRes = await handleWorkerRequest(
        new Request("https://sf6-stats.local/api/play-stats"),
        env,
      );
      expect(playStatsRes.status).toBe(200);
      expect(playStatsRes.headers.get("Cache-Tag")).toBe("sf6-read, sf6-play-stats");
      const playStats = (await playStatsRes.json()) as {
        scope: { phaseId: number; profileWide: boolean };
        latest: { cornerDiffSec: number; cornerSharePct: number };
        snapshots: Array<{ deltas: { totalDelta: number | null; rankDelta: number | null } }>;
      };
      expect(playStats.scope.phaseId).toBe(14);
      expect(playStats.scope.profileWide).toBe(true);
      expect(playStats.snapshots.length).toBe(5);
      expect(playStats.latest.cornerDiffSec).toBe(-7.7);
      expect(playStats.latest.cornerSharePct).toBe(27.7);
      // Prior-boundary delta against Phase 13 snapshot on snapshots[0].
      expect(playStats.snapshots[0]?.deltas.rankDelta).toBe(8);
      expect(playStats.snapshots[0]?.deltas.totalDelta).toBeGreaterThan(0);

      const p13PlayStatsRes = await handleWorkerRequest(
        new Request("https://sf6-stats.local/api/play-stats?phase=13"),
        env,
      );
      expect(p13PlayStatsRes.status).toBe(200);
      const p13PlayStats = (await p13PlayStatsRes.json()) as { snapshots: unknown[] };
      expect(p13PlayStats.snapshots.length).toBe(1);
    } finally {
      db.close();
    }
  });

  test("runSeedLocalCli --dry-run succeeds with exit code 0", async () => {
    const code = await runSeedLocalCli(["--dry-run", "--now", String(FIXED_NOW_SEC)]);
    expect(code).toBe(0);
  });
});
