import { describe, expect, test } from "bun:test";
import { DEFAULT_CFN_ID, localDayEpochBounds } from "@sf6-stats/shared";
import type { WorkerEnv } from "../src/env";
import { handleWorkerRequest } from "../src/index";
import { createMigratedTestDb } from "./d1-adapter";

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
