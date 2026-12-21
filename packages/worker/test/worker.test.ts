import { describe, expect, spyOn, test } from "bun:test";
import {
  ArchiveMatchSchema,
  BATTLE_STATS_EXTRA_KEYS,
  BattleStatsSnapshotSchema,
  DEFAULT_CFN_ID,
  RatingSnapshotSchema,
  type BattleStatsExtra,
} from "@sf6-stats/shared";
import type {
  ExecutionContextLike,
  WorkerCachePurgeOptions,
  WorkerCachePurgeResult,
  WorkerEnv,
} from "../src/env";
import { handleWorkerRequest } from "../src/index";
import { MAX_D1_BATCH_STATEMENTS } from "../src/ingest";
import { loadPhases } from "../src/phases";
import { handleExportJsonl } from "../src/queries";
import { createMigratedTestDb } from "./d1-adapter";

const VALID_TOKEN = "test-secret-ingest-token-123456";
const VALID_EXT_ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const OTHER_EXT_ORIGIN = "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba";

function makeRawMatch(params: {
  replayId: string;
  uploadedAt: number;
  myMr?: number;
  myLp?: number;
  myRankCode?: number;
  oppCfnId?: number;
  oppName?: string;
  oppCharId?: number;
  oppControl?: 0 | 1 | 2;
  oppMr?: number;
  oppLp?: number;
  win?: boolean;
}) {
  const win = params.win ?? true;
  const myMr = params.myMr ?? 1500;
  const myLp = params.myLp ?? 33000;
  const myRankCode = params.myRankCode ?? (myMr > 0 ? 36 : 31);
  return {
    replay_id: params.replayId,
    replay_battle_type: 1,
    uploaded_at: params.uploadedAt,
    player1_info: {
      player: {
        short_id: DEFAULT_CFN_ID,
        fighter_id: "edwardkcyu",
      },
      character_id: 1,
      character_tool_name: "ryu",
      battle_input_type: 0,
      master_rating: myMr,
      master_rating_ranking: 0,
      league_point: myLp,
      league_rank: myRankCode,
      round_results: win ? [1, 1] : [0, 0],
    },
    player2_info: {
      player: {
        short_id: params.oppCfnId ?? 2000001,
        fighter_id: params.oppName ?? "RivalOne",
      },
      character_id: params.oppCharId ?? 10,
      character_tool_name: params.oppCharId ? undefined : "ken",
      battle_input_type: params.oppControl ?? 0,
      master_rating: params.oppMr ?? 1500,
      master_rating_ranking: 0,
      league_point: params.oppLp ?? 30000,
      league_rank: (params.oppMr ?? 1500) > 0 ? 36 : 31,
      round_results: win ? [0, 0] : [1, 1],
    },
  };
}

function createTestEnv(overrides: Partial<WorkerEnv> = {}) {
  const db = createMigratedTestDb();
  const env: WorkerEnv = {
    DB: db,
    INGEST_TOKEN: VALID_TOKEN,
    TRACKED_CFN_ID: String(DEFAULT_CFN_ID),
    PRIMARY_CHAR_ID: "ryu",
    ...overrides,
  };
  return { db, env };
}

describe("Cloudflare Worker API", () => {
  test("0001_init.sql seeds phases and /api/health returns empty state", async () => {
    const { db, env } = createTestEnv();
    try {
      const phaseCount = await db
        .prepare("SELECT COUNT(*) AS c FROM phases")
        .first<{ c: number }>();
      expect(phaseCount?.c).toBe(15);

      const res = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/health"),
        env,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        status: string;
        cfnId: number;
        mainChar: string;
        knownMatchesCount: number;
        lastSyncedAt: number | null;
      };
      expect(body.status).toBe("ok");
      expect(body.cfnId).toBe(DEFAULT_CFN_ID);
      expect(body.mainChar).toBe("ryu");
      expect(body.knownMatchesCount).toBe(0);
      expect(body.lastSyncedAt).toBeNull();
    } finally {
      db.close();
    }
  });

  test("enforces Bearer auth and extension CORS on protected endpoints", async () => {
    const { db, env } = createTestEnv({
      ALLOWED_EXTENSION_IDS: "abcdefghijklmnopabcdefghijklmnop",
    });
    try {
      const missingTokenRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/known-replays"),
        { ...env, INGEST_TOKEN: undefined },
      );
      expect(missingTokenRes.status).toBe(503);

      const unauthRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/known-replays"),
        env,
      );
      expect(unauthRes.status).toBe(401);

      const badTokenRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/known-replays", {
          headers: { Authorization: "Bearer wrong-token" },
        }),
        env,
      );
      expect(badTokenRes.status).toBe(401);

      const badOriginRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/known-replays", {
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            Origin: "https://evil.example.com",
          },
        }),
        env,
      );
      expect(badOriginRes.status).toBe(403);

      const otherExtRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/known-replays", {
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            Origin: OTHER_EXT_ORIGIN,
          },
        }),
        env,
      );
      expect(otherExtRes.status).toBe(403);

      const preflightRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "OPTIONS",
          headers: { Origin: VALID_EXT_ORIGIN },
        }),
        env,
      );
      expect(preflightRes.status).toBe(204);
      expect(preflightRes.headers.get("Access-Control-Allow-Origin")).toBe(VALID_EXT_ORIGIN);

      const okRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/known-replays", {
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            Origin: VALID_EXT_ORIGIN,
          },
        }),
        env,
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("Access-Control-Allow-Origin")).toBe(VALID_EXT_ORIGIN);
    } finally {
      db.close();
    }
  });

  test("rejects unsupported content-type, malformed JSON, oversized body, and invalid payloads", async () => {
    const { db, env } = createTestEnv();
    try {
      const res415 = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "text/plain",
          },
          body: "hello",
        }),
        env,
      );
      expect(res415.status).toBe(415);

      const res400Json = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: "{bad json",
        }),
        env,
      );
      expect(res400Json.status).toBe(400);

      const res413 = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
            "Content-Length": String(6 * 1024 * 1024),
          },
          body: "{}",
        }),
        env,
      );
      expect(res413.status).toBe(413);

      const res400Payload = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ matches: [{ invalid: true }] }),
        }),
        env,
      );
      expect(res400Payload.status).toBe(400);
    } finally {
      db.close();
    }
  });

  test("ingests Buckler matches + /play snapshot, settles tail MR, deduplicates, and isolates MR across phases", async () => {
    const { db, env } = createTestEnv();
    try {
      // Phase 13 starts at 1785542400; Phase 14 starts at 1793491200.
      const batch1 = {
        source: "buckler-ext",
        matches: [
          makeRawMatch({
            replayId: "P13_MR_1",
            uploadedAt: 1790000000,
            myMr: 1480,
            oppMr: 1480,
            win: true,
          }),
          makeRawMatch({
            replayId: "P14_MR_1",
            uploadedAt: 1796000000,
            myMr: 1500,
            oppMr: 1500,
            win: true,
          }),
          makeRawMatch({
            replayId: "P14_MR_2",
            uploadedAt: 1796000500,
            myMr: 1508,
            oppMr: 1500,
            win: true,
          }),
        ],
        playSnapshot: {
          capturedAt: 1796001000,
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
      };

      const res1 = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(batch1),
        }),
        env,
      );
      expect(res1.status).toBe(200);
      const body1 = (await res1.json()) as {
        insertedCount: number;
        duplicateCount: number;
        snapshotsInserted: number;
        totalMatches: number;
        tailSettlements: Array<{ replayId: string; status: string; delta?: number }>;
      };
      expect(body1.insertedCount).toBe(3);
      expect(body1.duplicateCount).toBe(0);
      expect(body1.snapshotsInserted).toBe(1);
      expect(body1.totalMatches).toBe(3);
      expect(
        body1.tailSettlements.some(
          (t) => t.replayId === "P14_MR_2" && t.status === "settled" && t.delta === 8,
        ),
      ).toBe(true);

      // Verify Phase 13 match did NOT diff MR against Phase 14 match.
      const p13Row = await db
        .prepare("SELECT my_mr_before, my_mr_after, mr_delta FROM matches WHERE replay_id = ?")
        .bind("P13_MR_1")
        .first<{
          my_mr_before: number | null;
          my_mr_after: number | null;
          mr_delta: number | null;
        }>();
      expect(p13Row?.my_mr_before).toBe(1480);
      expect(p13Row?.my_mr_after).toBeNull();
      expect(p13Row?.mr_delta).toBeNull();

      // Re-ingesting the same batch is strictly idempotent.
      const resDup = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(batch1),
        }),
        env,
      );
      expect(resDup.status).toBe(200);
      const bodyDup = (await resDup.json()) as {
        insertedCount: number;
        duplicateCount: number;
        snapshotsInserted: number;
      };
      expect(bodyDup.insertedCount).toBe(0);
      expect(bodyDup.duplicateCount).toBe(3);
      expect(bodyDup.snapshotsInserted).toBe(0);

      // Incremental match settles P14_MR_2 directly via next match's pre-match MR.
      const res2 = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            matches: [
              makeRawMatch({
                replayId: "P14_MR_3",
                uploadedAt: 1796001500,
                myMr: 1516,
                oppMr: 1520,
                win: false,
              }),
            ],
          }),
        }),
        env,
      );
      expect(res2.status).toBe(200);

      const knownRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/known-replays?limit=2", {
          headers: { Authorization: `Bearer ${VALID_TOKEN}` },
        }),
        env,
      );
      expect(knownRes.status).toBe(200);
      const knownBody = (await knownRes.json()) as { count: number; replayIds: string[] };
      expect(knownBody.count).toBe(4);
      expect(knownBody.replayIds).toEqual(["P14_MR_3", "P14_MR_2"]);
    } finally {
      db.close();
    }
  });

  test("computes cumulative LP deltas across phase boundaries", async () => {
    const { db, env } = createTestEnv();
    try {
      const res = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            matches: [
              makeRawMatch({
                replayId: "P13_LP_1",
                uploadedAt: 1790000000,
                myMr: 0,
                myLp: 24000,
                oppMr: 0,
                oppLp: 24100,
                win: true,
              }),
              makeRawMatch({
                replayId: "P14_LP_1",
                uploadedAt: 1796000000,
                myMr: 0,
                myLp: 24050,
                oppMr: 0,
                oppLp: 24200,
                win: true,
              }),
            ],
          }),
        }),
        env,
      );
      expect(res.status).toBe(200);

      const p13Lp = await db
        .prepare("SELECT my_lp_before, my_lp_after, lp_delta FROM matches WHERE replay_id = ?")
        .bind("P13_LP_1")
        .first<{
          my_lp_before: number | null;
          my_lp_after: number | null;
          lp_delta: number | null;
        }>();
      expect(p13Lp?.my_lp_before).toBe(24000);
      expect(p13Lp?.my_lp_after).toBe(24050);
      expect(p13Lp?.lp_delta).toBe(50);

      // Snapshot-only ingest on Phase 13 must preserve cross-phase LP delta (+50).
      const snapOnlyRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            playSnapshot: {
              capturedAt: 1790000500,
              cfnId: DEFAULT_CFN_ID,
              seasonId: 13,
              characters: [
                {
                  character_id: 1,
                  character_tool_name: "ryu",
                  league_info: {
                    league_point: 24050,
                    league_rank: 31,
                    master_rating: 0,
                    master_rating_ranking: 0,
                  },
                },
              ],
            },
          }),
        }),
        env,
      );
      expect(snapOnlyRes.status).toBe(200);

      const p13LpAfterSnap = await db
        .prepare("SELECT my_lp_before, my_lp_after, lp_delta FROM matches WHERE replay_id = ?")
        .bind("P13_LP_1")
        .first<{
          my_lp_before: number | null;
          my_lp_after: number | null;
          lp_delta: number | null;
        }>();
      expect(p13LpAfterSnap?.my_lp_before).toBe(24000);
      expect(p13LpAfterSnap?.my_lp_after).toBe(24050);
      expect(p13LpAfterSnap?.lp_delta).toBe(50);
    } finally {
      db.close();
    }
  });

  test("serves /api/trajectory, /api/history (search/rival/recurring/sort/pagination), and /api/export.jsonl", async () => {
    const { db, env } = createTestEnv();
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
              makeRawMatch({
                replayId: "R1",
                uploadedAt: 1796000100,
                myMr: 1500,
                oppCfnId: 9001,
                oppName: "Old_Name%1",
                oppControl: 0,
                oppMr: 1500,
                win: true,
              }),
              makeRawMatch({
                replayId: "R2",
                uploadedAt: 1796000200,
                myMr: 1508,
                oppCfnId: 9001,
                oppName: "NewName",
                oppControl: 0,
                oppMr: 1505,
                win: false,
              }),
              makeRawMatch({
                replayId: "R3",
                uploadedAt: 1796000300,
                myMr: 1500,
                oppCfnId: 9002,
                oppName: "OneOffModern",
                oppControl: 1,
                oppMr: 1510,
                win: true,
              }),
            ],
            playSnapshot: {
              capturedAt: 1796000400,
              cfnId: DEFAULT_CFN_ID,
              seasonId: 14,
              characters: [
                {
                  character_id: 1,
                  character_tool_name: "ryu",
                  league_info: {
                    league_point: 35000,
                    league_rank: 36,
                    master_rating: 1508,
                    master_rating_ranking: 0,
                  },
                },
              ],
            },
          }),
        }),
        env,
      );

      // Trajectory
      const trajRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/trajectory?char=ryu&phase=14"),
        env,
      );
      expect(trajRes.status).toBe(200);
      const traj = (await trajRes.json()) as {
        kpis: { matches: number; wins: number; losses: number; currentMr: number; netMr: number };
        latestProfileMr: { masterRating: number; linkedToLatestMatch: boolean } | null;
        points: Array<{ replayId: string; mr: number }>;
      };
      expect(traj.kpis.matches).toBe(3);
      expect(traj.kpis.wins).toBe(2);
      expect(traj.kpis.losses).toBe(1);
      expect(traj.kpis.currentMr).toBe(1508);
      expect(traj.kpis.netMr).toBe(8);
      expect(traj.latestProfileMr?.masterRating).toBe(1508);
      expect(traj.latestProfileMr?.linkedToLatestMatch).toBe(true);
      expect(traj.points.map((p) => p.replayId)).toEqual(["R1", "R2", "R3"]);

      // Common path (no q, no recurring) uses paginated-first query and returns identical H2H & alias counts
      const histCommonRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/history?page=1&pageSize=25"),
        env,
      );
      expect(histCommonRes.status).toBe(200);
      const histCommon = (await histCommonRes.json()) as {
        summary: { totalMatches: number };
        rows: Array<{
          replayId: string;
          oppLatestName: string;
          oppAliasCount: number;
          oppLifeGames: number;
        }>;
      };
      expect(histCommon.summary.totalMatches).toBe(3);
      const r1Common = histCommon.rows.find((r) => r.replayId === "R1");
      expect(r1Common?.oppLatestName).toBe("NewName");
      expect(r1Common?.oppAliasCount).toBe(2);
      expect(r1Common?.oppLifeGames).toBe(2);

      // History search with literal % escape + recurring + rival pin
      const histSearchRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/history?q=%251&recurring=true"),
        env,
      );
      expect(histSearchRes.status).toBe(200);
      const histSearch = (await histSearchRes.json()) as {
        summary: { totalMatches: number };
        rows: Array<{
          replayId: string;
          oppLatestName: string;
          oppAliasCount: number;
          oppLifeGames: number;
        }>;
      };
      expect(histSearch.summary.totalMatches).toBe(1);
      expect(histSearch.rows[0]?.replayId).toBe("R1");
      expect(histSearch.rows[0]?.oppLatestName).toBe("NewName");
      expect(histSearch.rows[0]?.oppAliasCount).toBe(2);
      expect(histSearch.rows[0]?.oppLifeGames).toBe(2);

      const histRivalRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/history?rival=9001"),
        env,
      );
      expect(histRivalRes.status).toBe(200);
      const histRival = (await histRivalRes.json()) as {
        summary: {
          totalMatches: number;
          pinnedRival: { cfnId: number; latestName: string; lifeGames: number } | null;
        };
      };
      expect(histRival.summary.totalMatches).toBe(2);
      expect(histRival.summary.pinnedRival?.cfnId).toBe(9001);
      expect(histRival.summary.pinnedRival?.latestName).toBe("NewName");
      expect(histRival.summary.pinnedRival?.lifeGames).toBe(2);

      // Export JSONL matches & snapshots
      const exportMatchesRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/export.jsonl?type=matches", {
          headers: { Authorization: `Bearer ${VALID_TOKEN}` },
        }),
        env,
      );
      expect(exportMatchesRes.status).toBe(200);
      const matchLines = (await exportMatchesRes.text()).trim().split("\n");
      expect(matchLines).toHaveLength(3);
      for (const line of matchLines) {
        expect(() => ArchiveMatchSchema.parse(JSON.parse(line))).not.toThrow();
      }

      const exportSnapsRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/export.jsonl?type=snapshots", {
          headers: { Authorization: `Bearer ${VALID_TOKEN}` },
        }),
        env,
      );
      expect(exportSnapsRes.status).toBe(200);
      const snapLines = (await exportSnapsRes.text()).trim().split("\n");
      expect(snapLines).toHaveLength(1);
      expect(() => RatingSnapshotSchema.parse(JSON.parse(snapLines[0]!))).not.toThrow();
    } finally {
      db.close();
    }
  });

  test("delegates non-/api/* requests to ASSETS and returns 404 JSON for unknown /api/* routes", async () => {
    let assetCalled = false;
    const { db, env } = createTestEnv({
      ASSETS: {
        async fetch(req: Request) {
          assetCalled = true;
          return new Response(`asset:${new URL(req.url).pathname}`, { status: 200 });
        },
      },
    });
    try {
      const assetRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/"),
        env,
      );
      expect(assetCalled).toBe(true);
      expect(assetRes.status).toBe(200);
      expect(await assetRes.text()).toBe("asset:/");

      const api404 = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/does-not-exist"),
        env,
      );
      expect(api404.status).toBe(404);

      // Unhandled DB errors return generic 500 without leaking SQLite details
      db.close();
      const res500 = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/health"),
        env,
      );
      expect(res500.status).toBe(500);
      const body500 = (await res500.json()) as { error: string };
      expect(body500.error).toBe("Internal server error");
    } finally {
      db.close();
    }
  });

  test("groups multi-character snapshot-only ingest within D1 query budget (20 chars)", async () => {
    const { db, env } = createTestEnv();
    try {
      const characters = Array.from({ length: 20 }, (_, i) => ({
        character_id: i + 1,
        league_info: {
          league_point: 35000,
          league_rank: 36,
          master_rating: 1500 + i,
          master_rating_ranking: 0,
        },
      }));

      db.queryCount = 0;
      const res = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            playSnapshot: {
              capturedAt: 1796001000,
              cfnId: DEFAULT_CFN_ID,
              seasonId: 14,
              characters,
            },
          }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { snapshotsInserted: number };
      expect(body.snapshotsInserted).toBe(20);
      // Grouped reads + 1 atomic batch write + count + phase load << 50 D1 query limit.
      expect(db.queryCount).toBeLessThanOrEqual(10);
    } finally {
      db.close();
    }
  });

  test("loadPhases prefers bundled boundaries over stale D1 ends_at while keeping D1-only phases", async () => {
    const { db } = createTestEnv();
    try {
      // Simulate stale Phase 13 with ends_at = NULL in D1 and a D1-only Phase 99.
      await db.prepare("UPDATE phases SET ends_at = NULL WHERE phase_id = 13").run();
      await db
        .prepare(
          "INSERT INTO phases (phase_id, season, name, patch_version, starts_at, ends_at) VALUES (99, 9, 'Phase 99', '9.00', 2000000000, NULL)",
        )
        .run();

      const loaded = await loadPhases(db);
      const p13 = loaded.find((p) => p.phaseId === 13);
      const p99 = loaded.find((p) => p.phaseId === 99);
      expect(p13?.endsAt).toBe(1793491200);
      expect(p99?.name).toBe("Phase 99");
    } finally {
      db.close();
    }
  });

  test("rejects oversized ingest batches (> 500 statements) before any write and rejects mismatched archive CFN", async () => {
    const { db, env } = createTestEnv();
    try {
      const tooManyMatches = Array.from({ length: MAX_D1_BATCH_STATEMENTS + 1 }, (_, i) =>
        makeRawMatch({
          replayId: `TOO_MANY_${i}`,
          uploadedAt: 1796000000 + i,
        }),
      );
      const resOver = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ matches: tooManyMatches }),
        }),
        env,
      );
      expect(resOver.status).toBe(400);
      const countRow = await db.prepare("SELECT COUNT(*) AS c FROM matches").first<{ c: number }>();
      expect(countRow?.c).toBe(0);

      const wrongCfnArchive = ArchiveMatchSchema.parse({
        v: 1,
        replay_id: "OTHER_CFN_1",
        played_at: 1796000100,
        phase_id: 14,
        my_cfn_id: 999999999,
        my_char_id: "ryu",
        my_control_type: "classic",
        my_side: 1,
        result: 1,
        rounds_won: 2,
        rounds_lost: 0,
        round_finishes: ["W:KO", "W:KO"],
        rating_type: "MR",
        my_mr_reported: 1500,
        my_lp_reported: 33000,
        my_rank_code: 36,
        opp_cfn_id: 888888888,
        opp_name: "Someone",
        opp_char_id: "ken",
        opp_control_type: "classic",
        opp_mr: 1500,
        opp_lp: 32000,
        opp_rank_code: 36,
        raw_source: "buckler-ext",
        ingested_at: 1796000200,
      });
      const resWrongCfn = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ archiveMatches: [wrongCfnArchive] }),
        }),
        env,
      );
      expect(resWrongCfn.status).toBe(400);
    } finally {
      db.close();
    }
  });

  test("handleExportJsonl streams multiple keyset-paginated chunks without buffering full output", async () => {
    const { db, env } = createTestEnv();
    try {
      const matches = Array.from({ length: 5 }, (_, i) =>
        makeRawMatch({
          replayId: `STREAM_${i}`,
          uploadedAt: 1796000000 + i * 10,
        }),
      );
      await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ matches }),
        }),
        env,
      );

      const stream = handleExportJsonl(
        db,
        new URL("https://sf6-stats.example.workers.dev/api/export.jsonl?type=matches"),
        2,
      );
      const text = await new Response(stream).text();
      const lines = text.trim().split("\n");
      expect(lines).toHaveLength(5);
      for (const line of lines) {
        expect(() => ArchiveMatchSchema.parse(JSON.parse(line))).not.toThrow();
      }
    } finally {
      db.close();
    }
  });

  test("wrangler.jsonc enables free-tier Workers Logs and sampled Traces", async () => {
    const raw = await Bun.file(new URL("../wrangler.jsonc", import.meta.url)).text();
    const config = Bun.JSONC.parse(raw) as {
      cache?: {
        enabled?: boolean;
      };
      observability?: {
        enabled?: boolean;
        logs?: {
          enabled?: boolean;
          head_sampling_rate?: number;
          invocation_logs?: boolean;
          persist?: boolean;
        };
        traces?: {
          enabled?: boolean;
          head_sampling_rate?: number;
          persist?: boolean;
        };
      };
    };

    expect(config.cache?.enabled).toBe(true);
    expect(config.observability?.enabled).toBe(true);
    expect(config.observability?.logs?.enabled).toBe(true);
    expect(config.observability?.logs?.invocation_logs).toBe(true);
    expect(config.observability?.logs?.persist).toBe(true);
    expect(config.observability?.logs?.head_sampling_rate).toBe(1);
    expect(config.observability?.traces?.enabled).toBe(true);
    expect(config.observability?.traces?.persist).toBe(true);
    expect(config.observability?.traces?.head_sampling_rate).toBeGreaterThan(0);
    expect(config.observability?.traces?.head_sampling_rate).toBeLessThanOrEqual(1);
  });

  test("emits structured JSON logs for auth failures, ingest, and unhandled errors without leaking secrets", async () => {
    const { db, env } = createTestEnv();
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const authFailRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/known-replays", {
          headers: { Authorization: "Bearer wrong-secret-token" },
        }),
        env,
      );
      expect(authFailRes.status).toBe(401);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const warnRaw = String(warnSpy.mock.calls[0]?.[0] ?? "");
      expect(warnRaw).not.toContain("wrong-secret-token");
      expect(warnRaw).not.toContain(VALID_TOKEN);
      const warnJson = JSON.parse(warnRaw) as Record<string, unknown>;
      expect(warnJson.event).toBe("api.auth_failed");
      expect(warnJson.status).toBe(401);

      const ingestRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            matches: [makeRawMatch({ replayId: "LOG_TEST_1", uploadedAt: 1796000010 })],
          }),
        }),
        env,
      );
      expect(ingestRes.status).toBe(200);
      expect(logSpy).toHaveBeenCalledTimes(1);
      const logRaw = String(logSpy.mock.calls[0]?.[0] ?? "");
      expect(logRaw).not.toContain(VALID_TOKEN);
      const logJson = JSON.parse(logRaw) as Record<string, unknown>;
      expect(logJson.event).toBe("api.ingest");
      expect(logJson.status).toBe(200);
      expect(logJson.insertedCount).toBe(1);
      expect(typeof logJson.durationMs).toBe("number");

      db.close();
      const errRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/health"),
        env,
      );
      expect(errRes.status).toBe(500);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const errRaw = String(errorSpy.mock.calls[0]?.[0] ?? "");
      const errJson = JSON.parse(errRaw) as Record<string, unknown>;
      expect(errJson.event).toBe("api.unhandled_error");
      expect(errJson.status).toBe(500);
      expect(errJson.path).toBe("/api/health");
      expect(typeof errJson.errorMessage).toBe("string");
      expect((errJson.errorMessage as string).length).toBeGreaterThan(0);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      db.close();
    }
  });

  test("emits Workers Caching headers and Vary: Origin only on 200 public GET routes", async () => {
    const { db, env } = createTestEnv({
      ALLOWED_EXTENSION_IDS: "abcdefghijklmnopabcdefghijklmnop",
    });
    try {
      const publicEndpoints = [
        { path: "/api/health", tag: "sf6-read, sf6-health" },
        { path: "/api/trajectory", tag: "sf6-read, sf6-trajectory" },
        { path: "/api/history", tag: "sf6-read, sf6-history" },
        { path: "/api/play-stats", tag: "sf6-read, sf6-play-stats" },
      ];

      for (const ep of publicEndpoints) {
        // Without Origin header
        const resNoOrigin = await handleWorkerRequest(
          new Request(`https://sf6-stats.example.workers.dev${ep.path}`),
          env,
        );
        expect(resNoOrigin.status).toBe(200);
        expect(resNoOrigin.headers.get("Cache-Control")).toBe("public, max-age=0, must-revalidate");
        expect(resNoOrigin.headers.get("CDN-Cache-Control")).toBe("public, max-age=3600");
        expect(resNoOrigin.headers.get("Cache-Tag")).toBe(ep.tag);
        expect(resNoOrigin.headers.get("Vary")).toBe("Origin");
        expect(resNoOrigin.headers.get("Access-Control-Allow-Origin")).toBeNull();

        // With allowed extension Origin header
        const resWithOrigin = await handleWorkerRequest(
          new Request(`https://sf6-stats.example.workers.dev${ep.path}`, {
            headers: { Origin: VALID_EXT_ORIGIN },
          }),
          env,
        );
        expect(resWithOrigin.status).toBe(200);
        expect(resWithOrigin.headers.get("Cache-Control")).toBe(
          "public, max-age=0, must-revalidate",
        );
        expect(resWithOrigin.headers.get("CDN-Cache-Control")).toBe("public, max-age=3600");
        expect(resWithOrigin.headers.get("Cache-Tag")).toBe(ep.tag);
        expect(resWithOrigin.headers.get("Vary")).toBe("Origin");
        expect(resWithOrigin.headers.get("Access-Control-Allow-Origin")).toBe(VALID_EXT_ORIGIN);
      }

      // Auth routes, OPTIONS, and 4xx/5xx responses remain strictly no-store
      const noStoreResponses: Response[] = [
        await handleWorkerRequest(
          new Request("https://sf6-stats.example.workers.dev/api/known-replays", {
            headers: { Authorization: `Bearer ${VALID_TOKEN}` },
          }),
          env,
        ),
        await handleWorkerRequest(
          new Request("https://sf6-stats.example.workers.dev/api/ingest", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${VALID_TOKEN}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ matches: [] }),
          }),
          env,
        ),
        await handleWorkerRequest(
          new Request("https://sf6-stats.example.workers.dev/api/export.jsonl?type=matches", {
            headers: { Authorization: `Bearer ${VALID_TOKEN}` },
          }),
          env,
        ),
        await handleWorkerRequest(
          new Request("https://sf6-stats.example.workers.dev/api/health", {
            method: "OPTIONS",
            headers: { Origin: VALID_EXT_ORIGIN },
          }),
          env,
        ),
        await handleWorkerRequest(
          new Request("https://sf6-stats.example.workers.dev/api/health", {
            method: "POST",
          }),
          env,
        ),
        await handleWorkerRequest(
          new Request("https://sf6-stats.example.workers.dev/api/trajectory?phase=-1"),
          env,
        ),
        await handleWorkerRequest(
          new Request("https://sf6-stats.example.workers.dev/api/known-replays", {
            headers: {
              Authorization: `Bearer ${VALID_TOKEN}`,
              Origin: "https://evil.example.com",
            },
          }),
          env,
        ),
        await handleWorkerRequest(
          new Request("https://sf6-stats.example.workers.dev/api/unknown-route"),
          env,
        ),
      ];

      // 500 on DB failure
      db.close();
      noStoreResponses.push(
        await handleWorkerRequest(
          new Request("https://sf6-stats.example.workers.dev/api/health"),
          env,
        ),
      );

      for (const res of noStoreResponses) {
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        expect(res.headers.get("CDN-Cache-Control")).toBeNull();
        expect(res.headers.get("Cache-Tag")).toBeNull();
      }
    } finally {
      db.close();
    }
  });

  test("purges sf6-read tag conditionally on POST /api/ingest and respects ?purge=false|force", async () => {
    const { db, env } = createTestEnv();
    const purgeCalls: WorkerCachePurgeOptions[] = [];
    const ctx: ExecutionContextLike = {
      waitUntil() {},
      passThroughOnException() {},
      cache: {
        async purge(options): Promise<WorkerCachePurgeResult> {
          purgeCalls.push(options);
          return { success: true, errors: [] };
        },
      },
    };

    try {
      // Invalid ?purge param returns 400 without mutating D1 or purging
      const badPurgeRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest?purge=bogus", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            matches: [makeRawMatch({ replayId: "BAD_PURGE_1", uploadedAt: 1796000010 })],
          }),
        }),
        env,
        ctx,
      );
      expect(badPurgeRes.status).toBe(400);
      expect(purgeCalls).toHaveLength(0);
      const countAfterBad = await db
        .prepare("SELECT COUNT(*) AS c FROM matches")
        .first<{ c: number }>();
      expect(countAfterBad?.c).toBe(0);

      // ?purge=false skips purge even when matches are inserted
      const skipRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest?purge=false", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            matches: [makeRawMatch({ replayId: "CACHE_1", uploadedAt: 1796000100 })],
          }),
        }),
        env,
        ctx,
      );
      expect(skipRes.status).toBe(200);
      expect(purgeCalls).toHaveLength(0);

      // Duplicate no-op ingest does not purge
      const dupRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            matches: [makeRawMatch({ replayId: "CACHE_1", uploadedAt: 1796000100 })],
          }),
        }),
        env,
        ctx,
      );
      expect(dupRes.status).toBe(200);
      expect(purgeCalls).toHaveLength(0);

      // New match triggers sf6-read tag purge
      const insertRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            matches: [makeRawMatch({ replayId: "CACHE_2", uploadedAt: 1796000200 })],
          }),
        }),
        env,
        ctx,
      );
      expect(insertRes.status).toBe(200);
      expect(purgeCalls).toEqual([{ tags: ["sf6-read"] }]);

      // Snapshot-only ingest triggers purge
      const snapRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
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
                    master_rating: 1508,
                    master_rating_ranking: 0,
                  },
                },
              ],
            },
          }),
        }),
        env,
        ctx,
      );
      expect(snapRes.status).toBe(200);
      expect(purgeCalls).toHaveLength(2);

      // ?purge=force purges even on duplicate/empty ingest
      const forceRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest?purge=force", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ matches: [] }),
        }),
        env,
        ctx,
      );
      expect(forceRes.status).toBe(200);
      expect(purgeCalls).toHaveLength(3);
      expect(purgeCalls[2]).toEqual({ tags: ["sf6-read"] });
    } finally {
      db.close();
    }
  });

  test("handles ctx.cache.purge failures non-fatally and logs cachePurged: false", async () => {
    const { db, env } = createTestEnv();
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    try {
      // Case 1: purge resolves with { success: false, errors }
      const rateLimitedCtx: ExecutionContextLike = {
        waitUntil() {},
        passThroughOnException() {},
        cache: {
          async purge() {
            return {
              success: false,
              errors: [{ code: 1001, message: "Rate limit exceeded" }],
            };
          },
        },
      };

      const res1 = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            matches: [makeRawMatch({ replayId: "PURGE_FAIL_1", uploadedAt: 1796000400 })],
          }),
        }),
        env,
        rateLimitedCtx,
      );
      expect(res1.status).toBe(200);
      const warn1 = JSON.parse(String(warnSpy.mock.calls[0]?.[0] ?? "{}")) as Record<
        string,
        unknown
      >;
      expect(warn1.event).toBe("api.cache_purge_failed");
      expect(warn1.errors).toEqual([{ code: 1001, message: "Rate limit exceeded" }]);
      const info1 = JSON.parse(String(logSpy.mock.calls[0]?.[0] ?? "{}")) as Record<
        string,
        unknown
      >;
      expect(info1.event).toBe("api.ingest");
      expect(info1.cachePurged).toBe(false);

      // Case 2: purge throws
      const throwingCtx: ExecutionContextLike = {
        waitUntil() {},
        passThroughOnException() {},
        cache: {
          async purge() {
            throw new Error("cache service unavailable");
          },
        },
      };

      const res2 = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            matches: [makeRawMatch({ replayId: "PURGE_FAIL_2", uploadedAt: 1796000500 })],
          }),
        }),
        env,
        throwingCtx,
      );
      expect(res2.status).toBe(200);
      const warn2 = JSON.parse(String(warnSpy.mock.calls[1]?.[0] ?? "{}")) as Record<
        string,
        unknown
      >;
      expect(warn2.event).toBe("api.cache_purge_failed");
      expect(warn2.errorMessage).toBe("cache service unavailable");
      const info2 = JSON.parse(String(logSpy.mock.calls[1]?.[0] ?? "{}")) as Record<
        string,
        unknown
      >;
      expect(info2.event).toBe("api.ingest");
      expect(info2.cachePurged).toBe(false);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      db.close();
    }
  });
});

function makeBattleStatsExtra(overrides: Partial<BattleStatsExtra> = {}): BattleStatsExtra {
  const base = {} as BattleStatsExtra;
  for (const key of BATTLE_STATS_EXTRA_KEYS) {
    base[key] = 1;
  }
  return { ...base, ...overrides };
}

function makeBattleStatsPayload(
  overrides: Partial<{
    corner_time_sec: number;
    cornered_time_sec: number;
    rank_match_play_count: number;
    casual_match_play_count: number;
    battle_hub_match_play_count: number;
    custom_room_match_play_count: number;
    extra: BattleStatsExtra;
  }> = {},
) {
  return {
    corner_time_sec: overrides.corner_time_sec ?? 4.8,
    cornered_time_sec: overrides.cornered_time_sec ?? 12.5,
    rank_match_play_count: overrides.rank_match_play_count ?? 3358,
    casual_match_play_count: overrides.casual_match_play_count ?? 3294,
    battle_hub_match_play_count: overrides.battle_hub_match_play_count ?? 111,
    custom_room_match_play_count: overrides.custom_room_match_play_count ?? 46,
    extra: overrides.extra ?? makeBattleStatsExtra(),
  };
}

describe("Cloudflare Worker battle_stats ingest, cache purge & export", () => {
  test("change-gated battle_stats dedup inserts on change, skips identical, and purges cache on Casual-only session", async () => {
    const { db, env } = createTestEnv();
    const purgeCalls: WorkerCachePurgeOptions[] = [];
    const ctx: ExecutionContextLike = {
      waitUntil() {},
      passThroughOnException() {},
      cache: {
        async purge(options): Promise<WorkerCachePurgeResult> {
          purgeCalls.push(options);
          return { success: true, errors: [] };
        },
      },
    };

    try {
      const firstPayload = {
        playSnapshot: {
          capturedAt: 1796000100,
          cfnId: DEFAULT_CFN_ID,
          seasonId: 14,
          characters: [],
          battleStats: makeBattleStatsPayload(),
        },
      };

      const res1 = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(firstPayload),
        }),
        env,
        ctx,
      );
      expect(res1.status).toBe(200);
      const body1 = (await res1.json()) as {
        insertedCount: number;
        snapshotsInserted: number;
        battleStatsSnapshotsReceived: number;
        battleStatsSnapshotsInserted: number;
      };
      expect(body1.insertedCount).toBe(0);
      expect(body1.snapshotsInserted).toBe(0);
      expect(body1.battleStatsSnapshotsReceived).toBe(1);
      expect(body1.battleStatsSnapshotsInserted).toBe(1);
      expect(purgeCalls).toEqual([{ tags: ["sf6-read"] }]);

      // Identical values with a newer capturedAt must skip insert and NOT purge cache.
      const resDup = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            playSnapshot: {
              capturedAt: 1796000200,
              cfnId: DEFAULT_CFN_ID,
              seasonId: 14,
              characters: [],
              battleStats: makeBattleStatsPayload(),
            },
          }),
        }),
        env,
        ctx,
      );
      expect(resDup.status).toBe(200);
      const bodyDup = (await resDup.json()) as {
        battleStatsSnapshotsReceived: number;
        battleStatsSnapshotsInserted: number;
      };
      expect(bodyDup.battleStatsSnapshotsReceived).toBe(1);
      expect(bodyDup.battleStatsSnapshotsInserted).toBe(0);
      expect(purgeCalls).toHaveLength(1);

      // Casual-only increment inserts 1 row and purges sf6-read.
      const resCasual = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            playSnapshot: {
              capturedAt: 1796000300,
              cfnId: DEFAULT_CFN_ID,
              seasonId: 14,
              characters: [],
              battleStats: makeBattleStatsPayload({
                casual_match_play_count: 3298,
                corner_time_sec: 5.2,
              }),
            },
          }),
        }),
        env,
        ctx,
      );
      expect(resCasual.status).toBe(200);
      const bodyCasual = (await resCasual.json()) as { battleStatsSnapshotsInserted: number };
      expect(bodyCasual.battleStatsSnapshotsInserted).toBe(1);
      expect(purgeCalls).toHaveLength(2);

      // Single extra field change inserts 1 row and purges sf6-read.
      const resExtra = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            playSnapshot: {
              capturedAt: 1796000400,
              cfnId: DEFAULT_CFN_ID,
              seasonId: 14,
              characters: [],
              battleStats: makeBattleStatsPayload({
                casual_match_play_count: 3298,
                corner_time_sec: 5.2,
                extra: makeBattleStatsExtra({ just_parry: 7 }),
              }),
            },
          }),
        }),
        env,
        ctx,
      );
      expect(resExtra.status).toBe(200);
      const bodyExtra = (await resExtra.json()) as { battleStatsSnapshotsInserted: number };
      expect(bodyExtra.battleStatsSnapshotsInserted).toBe(1);
      expect(purgeCalls).toHaveLength(3);

      // Phase change inserts 1 row even with identical stats.
      const resPhase = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            playSnapshot: {
              capturedAt: 1790000100, // Phase 13
              cfnId: DEFAULT_CFN_ID,
              seasonId: 13,
              characters: [],
              battleStats: makeBattleStatsPayload({
                casual_match_play_count: 3298,
                corner_time_sec: 5.2,
                extra: makeBattleStatsExtra({ just_parry: 7 }),
              }),
            },
          }),
        }),
        env,
        ctx,
      );
      expect(resPhase.status).toBe(200);
      const bodyPhase = (await resPhase.json()) as { battleStatsSnapshotsInserted: number };
      expect(bodyPhase.battleStatsSnapshotsInserted).toBe(1);
      expect(purgeCalls).toHaveLength(4);
    } finally {
      db.close();
    }
  });

  test("rejects invalid/unknown battleStats fields and mismatched pre-normalized CFN ID", async () => {
    const { db, env } = createTestEnv();
    try {
      const badUnknownRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            playSnapshot: {
              capturedAt: 1796000100,
              cfnId: DEFAULT_CFN_ID,
              characters: [],
              battleStats: {
                ...makeBattleStatsPayload(),
                rival_ai_highest_league_rank_txt: "Master",
              },
            },
          }),
        }),
        env,
      );
      expect(badUnknownRes.status).toBe(400);

      const okPreNormRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            archiveMatches: [],
            battleStatsSnapshots: [
              {
                v: 1,
                captured_at: 1796000100,
                phase_id: 14,
                my_cfn_id: DEFAULT_CFN_ID,
                season_id: 14,
                ...makeBattleStatsPayload(),
                raw_source: "buckler-play",
              },
            ],
          }),
        }),
        env,
      );
      expect(okPreNormRes.status).toBe(200);
      const okBody = (await okPreNormRes.json()) as { battleStatsSnapshotsInserted: number };
      expect(okBody.battleStatsSnapshotsInserted).toBe(1);

      const wrongCfnRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            archiveMatches: [],
            battleStatsSnapshots: [
              {
                v: 1,
                captured_at: 1796000200,
                phase_id: 14,
                my_cfn_id: 999999999,
                ...makeBattleStatsPayload({ casual_match_play_count: 3295 }),
                raw_source: "buckler-play",
              },
            ],
          }),
        }),
        env,
      );
      expect(wrongCfnRes.status).toBe(400);
    } finally {
      db.close();
    }
  });

  test("serves auth-guarded keyset-paginated GET /api/export.jsonl?type=play_stats and rejects invalid type", async () => {
    const { db, env } = createTestEnv({
      ALLOWED_EXTENSION_IDS: "abcdefghijklmnopabcdefghijklmnop",
    });
    try {
      const unauthRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/export.jsonl?type=play_stats"),
        env,
      );
      expect(unauthRes.status).toBe(401);

      const badOriginRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/export.jsonl?type=play_stats", {
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            Origin: "https://evil.example.com",
          },
        }),
        env,
      );
      expect(badOriginRes.status).toBe(403);

      const badTypeRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/export.jsonl?type=unknown", {
          headers: { Authorization: `Bearer ${VALID_TOKEN}` },
        }),
        env,
      );
      expect(badTypeRes.status).toBe(400);

      // Insert 5 rows including tied captured_at timestamps.
      const rows = [
        { captured_at: 1796000100, casual: 3294 },
        { captured_at: 1796000100, casual: 3295 },
        { captured_at: 1796000200, casual: 3296 },
        { captured_at: 1796000200, casual: 3297 },
        { captured_at: 1796000300, casual: 3298 },
      ];
      const ingestRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/ingest", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            archiveMatches: [],
            battleStatsSnapshots: rows.map((r) => ({
              v: 1,
              captured_at: r.captured_at,
              phase_id: 14,
              my_cfn_id: DEFAULT_CFN_ID,
              season_id: 14,
              ...makeBattleStatsPayload({ casual_match_play_count: r.casual }),
              raw_source: "buckler-play",
            })),
          }),
        }),
        env,
      );
      expect(ingestRes.status).toBe(200);
      const ingestBody = (await ingestRes.json()) as { battleStatsSnapshotsInserted: number };
      expect(ingestBody.battleStatsSnapshotsInserted).toBe(5);

      const stream = handleExportJsonl(
        db,
        new URL("https://sf6-stats.example.workers.dev/api/export.jsonl?type=play_stats"),
        2,
      );
      const text = await new Response(stream).text();
      const lines = text.trim().split("\n");
      expect(lines).toHaveLength(5);
      const parsed = lines.map((line) => BattleStatsSnapshotSchema.parse(JSON.parse(line)));
      expect(parsed.map((p) => p.casual_match_play_count)).toEqual([3294, 3295, 3296, 3297, 3298]);

      const httpRes = await handleWorkerRequest(
        new Request("https://sf6-stats.example.workers.dev/api/export.jsonl?type=play_stats", {
          headers: { Authorization: `Bearer ${VALID_TOKEN}` },
        }),
        env,
      );
      expect(httpRes.status).toBe(200);
      expect(httpRes.headers.get("Content-Type")).toBe("application/x-ndjson; charset=utf-8");
      expect(httpRes.headers.get("Cache-Control")).toBe("no-store");
    } finally {
      db.close();
    }
  });
});

describe("Append-only tail-slice ingest optimization", () => {
  const postIngest = (env: WorkerEnv, body: unknown) =>
    handleWorkerRequest(
      new Request("https://sf6-stats.example.workers.dev/api/ingest", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${VALID_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      env,
    );

  test("append-only MR ingest, snapshot-only settle, and out-of-order MR backfill stay exact", async () => {
    const { db, env } = createTestEnv();
    try {
      // Initial seed: 2 MR matches.
      await postIngest(env, {
        matches: [
          makeRawMatch({
            replayId: "AO_1",
            uploadedAt: 1796000100,
            myMr: 1500,
            oppMr: 1500,
            win: true,
          }),
          makeRawMatch({
            replayId: "AO_2",
            uploadedAt: 1796000300,
            myMr: 1508,
            oppMr: 1500,
            win: true,
          }),
        ],
      });

      // Append-only MR ingest onto tail (must settle AO_2 -> 1516, +8).
      db.queryCount = 0;
      const appendRes = await postIngest(env, {
        matches: [
          makeRawMatch({
            replayId: "AO_3",
            uploadedAt: 1796000500,
            myMr: 1516,
            oppMr: 1500,
            win: true,
          }),
        ],
      });
      expect(appendRes.status).toBe(200);
      expect(db.queryCount).toBeLessThanOrEqual(8);

      // Snapshot-only /play ingest settles AO_3 -> 1524, +8.
      db.queryCount = 0;
      const snapRes = await postIngest(env, {
        playSnapshot: {
          capturedAt: 1796000600,
          cfnId: DEFAULT_CFN_ID,
          seasonId: 14,
          characters: [
            {
              character_id: 1,
              character_tool_name: "ryu",
              league_info: {
                league_point: 35000,
                league_rank: 36,
                master_rating: 1524,
                master_rating_ranking: 0,
              },
            },
          ],
        },
      });
      expect(snapRes.status).toBe(200);
      expect(db.queryCount).toBeLessThanOrEqual(8);

      let rows = db.db
        .query<
          {
            replay_id: string;
            my_mr_before: number | null;
            my_mr_after: number | null;
            mr_delta: number | null;
          },
          []
        >(
          "SELECT replay_id, my_mr_before, my_mr_after, mr_delta FROM matches ORDER BY played_at ASC",
        )
        .all();
      expect(rows).toEqual([
        { replay_id: "AO_1", my_mr_before: 1500, my_mr_after: 1508, mr_delta: 8 },
        { replay_id: "AO_2", my_mr_before: 1508, my_mr_after: 1516, mr_delta: 8 },
        { replay_id: "AO_3", my_mr_before: 1516, my_mr_after: 1524, mr_delta: 8 },
      ]);

      // Out-of-order historical backfill between AO_1 and AO_2 triggers full-phase fallback.
      const backfillRes = await postIngest(env, {
        matches: [
          makeRawMatch({
            replayId: "AO_MID",
            uploadedAt: 1796000200,
            myMr: 1504,
            oppMr: 1500,
            win: true,
          }),
        ],
      });
      expect(backfillRes.status).toBe(200);

      rows = db.db
        .query<
          {
            replay_id: string;
            my_mr_before: number | null;
            my_mr_after: number | null;
            mr_delta: number | null;
          },
          []
        >(
          "SELECT replay_id, my_mr_before, my_mr_after, mr_delta FROM matches ORDER BY played_at ASC",
        )
        .all();
      expect(rows).toEqual([
        { replay_id: "AO_1", my_mr_before: 1500, my_mr_after: 1504, mr_delta: 4 },
        { replay_id: "AO_MID", my_mr_before: 1504, my_mr_after: 1508, mr_delta: 4 },
        { replay_id: "AO_2", my_mr_before: 1508, my_mr_after: 1516, mr_delta: 8 },
        { replay_id: "AO_3", my_mr_before: 1516, my_mr_after: 1524, mr_delta: 8 },
      ]);
    } finally {
      db.close();
    }
  });

  test("handles mixed MR -> LP -> MR append-only sequence and out-of-order LP backfill", async () => {
    const { db, env } = createTestEnv();
    try {
      await postIngest(env, {
        matches: [
          makeRawMatch({
            replayId: "MIX_MR_1",
            uploadedAt: 1796000100,
            myMr: 1500,
            myLp: 35000,
            oppMr: 1500,
            win: true,
          }),
          makeRawMatch({
            replayId: "MIX_LP_1",
            uploadedAt: 1796000200,
            myMr: 0,
            myLp: 25000,
            myRankCode: 31,
            oppMr: 0,
            oppLp: 25000,
            win: true,
          }),
        ],
      });

      // Append MR after LP: must fetch latest MR row (MIX_MR_1) and settle it to 1508 (+8).
      await postIngest(env, {
        matches: [
          makeRawMatch({
            replayId: "MIX_MR_2",
            uploadedAt: 1796000400,
            myMr: 1508,
            myLp: 35000,
            oppMr: 1500,
            win: true,
          }),
        ],
      });

      const mrRows = db.db
        .query<
          {
            replay_id: string;
            my_mr_before: number | null;
            my_mr_after: number | null;
            mr_delta: number | null;
          },
          []
        >(
          "SELECT replay_id, my_mr_before, my_mr_after, mr_delta FROM matches WHERE rating_type = 'MR' ORDER BY played_at ASC",
        )
        .all();
      expect(mrRows).toEqual([
        { replay_id: "MIX_MR_1", my_mr_before: 1500, my_mr_after: 1508, mr_delta: 8 },
        { replay_id: "MIX_MR_2", my_mr_before: 1508, my_mr_after: null, mr_delta: null },
      ]);

      // Append LP match after MIX_LP_1: settles MIX_LP_1 -> 25050 (+50).
      await postIngest(env, {
        matches: [
          makeRawMatch({
            replayId: "MIX_LP_2",
            uploadedAt: 1796000500,
            myMr: 0,
            myLp: 25050,
            myRankCode: 31,
            oppMr: 0,
            oppLp: 25000,
            win: true,
          }),
        ],
      });

      // Out-of-order LP backfill between MIX_LP_1 and MIX_LP_2.
      await postIngest(env, {
        matches: [
          makeRawMatch({
            replayId: "MIX_LP_MID",
            uploadedAt: 1796000300,
            myMr: 0,
            myLp: 25020,
            myRankCode: 31,
            oppMr: 0,
            oppLp: 25000,
            win: true,
          }),
        ],
      });

      const lpRows = db.db
        .query<
          {
            replay_id: string;
            my_lp_before: number | null;
            my_lp_after: number | null;
            lp_delta: number | null;
          },
          []
        >(
          "SELECT replay_id, my_lp_before, my_lp_after, lp_delta FROM matches WHERE rating_type = 'LP' ORDER BY played_at ASC",
        )
        .all();
      expect(lpRows).toEqual([
        { replay_id: "MIX_LP_1", my_lp_before: 25000, my_lp_after: 25020, lp_delta: 20 },
        { replay_id: "MIX_LP_MID", my_lp_before: 25020, my_lp_after: 25050, lp_delta: 30 },
        { replay_id: "MIX_LP_2", my_lp_before: 25050, my_lp_after: null, lp_delta: null },
      ]);
    } finally {
      db.close();
    }
  });
});
