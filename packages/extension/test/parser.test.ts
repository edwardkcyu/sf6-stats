import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BucklerRawMatchSchema } from "@sf6-stats/shared";
import { buildExtension } from "../build";
import {
  buildBattlelogDataUrl,
  buildBattlelogPageUrl,
  extractNextDataContext,
  extractNextDataFromHtmlText,
  inspectMrCalibration,
  isBucklerDataUrl,
  isBucklerUrl,
  isLoopbackServerUrl,
  parseBattlelogPagePayload,
  parseBucklerProfileUrl,
  type BucklerRawMatchLike,
} from "../src/parser";
import {
  buildCaptureBatch,
  computePacedDelayMs,
  deliverCaptureBatch,
  paginateBucklerBattlelog,
} from "../src/sync";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function makeRawMatch(params: {
  replayId: string;
  uploadedAt: number;
  myMr: number;
  oppMr: number;
  win: boolean;
  mySide?: 1 | 2;
  myCharId?: number;
}): BucklerRawMatchLike {
  const myInfo = {
    player: { short_id: 1155748759, fighter_id: "RyuMain" },
    character_id: params.myCharId ?? 1,
    character_tool_name: "ryu",
    battle_input_type: 0,
    master_rating: params.myMr,
    league_point: 32000,
    round_results: params.win ? [1, 6] : [0, 0],
  };
  const oppInfo = {
    player: { short_id: 2948103741, fighter_id: "KenRival" },
    character_id: 10,
    character_tool_name: "ken",
    battle_input_type: 0,
    master_rating: params.oppMr,
    league_point: 31000,
    round_results: params.win ? [0, 0] : [1, 1],
  };

  const side = params.mySide ?? 1;
  return {
    replay_id: params.replayId,
    replay_battle_type: 1,
    uploaded_at: params.uploadedAt,
    player1_info: side === 1 ? myInfo : oppInfo,
    player2_info: side === 1 ? oppInfo : myInfo,
  };
}

describe("Buckler URL & __NEXT_DATA__ parser", () => {
  test("validates Buckler page, _next/data, and loopback server URLs", () => {
    expect(
      isBucklerUrl("https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank"),
    ).toBe(true);
    expect(isBucklerUrl("https://www.streetfighter.com/6/buckler")).toBe(true);
    expect(isBucklerUrl("https://evil.example.com/6/buckler/en/profile/1155748759")).toBe(false);

    const dataUrl = buildBattlelogDataUrl({
      buildId: "build-abc123",
      locale: "en",
      cfnId: 1155748759,
      page: 2,
    });
    expect(dataUrl).toBe(
      "https://www.streetfighter.com/6/buckler/_next/data/build-abc123/en/profile/1155748759/battlelog/rank.json?sid=1155748759&page=2",
    );
    expect(isBucklerDataUrl(dataUrl)).toBe(true);
    expect(isBucklerDataUrl("https://www.streetfighter.com/6/buckler/en/profile/1155748759")).toBe(
      false,
    );
    expect(isBucklerDataUrl("https://attacker.test/6/buckler/_next/data/x/rank.json")).toBe(false);

    expect(isLoopbackServerUrl("http://127.0.0.1:47654")).toBe(true);
    expect(isLoopbackServerUrl("http://localhost:47654")).toBe(true);
    expect(isLoopbackServerUrl("http://[::1]:47654")).toBe(true);
    expect(isLoopbackServerUrl("https://127.0.0.1:47654")).toBe(false);
    expect(isLoopbackServerUrl("http://192.168.1.50:47654")).toBe(false);
  });

  test("parses Buckler profile URLs and builds battlelog page URL", () => {
    expect(
      parseBucklerProfileUrl(
        "https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank?page=3",
      ),
    ).toEqual({
      locale: "en",
      cfnId: 1155748759,
      isBattlelogRank: true,
      page: 3,
    });

    expect(buildBattlelogPageUrl(1155748759, "en")).toBe(
      "https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank",
    );
  });

  test("extracts __NEXT_DATA__ context and validates battlelog payloads", () => {
    const m1 = makeRawMatch({
      replayId: "RPL_001",
      uploadedAt: 1795730400,
      myMr: 1684,
      oppMr: 1700,
      win: true,
    });
    const nextData = {
      buildId: "next-build-42",
      locale: "en",
      query: { sid: "1155748759", page: "1" },
      props: {
        pageProps: {
          current_page: 1,
          total_page: 4,
          fighter_banner_info: {
            favorite_character_league_info: {
              master_rating: 1684,
            },
          },
          replay_list: [m1],
        },
      },
    };

    const ctx = extractNextDataFromHtmlText(JSON.stringify(nextData));
    expect(ctx.buildId).toBe("next-build-42");
    expect(ctx.cfnId).toBe(1155748759);
    expect(ctx.currentPage).toBe(1);
    expect(ctx.totalPages).toBe(4);
    expect(ctx.profileCurrentMr).toBe(1684);
    expect(ctx.initialReplayList).toHaveLength(1);
    expect(() => BucklerRawMatchSchema.parse(ctx.initialReplayList![0])).not.toThrow();

    const parsedDataRoute = parseBattlelogPagePayload({
      pageProps: {
        current_page: 2,
        total_page: 4,
        replay_list: [m1],
      },
    });
    expect(parsedDataRoute.currentPage).toBe(2);
    expect(parsedDataRoute.totalPages).toBe(4);
    expect(parsedDataRoute.matches).toHaveLength(1);

    expect(() => extractNextDataContext({})).toThrow("missing buildId");
    expect(() => extractNextDataFromHtmlText("{bad json")).toThrow();
  });

  test("inspectMrCalibration distinguishes post-match, pre-match, and inconclusive snapshots", () => {
    // Post-match: match 1 win -> 1508, match 2 win -> 1516, match 3 loss -> 1508, header = 1508
    const postMatches = [
      makeRawMatch({ replayId: "M3", uploadedAt: 300, myMr: 1508, oppMr: 1516, win: false }),
      makeRawMatch({ replayId: "M2", uploadedAt: 200, myMr: 1516, oppMr: 1508, win: true }),
      makeRawMatch({ replayId: "M1", uploadedAt: 100, myMr: 1508, oppMr: 1500, win: true }),
    ];
    const postReport = inspectMrCalibration(postMatches, {
      trackedCfnId: 1155748759,
      profileCurrentMr: 1508,
    });
    expect(postReport.inferredTiming).toBe("post-match");
    expect(postReport.headerMatchesNewest).toBe(true);
    expect(postReport.postMatchConsistent).toBe(2);

    // Pre-match: match 1 (1500, win) -> match 2 (1508, win) -> match 3 (1516, loss), header = 1508
    const preMatches = [
      makeRawMatch({ replayId: "P3", uploadedAt: 300, myMr: 1516, oppMr: 1516, win: false }),
      makeRawMatch({ replayId: "P2", uploadedAt: 200, myMr: 1508, oppMr: 1500, win: true }),
      makeRawMatch({ replayId: "P1", uploadedAt: 100, myMr: 1500, oppMr: 1500, win: true }),
    ];
    const preReport = inspectMrCalibration(preMatches, {
      trackedCfnId: 1155748759,
      profileCurrentMr: 1508,
    });
    expect(preReport.inferredTiming).toBe("pre-match");
    expect(preReport.headerMatchesNewest).toBe(false);
    expect(preReport.preMatchConsistent).toBe(2);

    const emptyReport = inspectMrCalibration([], { trackedCfnId: 1155748759 });
    expect(emptyReport.inferredTiming).toBe("inconclusive");
  });
});

describe("Buckler pagination & delivery engine", () => {
  test("reuses page 1, paces subsequent fetches >= 2500ms, deduplicates, and early-exits on known replay_id", async () => {
    const delays: number[] = [];
    const fetchedUrls: string[] = [];

    const page1 = [
      makeRawMatch({ replayId: "NEW_3", uploadedAt: 300, myMr: 1620, oppMr: 1600, win: true }),
      makeRawMatch({ replayId: "NEW_2", uploadedAt: 200, myMr: 1612, oppMr: 1610, win: true }),
    ];
    const page2 = [
      makeRawMatch({ replayId: "NEW_2", uploadedAt: 200, myMr: 1612, oppMr: 1610, win: true }),
      makeRawMatch({ replayId: "NEW_1", uploadedAt: 150, myMr: 1604, oppMr: 1600, win: true }),
      makeRawMatch({ replayId: "KNOWN_0", uploadedAt: 100, myMr: 1596, oppMr: 1600, win: false }),
      makeRawMatch({ replayId: "OLDER_IGNORED", uploadedAt: 90, myMr: 1604, oppMr: 1600, win: true }),
    ];

    const result = await paginateBucklerBattlelog({
      buildId: "build-xyz",
      cfnId: 1155748759,
      locale: "en",
      maxPages: 10,
      baseDelayMs: 2500,
      jitterMs: 500,
      knownReplayIds: new Set(["KNOWN_0"]),
      initialPage1: { matches: page1, totalPages: 5 },
      sleep: async (ms) => {
        delays.push(ms);
      },
      random: () => 0.5,
      fetchPage: async (url, page) => {
        fetchedUrls.push(url);
        if (page === 2) {
          return { pageProps: { current_page: 2, total_page: 5, replay_list: page2 } };
        }
        return { pageProps: { current_page: page, total_page: 5, replay_list: [] } };
      },
    });

    // Page 1 was reused; only page 2 was fetched; page 3 was never fetched due to KNOWN_0.
    expect(fetchedUrls).toHaveLength(1);
    expect(fetchedUrls[0]).toContain("page=2");
    expect(delays).toEqual([]); // Only 1 network fetch happened, so no inter-fetch sleep needed.
    expect(result.pagesFetched).toBe(1);
    expect(result.pagesProcessed).toBe(2);
    expect(result.earlyExitHit).toBe(true);
    expect(result.stopReason).toBe("early_exit_known_replay");
    // KNOWN_0 skipped, NEW_2 deduplicated across pages, OLDER_IGNORED skipped or retained?
    // Boundary page keeps unseen matches while skipping KNOWN_0.
    expect(result.matches.map((m) => m.replay_id)).toEqual([
      "NEW_3",
      "NEW_2",
      "NEW_1",
      "OLDER_IGNORED",
    ]);
  });

  test("applies >= 2500ms jittered delay between multiple network page fetches", async () => {
    const delays: number[] = [];
    expect(computePacedDelayMs(2500, 500, () => 0)).toBe(2500);
    expect(computePacedDelayMs(2500, 500, () => 0.999)).toBe(3000);

    const result = await paginateBucklerBattlelog({
      buildId: "build-xyz",
      maxPages: 3,
      baseDelayMs: 2500,
      jitterMs: 500,
      sleep: async (ms) => {
        delays.push(ms);
      },
      random: () => 0.4,
      fetchPage: async (_url, page) => ({
        pageProps: {
          current_page: page,
          total_page: 3,
          replay_list: [
            makeRawMatch({
              replayId: `P${page}`,
              uploadedAt: 1000 - page * 10,
              myMr: 1600,
              oppMr: 1600,
              win: true,
            }),
          ],
        },
      }),
    });

    expect(result.pagesFetched).toBe(3);
    expect(result.stopReason).toBe("total_pages_reached");
    expect(delays).toHaveLength(2);
    expect(delays.every((ms) => ms >= 2500 && ms <= 3000)).toBe(true);
  });

  test("deliverCaptureBatch handles server POST, offline fallback download, and 4xx backup", async () => {
    const pagination = {
      matches: [
        makeRawMatch({ replayId: "DEL_1", uploadedAt: 500, myMr: 1650, oppMr: 1640, win: true }),
      ],
      pagesFetched: 1,
      pagesProcessed: 1,
      earlyExitHit: false,
      stopReason: "total_pages_reached" as const,
    };
    const batch = buildCaptureBatch({
      cfnId: 1155748759,
      locale: "en",
      pagination,
      profileCurrentMr: 1650,
      now: new Date("2026-12-03T01:02:03.000Z"),
    });

    // 1. Server POST succeeds
    const downloads1: Array<{ filename: string; text: string }> = [];
    const okResult = await deliverCaptureBatch(batch, {
      mode: "auto",
      serverUrl: "http://127.0.0.1:47654/",
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            status: "ok",
            receivedCount: 1,
            normalizedCount: 1,
            skippedNonRanked: 0,
            skippedOtherPlayer: 0,
            insertedCount: 1,
            duplicateCount: 0,
            archivedCount: 1,
            totalMatches: 1,
            sessionsCount: 1,
            setsCount: 1,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as unknown as typeof fetch,
      downloadBatch: async (filename, text) => {
        downloads1.push({ filename, text });
      },
      now: new Date("2026-12-03T01:02:03.000Z"),
    });
    expect(okResult.ok).toBe(true);
    expect(okResult.delivery).toBe("server");
    expect(okResult.ingestResponse?.insertedCount).toBe(1);
    expect(downloads1).toHaveLength(0);

    // 2. Server unreachable -> falls back to download
    const downloads2: Array<{ filename: string; text: string }> = [];
    const fallbackResult = await deliverCaptureBatch(batch, {
      mode: "auto",
      serverUrl: "http://127.0.0.1:47654",
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
      downloadBatch: async (filename, text) => {
        downloads2.push({ filename, text });
      },
      now: new Date("2026-12-03T01:02:03.000Z"),
    });
    expect(fallbackResult.ok).toBe(true);
    expect(fallbackResult.delivery).toBe("download");
    expect(fallbackResult.filename).toBe("buckler_batch_20261203T010203Z.json");
    expect(downloads2).toHaveLength(1);
    expect(JSON.parse(downloads2[0]!.text).matches).toHaveLength(1);

    // 3. Server rejects with HTTP 400 -> saves backup download and reports failure
    const downloads3: Array<{ filename: string; text: string }> = [];
    const errorResult = await deliverCaptureBatch(batch, {
      mode: "auto",
      serverUrl: "http://127.0.0.1:47654",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: "Schema mismatch" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        })) as unknown as typeof fetch,
      downloadBatch: async (filename, text) => {
        downloads3.push({ filename, text });
      },
      now: new Date("2026-12-03T01:02:03.000Z"),
    });
    expect(errorResult.ok).toBe(false);
    expect(errorResult.delivery).toBe("download");
    expect(errorResult.error).toContain("Schema mismatch");
    expect(downloads3).toHaveLength(1);
  });
});

describe("Extension Bun.build() bundle", () => {
  test("builds valid MV3 manifest, CSP-clean popup, and compact bookmarklet", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "sf6-ext-build-"));
    tempDirs.push(outDir);

    const buildResult = await buildExtension(outDir);
    expect(buildResult.files).toHaveLength(8);
    expect(buildResult.bookmarkletBytes).toBeGreaterThan(500);
    // Must stay compact (no Zod schema library pulled into browser bundle).
    expect(buildResult.bookmarkletBytes).toBeLessThan(25_000);

    const manifest = (await Bun.file(join(outDir, "manifest.json")).json()) as {
      manifest_version: number;
      permissions: string[];
      host_permissions: string[];
      action: { default_popup: string };
      background: { service_worker: string };
      content_scripts: Array<{ js: string[] }>;
      icons?: unknown;
    };
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.icons).toBeUndefined();
    expect(manifest.permissions).toEqual(["tabs", "storage", "downloads"]);
    expect(manifest.host_permissions).toContain("https://www.streetfighter.com/6/buckler/*");
    expect(manifest.host_permissions).not.toContain("<all_urls>");
    expect(await Bun.file(join(outDir, manifest.action.default_popup)).exists()).toBe(true);
    expect(await Bun.file(join(outDir, manifest.background.service_worker)).exists()).toBe(true);
    expect(await Bun.file(join(outDir, manifest.content_scripts[0]!.js[0]!)).exists()).toBe(true);

    const popupHtml = await Bun.file(join(outDir, "popup.html")).text();
    expect(popupHtml).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(popupHtml).not.toMatch(/\son[a-z]+\s*=/i);

    const bookmarkletUrl = (await Bun.file(join(outDir, "bookmarklet.url.txt")).text()).trim();
    expect(bookmarkletUrl.startsWith("javascript:")).toBe(true);
    expect(() => decodeURIComponent(bookmarkletUrl.slice("javascript:".length))).not.toThrow();
  });
});
