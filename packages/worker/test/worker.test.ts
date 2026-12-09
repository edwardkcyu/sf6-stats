import { describe, expect, test } from "bun:test";
import { ArchiveMatchSchema, DEFAULT_CFN_ID, RatingSnapshotSchema } from "@sf6-stats/shared";
import type { WorkerEnv } from "../src/env";
import { handleWorkerRequest } from "../src/index";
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
    const { db, env } = createTestEnv({ ALLOWED_EXTENSION_IDS: "abcdefghijklmnopabcdefghijklmnop" });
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
      expect(body1.tailSettlements.some((t) => t.replayId === "P14_MR_2" && t.status === "settled" && t.delta === 8)).toBe(true);

      // Verify Phase 13 match did NOT diff MR against Phase 14 match.
      const p13Row = await db
        .prepare("SELECT my_mr_before, my_mr_after, mr_delta FROM matches WHERE replay_id = ?")
        .bind("P13_MR_1")
        .first<{ my_mr_before: number | null; my_mr_after: number | null; mr_delta: number | null }>();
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
        .first<{ my_lp_before: number | null; my_lp_after: number | null; lp_delta: number | null }>();
      expect(p13Lp?.my_lp_before).toBe(24000);
      expect(p13Lp?.my_lp_after).toBe(24050);
      expect(p13Lp?.lp_delta).toBe(50);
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
        rows: Array<{ replayId: string; oppLatestName: string; oppAliasCount: number; oppLifeGames: number }>;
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
        rows: Array<{ replayId: string; oppLatestName: string; oppAliasCount: number; oppLifeGames: number }>;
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
        summary: { totalMatches: number; pinnedRival: { cfnId: number; latestName: string; lifeGames: number } | null };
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
});
