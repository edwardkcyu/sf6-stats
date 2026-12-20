import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CFN_ID,
  MATCH_RESULT,
  RANK_CODE,
  type ArchiveMatch,
  type PhaseDefinition,
} from "@sf6-stats/shared";
import { openDatabase, seedPhases } from "../src/db";
import { reconstructDatabase } from "../src/engine";
import { createIngestHandler, getOverlaySnapshot, renderOverlayHtml } from "../src/ingest";

const TEST_PHASES: PhaseDefinition[] = [
  {
    phaseId: 14,
    season: 4,
    name: "Phase 14",
    patchVersion: "4.02",
    startsAt: 1793491200,
    endsAt: null,
    startsAtIso: "2026-11-01T00:00:00Z",
    endsAtIso: null,
  },
];

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sf6-overlay-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function makeMatch(overrides: Partial<ArchiveMatch> = {}): ArchiveMatch {
  return {
    v: 1,
    replay_id: "OVL_RPL_001",
    played_at: 1795730400,
    phase_id: 14,
    my_cfn_id: DEFAULT_CFN_ID,
    my_char_id: "ryu",
    my_control_type: "classic",
    my_side: 1,
    result: MATCH_RESULT.WIN,
    rounds_won: 2,
    rounds_lost: 1,
    round_finishes: ["W:KO", "L:OD", "W:SA3"],
    rating_type: "MR",
    my_mr_reported: 1650,
    my_lp_reported: null,
    my_rank_code: RANK_CODE.HIGH_MASTER,
    opp_cfn_id: 2948103741,
    opp_name: "SecretStreamRivalName",
    opp_char_id: "ken",
    opp_control_type: "classic",
    opp_mr: 1680,
    opp_lp: null,
    opp_rank_code: RANK_CODE.HIGH_MASTER,
    raw_source: "buckler-ext",
    ingested_at: 1795731000,
    ...overrides,
  };
}

describe("OBS overlay snapshot & HTML renderer", () => {
  test("getOverlaySnapshot returns empty state on cold DB", () => {
    const db = openDatabase({ path: ":memory:" });
    try {
      seedPhases(db, TEST_PHASES);
      const snapshot = getOverlaySnapshot(db);
      expect(snapshot.status).toBe("empty");
      expect(snapshot.charId).toBe("ryu");
      expect(snapshot.matchesPlayed).toBe(0);
      expect(snapshot.lastMatch).toBeNull();
      expect(snapshot.streak).toBeNull();
    } finally {
      db.close();
    }
  });

  test("getOverlaySnapshot computes session W-L, MR delta, streak, and omits private notes & opponent name", () => {
    const db = openDatabase({ path: ":memory:" });
    try {
      seedPhases(db, TEST_PHASES);
      reconstructDatabase(db, {
        additionalMatches: [
          makeMatch({
            replay_id: "OVL_1",
            played_at: 1795730000,
            result: MATCH_RESULT.LOSS,
            rounds_won: 1,
            rounds_lost: 2,
            my_mr_reported: 1650,
          }),
          makeMatch({
            replay_id: "OVL_2",
            played_at: 1795730300,
            result: MATCH_RESULT.WIN,
            rounds_won: 2,
            rounds_lost: 0,
            my_mr_reported: 1642,
          }),
          makeMatch({
            replay_id: "OVL_3",
            played_at: 1795730600,
            result: MATCH_RESULT.WIN,
            rounds_won: 2,
            rounds_lost: 1,
            my_mr_reported: 1651,
            opp_char_id: "akuma",
            opp_control_type: "modern",
            opp_name: "PrivateFighterAlias",
          }),
        ],
      });

      // Attach private notes in DB and confirm overlay never exposes them.
      db.query(
        "UPDATE sessions SET focus_goal = 'SECRET_GOAL', notes = 'SECRET_SESSION_NOTE'",
      ).run();
      db.query("UPDATE matches SET notes = 'SECRET_MATCH_NOTE'").run();

      const snapshot = getOverlaySnapshot(db, { charId: "ryu", phaseId: 14 });
      expect(snapshot.status).toBe("active");
      expect(snapshot.wins).toBe(2);
      expect(snapshot.losses).toBe(1);
      expect(snapshot.draws).toBe(0);
      expect(snapshot.winRatePct).toBe(66.7);
      expect(snapshot.startMr).toBe(1650);
      expect(snapshot.peakMr).toBe(1651);
      expect(snapshot.streak).toEqual({ type: "W", count: 2 });
      expect(snapshot.lastMatch?.oppCharDisplayName).toBe("Akuma");
      expect(snapshot.lastMatch?.oppControlType).toBe("modern");

      const serialized = JSON.stringify(snapshot);
      expect(serialized).not.toContain("SECRET_GOAL");
      expect(serialized).not.toContain("SECRET_SESSION_NOTE");
      expect(serialized).not.toContain("SECRET_MATCH_NOTE");
      expect(serialized).not.toContain("PrivateFighterAlias");
    } finally {
      db.close();
    }
  });

  test("renderOverlayHtml emits unique CSP nonces, Trusted Types directive, forced-colors, and zero innerHTML", () => {
    const db = openDatabase({ path: ":memory:" });
    try {
      seedPhases(db, TEST_PHASES);
      reconstructDatabase(db, {
        additionalMatches: [
          makeMatch({
            replay_id: "OVL_LP_1",
            rating_type: "LP",
            my_mr_reported: null,
            my_lp_reported: 24500,
            my_rank_code: RANK_CODE.DIAMOND_5,
            opp_mr: null,
            opp_lp: 24600,
            opp_rank_code: RANK_CODE.DIAMOND_5,
          }),
        ],
      });

      const snapshot = getOverlaySnapshot(db);
      const first = renderOverlayHtml(snapshot, { pollMs: 2500, theme: "transparent" });
      const second = renderOverlayHtml(snapshot, { pollMs: 2500, theme: "transparent" });

      expect(first.nonce).not.toBe(second.nonce);
      expect(first.csp).toContain(`script-src 'nonce-${first.nonce}' 'strict-dynamic'`);
      expect(first.csp).toContain("require-trusted-types-for 'script'");
      expect(first.csp).toContain("frame-ancestors 'none'");
      expect(first.html).toContain('data-theme="transparent"');
      expect(first.html).toContain('data-poll-ms="2500"');
      expect(first.html).toContain("@media (forced-colors: active)");
      expect(first.html).not.toContain("innerHTML");
      expect(first.html).not.toContain("outerHTML");
    } finally {
      db.close();
    }
  });
});

describe("Bun.serve() /overlay & /overlay/data routes", () => {
  test("serves /overlay HTML + /overlay/data JSON and updates live after POST /ingest", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "sf6_stats.db");
    const archiveDir = join(dir, "archive");

    const handle = await createIngestHandler({
      port: 47654,
      dbPath,
      archiveDir,
      phases: TEST_PHASES,
    });

    try {
      const htmlRes = await handle.fetch(new Request(`${handle.url}/overlay?poll=2000&theme=dark`));
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("content-type")).toContain("text/html");
      expect(htmlRes.headers.get("content-security-policy")).toContain(
        "require-trusted-types-for 'script'",
      );
      expect(htmlRes.headers.get("x-frame-options")).toBe("DENY");
      expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
      const html = await htmlRes.text();
      expect(html).toContain('data-endpoint="/overlay/data?char=ryu"');
      expect(html).toContain('data-poll-ms="2000"');

      const emptyDataRes = await handle.fetch(
        new Request(`${handle.url}/overlay/data`, {
          headers: { Origin: handle.url },
        }),
      );
      expect(emptyDataRes.status).toBe(200);
      const emptyData = (await emptyDataRes.json()) as { status: string; matchesPlayed: number };
      expect(emptyData.status).toBe("empty");
      expect(emptyData.matchesPlayed).toBe(0);

      // Self-origin must remain blocked on /ingest while allowed on /overlay/data.
      const blockedIngest = await handle.fetch(
        new Request(`${handle.url}/ingest`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: handle.url,
          },
          body: JSON.stringify([]),
        }),
      );
      expect(blockedIngest.status).toBe(403);

      // Ingest a match via extension origin and verify /overlay/data updates live.
      const ingestRes = await handle.fetch(
        new Request(`${handle.url}/ingest`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://www.streetfighter.com",
          },
          body: JSON.stringify([
            {
              replay_id: "OVL_LIVE_001",
              replay_battle_type: 1,
              uploaded_at: 1795730400,
              player1_info: {
                player: { short_id: DEFAULT_CFN_ID, fighter_id: "EdRyuMain" },
                character_id: 1,
                character_tool_name: "ryu",
                battle_input_type: 0,
                master_rating: 1684,
                master_rating_ranking: 0,
                league_point: 38210,
                league_rank: 37,
                round_results: [1, 1],
              },
              player2_info: {
                player: { short_id: 2948103741, fighter_id: "KenMainJP" },
                character_id: 10,
                character_tool_name: "ken",
                battle_input_type: 0,
                master_rating: 1702,
                master_rating_ranking: 0,
                league_point: 41200,
                league_rank: 38,
                round_results: [0, 0],
              },
            },
          ]),
        }),
      );
      expect(ingestRes.status).toBe(200);

      const liveDataRes = await handle.fetch(new Request(`${handle.url}/overlay/data?char=ryu`));
      expect(liveDataRes.status).toBe(200);
      const liveData = (await liveDataRes.json()) as {
        status: string;
        wins: number;
        losses: number;
        lastMatch: { oppCharDisplayName: string } | null;
      };
      expect(liveData.status).toBe("active");
      expect(liveData.wins).toBe(1);
      expect(liveData.losses).toBe(0);
      expect(liveData.lastMatch?.oppCharDisplayName).toBe("Ken");

      // Query validation & method enforcement.
      expect((await handle.fetch(new Request(`${handle.url}/overlay?poll=500`))).status).toBe(400);
      expect((await handle.fetch(new Request(`${handle.url}/overlay?theme=neon`))).status).toBe(
        400,
      );
      expect((await handle.fetch(new Request(`${handle.url}/overlay?phase=-1`))).status).toBe(400);
      expect(
        (await handle.fetch(new Request(`${handle.url}/overlay`, { method: "POST" }))).status,
      ).toBe(405);
    } finally {
      await handle.close();
    }
  });
});
