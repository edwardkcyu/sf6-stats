import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { DEFAULT_CFN_ID, type ArchiveMatch, type RatingSnapshot } from "@sf6-stats/shared";
import type { ExecutionContextLike, WorkerCachePurgeOptions } from "../src/env";
import { handleWorkerRequest } from "../src/index";
import { DEFAULT_PHASES } from "../src/phases";
import {
  buildBackfillSql,
  loadArchiveForBackfill,
  runBackfillHttp,
  type FetchLike,
} from "../src/scripts/backfill";
import { createMigratedTestDb } from "./d1-adapter";

const SAMPLE_MATCHES: ArchiveMatch[] = [
  {
    v: 1,
    replay_id: "BF_M1",
    played_at: 1796000100,
    phase_id: 14,
    my_cfn_id: DEFAULT_CFN_ID,
    my_char_id: "ryu",
    my_control_type: "classic",
    my_side: 1,
    result: 1,
    rounds_won: 2,
    rounds_lost: 0,
    round_finishes: ["W:KO", "W:SA3"],
    rating_type: "MR",
    my_mr_reported: 1500,
    my_lp_reported: 33000,
    my_rank_code: 36,
    opp_cfn_id: 777777,
    opp_name: "O'Brien",
    opp_char_id: "ken",
    opp_control_type: "classic",
    opp_mr: 1500,
    opp_lp: 32000,
    opp_rank_code: 36,
    raw_source: "buckler-ext",
    ingested_at: 1796000200,
  },
  {
    v: 1,
    replay_id: "BF_M2",
    played_at: 1796000300,
    phase_id: 14,
    my_cfn_id: DEFAULT_CFN_ID,
    my_char_id: "ryu",
    my_control_type: "classic",
    my_side: 2,
    result: 1,
    rounds_won: 2,
    rounds_lost: 1,
    round_finishes: ["L:KO", "W:KO", "W:CA"],
    rating_type: "MR",
    my_mr_reported: 1508,
    my_lp_reported: 33050,
    my_rank_code: 36,
    opp_cfn_id: 777777,
    opp_name: "O'Brien",
    opp_char_id: "ken",
    opp_control_type: "classic",
    opp_mr: 1510,
    opp_lp: 32100,
    opp_rank_code: 36,
    raw_source: "buckler-ext",
    ingested_at: 1796000400,
  },
];

const SAMPLE_SNAPSHOTS: RatingSnapshot[] = [
  {
    v: 1,
    captured_at: 1796000500,
    phase_id: 14,
    my_cfn_id: DEFAULT_CFN_ID,
    my_char_id: "ryu",
    master_rating: 1516,
    master_rating_ranking: 0,
    league_point: 33100,
    league_rank: 36,
    season_id: 14,
    raw_source: "buckler-play",
  },
];

describe("D1 backfill script", () => {
  test("buildBackfillSql escapes strings, computes MR deltas + tail settlement, and is idempotent", async () => {
    const sql = buildBackfillSql({
      phases: DEFAULT_PHASES,
      matches: SAMPLE_MATCHES,
      snapshots: SAMPLE_SNAPSHOTS,
    });

    const adapter = createMigratedTestDb();
    try {
      adapter.db.exec(sql);
      // Re-run to verify idempotency.
      adapter.db.exec(sql);

      const m1 = await adapter
        .prepare(
          "SELECT my_mr_before, my_mr_after, mr_delta, opp_name_snapshot FROM matches WHERE replay_id = ?",
        )
        .bind("BF_M1")
        .first<{
          my_mr_before: number;
          my_mr_after: number;
          mr_delta: number;
          opp_name_snapshot: string;
        }>();
      expect(m1?.my_mr_before).toBe(1500);
      expect(m1?.my_mr_after).toBe(1508);
      expect(m1?.mr_delta).toBe(8);
      expect(m1?.opp_name_snapshot).toBe("O'Brien");

      const m2 = await adapter
        .prepare("SELECT my_mr_before, my_mr_after, mr_delta FROM matches WHERE replay_id = ?")
        .bind("BF_M2")
        .first<{ my_mr_before: number; my_mr_after: number; mr_delta: number }>();
      expect(m2?.my_mr_before).toBe(1508);
      expect(m2?.my_mr_after).toBe(1516);
      expect(m2?.mr_delta).toBe(8);

      const snapCount = await adapter
        .prepare("SELECT COUNT(*) AS c FROM rating_snapshots")
        .first<{ c: number }>();
      expect(snapCount?.c).toBe(1);

      const charStats = await adapter
        .prepare("SELECT games FROM match_char_stats WHERE my_char_id = 'ryu'")
        .first<{ games: number }>();
      expect(charStats?.games).toBe(2);

      const phaseStats = await adapter
        .prepare("SELECT games FROM match_phase_stats WHERE phase_id = 14")
        .first<{ games: number }>();
      expect(phaseStats?.games).toBe(2);
    } finally {
      adapter.close();
    }
  });

  test("buildBackfillSql reconciles previously unsettled MR deltas when a fuller archive is applied", async () => {
    const adapter = createMigratedTestDb();
    try {
      const partialSql = buildBackfillSql({
        phases: DEFAULT_PHASES,
        matches: [SAMPLE_MATCHES[0]!],
        snapshots: [],
      });
      adapter.db.exec(partialSql);

      const before = await adapter
        .prepare("SELECT my_mr_after, mr_delta FROM matches WHERE replay_id = ?")
        .bind("BF_M1")
        .first<{ my_mr_after: number | null; mr_delta: number | null }>();
      expect(before?.my_mr_after).toBeNull();
      expect(before?.mr_delta).toBeNull();

      const fullSql = buildBackfillSql({
        phases: DEFAULT_PHASES,
        matches: SAMPLE_MATCHES,
        snapshots: SAMPLE_SNAPSHOTS,
      });
      adapter.db.exec(fullSql);

      const after = await adapter
        .prepare("SELECT my_mr_after, mr_delta FROM matches WHERE replay_id = ?")
        .bind("BF_M1")
        .first<{ my_mr_after: number | null; mr_delta: number | null }>();
      expect(after?.my_mr_after).toBe(1508);
      expect(after?.mr_delta).toBe(8);
    } finally {
      adapter.close();
    }
  });

  test("runBackfillHttp rejects remote cleartext HTTP URLs and 3xx redirects before sending credentials", async () => {
    let fetchCalled = false;
    const trackingFetch: FetchLike = async () => {
      fetchCalled = true;
      return new Response("{}", { status: 200 });
    };

    await expect(
      runBackfillHttp({
        url: "http://sf6-stats.example.com",
        token: "secret-token",
        matches: SAMPLE_MATCHES,
        snapshots: [],
        fetchImpl: trackingFetch,
      }),
    ).rejects.toThrow(/cleartext/i);
    expect(fetchCalled).toBe(false);

    // Loopback HTTP is allowed for local Wrangler dev.
    const loopbackRes = await runBackfillHttp({
      url: "http://127.0.0.1:8787",
      token: "secret-token",
      matches: SAMPLE_MATCHES,
      snapshots: [],
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            insertedCount: 2,
            duplicateCount: 0,
            snapshotsInserted: 0,
            totalMatches: 2,
          }),
          { status: 200 },
        ),
    });
    expect(loopbackRes.insertedCount).toBe(2);

    // 3xx redirects are rejected.
    await expect(
      runBackfillHttp({
        url: "https://sf6-stats.example.workers.dev",
        token: "secret-token",
        matches: SAMPLE_MATCHES,
        snapshots: [],
        fetchImpl: async () =>
          new Response(null, { status: 302, headers: { Location: "https://evil.example.com" } }),
      }),
    ).rejects.toThrow(/redirect/i);
  });

  test("runBackfillHttp chunks archiveMatches and posts idempotently to /api/ingest", async () => {
    const db = createMigratedTestDb();
    const env = {
      DB: db,
      INGEST_TOKEN: "backfill-token",
      TRACKED_CFN_ID: String(DEFAULT_CFN_ID),
      PRIMARY_CHAR_ID: "ryu",
    };

    try {
      const fetchImpl: FetchLike = (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        return handleWorkerRequest(req, env);
      };

      const res1 = await runBackfillHttp({
        url: "https://sf6-stats.example.workers.dev",
        token: "backfill-token",
        matches: SAMPLE_MATCHES,
        snapshots: SAMPLE_SNAPSHOTS,
        batchSize: 1,
        fetchImpl,
      });

      expect(res1.batchesSent).toBe(2);
      expect(res1.insertedCount).toBe(2);
      expect(res1.snapshotsInserted).toBe(1);
      expect(res1.totalMatches).toBe(2);

      const res2 = await runBackfillHttp({
        url: "https://sf6-stats.example.workers.dev",
        token: "backfill-token",
        matches: SAMPLE_MATCHES,
        snapshots: SAMPLE_SNAPSHOTS,
        batchSize: 2,
        fetchImpl,
      });
      expect(res2.insertedCount).toBe(0);
      expect(res2.duplicateCount).toBe(2);
      expect(res2.snapshotsInserted).toBe(0);
    } finally {
      db.close();
    }
  });

  test("runBackfillHttp triggers at most one cache purge on multi-chunk backfills", async () => {
    const db = createMigratedTestDb();
    const env = {
      DB: db,
      INGEST_TOKEN: "backfill-token",
      TRACKED_CFN_ID: String(DEFAULT_CFN_ID),
      PRIMARY_CHAR_ID: "ryu",
    };
    const purgeCalls: WorkerCachePurgeOptions[] = [];
    const ctx: ExecutionContextLike = {
      waitUntil() {},
      passThroughOnException() {},
      cache: {
        async purge(options) {
          purgeCalls.push(options);
          return { success: true, errors: [] };
        },
      },
    };

    try {
      const fetchImpl: FetchLike = (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        return handleWorkerRequest(req, env, ctx);
      };

      // Fresh 2-chunk backfill -> exactly 1 purge on final chunk
      await runBackfillHttp({
        url: "https://sf6-stats.example.workers.dev",
        token: "backfill-token",
        matches: SAMPLE_MATCHES,
        snapshots: [],
        batchSize: 1,
        fetchImpl,
      });
      expect(purgeCalls).toEqual([{ tags: ["sf6-read"] }]);

      // Duplicate re-run -> 0 purges
      purgeCalls.length = 0;
      await runBackfillHttp({
        url: "https://sf6-stats.example.workers.dev",
        token: "backfill-token",
        matches: SAMPLE_MATCHES,
        snapshots: [],
        batchSize: 1,
        fetchImpl,
      });
      expect(purgeCalls).toHaveLength(0);

      // Chunk 1 inserts a new match, chunk 2 is duplicate -> final chunk uses ?purge=force -> 1 purge
      const mixedMatches: ArchiveMatch[] = [
        { ...SAMPLE_MATCHES[0]!, replay_id: "BF_MIX_NEW", played_at: 1796000050 },
        SAMPLE_MATCHES[1]!,
      ];
      purgeCalls.length = 0;
      const mixedRes = await runBackfillHttp({
        url: "https://sf6-stats.example.workers.dev",
        token: "backfill-token",
        matches: mixedMatches,
        snapshots: [],
        batchSize: 1,
        fetchImpl,
      });
      expect(mixedRes.insertedCount).toBe(1);
      expect(mixedRes.duplicateCount).toBe(1);
      expect(purgeCalls).toEqual([{ tags: ["sf6-read"] }]);
    } finally {
      db.close();
    }
  });

  test("loads and generates valid D1 backfill SQL for workspace data/archive if present", async () => {
    const archiveDir = Bun.fileURLToPath(new URL("../../../data/archive", import.meta.url));
    if (!existsSync(archiveDir)) {
      return;
    }

    const loaded = await loadArchiveForBackfill(archiveDir);
    if (loaded.matches.length === 0) {
      return;
    }

    const sql = buildBackfillSql({
      phases: loaded.phases,
      matches: loaded.matches,
      snapshots: loaded.snapshots,
    });
    const adapter = createMigratedTestDb();
    try {
      adapter.db.exec(sql);
      const row = await adapter.prepare("SELECT COUNT(*) AS c FROM matches").first<{ c: number }>();
      expect(row?.c).toBe(loaded.matches.length);
    } finally {
      adapter.close();
    }
  });
});
