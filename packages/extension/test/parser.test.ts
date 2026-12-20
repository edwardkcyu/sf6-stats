import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BucklerRawMatchSchema, PlaySnapshotPayloadSchema } from "@sf6-stats/shared";
import { buildExtension } from "../build";
import {
  buildBattlelogDataUrl,
  buildBattlelogPageUrl,
  buildPlayDataUrl,
  extractNextDataContext,
  extractNextDataFromHtmlDocument,
  extractNextDataFromHtmlText,
  extractNextDataScriptText,
  inspectMrCalibration,
  isAllowedServerUrl,
  isBucklerDataUrl,
  isBucklerLoginRedirectUrl,
  isBucklerUrl,
  isLoopbackServerUrl,
  isRemoteHttpsServerUrl,
  normalizeServerUrl,
  parseBattlelogPagePayload,
  parseBucklerProfileUrl,
  parsePlayPagePayload,
  resolveIngestApiBaseUrl,
  type BucklerRawMatchLike,
} from "../src/parser";
import {
  buildCaptureBatch,
  computePacedDelayMs,
  deliverCaptureBatch,
  fetchBucklerPlaySnapshot,
  fetchKnownReplayIds,
  hasDeliverableCaptureData,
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
    expect(isLoopbackServerUrl("http://user:pass@127.0.0.1:47654")).toBe(false);

    expect(isRemoteHttpsServerUrl("https://sf6-stats.edwardkcyu.workers.dev")).toBe(true);
    expect(isRemoteHttpsServerUrl("https://sf6-stats.example.com/api")).toBe(true);
    expect(isRemoteHttpsServerUrl("http://sf6-stats.edwardkcyu.workers.dev")).toBe(false);
    expect(isRemoteHttpsServerUrl("https://user@sf6-stats.edwardkcyu.workers.dev")).toBe(false);
    expect(isRemoteHttpsServerUrl("https://sf6-stats.edwardkcyu.workers.dev?foo=bar")).toBe(false);

    expect(isAllowedServerUrl("https://sf6-stats.edwardkcyu.workers.dev/")).toBe(true);
    expect(isAllowedServerUrl("http://127.0.0.1:47654")).toBe(true);
    expect(isAllowedServerUrl("http://example.com")).toBe(false);

    expect(normalizeServerUrl(" https://sf6-stats.edwardkcyu.workers.dev/// ")).toBe(
      "https://sf6-stats.edwardkcyu.workers.dev",
    );
    expect(resolveIngestApiBaseUrl("https://sf6-stats.edwardkcyu.workers.dev/")).toBe(
      "https://sf6-stats.edwardkcyu.workers.dev/api",
    );
    expect(resolveIngestApiBaseUrl("https://sf6-stats.edwardkcyu.workers.dev/api/")).toBe(
      "https://sf6-stats.edwardkcyu.workers.dev/api",
    );
    expect(resolveIngestApiBaseUrl("http://127.0.0.1:47654/")).toBe("http://127.0.0.1:47654");
    expect(resolveIngestApiBaseUrl("http://127.0.0.1:8787/api/")).toBe("http://127.0.0.1:8787/api");

    expect(isBucklerLoginRedirectUrl("https://cid.capcom.com/en/login")).toBe(true);
    expect(isBucklerLoginRedirectUrl("https://www.streetfighter.com/6/buckler/en/auth/login")).toBe(
      true,
    );
    expect(
      isBucklerLoginRedirectUrl(
        "https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank",
      ),
    ).toBe(false);

    const htmlWithNextData = `<!doctype html><html><body><script id="__NEXT_DATA__" type="application/json">{"buildId":"b-html-1","locale":"en","query":{"sid":"1155748759"},"props":{"pageProps":{"replay_list":[]}}}</script></body></html>`;
    expect(extractNextDataScriptText(htmlWithNextData)).toContain("b-html-1");
    expect(extractNextDataFromHtmlDocument(htmlWithNextData).buildId).toBe("b-html-1");
    expect(extractNextDataScriptText("<html><body>no next data</body></html>")).toBeNull();
    expect(() => extractNextDataFromHtmlDocument("<html><body>no next data</body></html>")).toThrow(
      /session may have expired/i,
    );
  });

  test("parses Buckler profile URLs and builds battlelog and play URLs", () => {
    expect(
      parseBucklerProfileUrl(
        "https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank?page=3",
      ),
    ).toEqual({
      locale: "en",
      cfnId: 1155748759,
      isBattlelogRank: true,
      isPlayPage: false,
      page: 3,
    });

    expect(
      parseBucklerProfileUrl("https://www.streetfighter.com/6/buckler/en/profile/1155748759/play"),
    ).toEqual({
      locale: "en",
      cfnId: 1155748759,
      isBattlelogRank: false,
      isPlayPage: true,
      page: null,
    });

    expect(
      parseBucklerProfileUrl("https://www.streetfighter.com/6/buckler/ja/profile/1155748759/play/"),
    ).toEqual({
      locale: "ja",
      cfnId: 1155748759,
      isBattlelogRank: false,
      isPlayPage: true,
      page: null,
    });

    expect(
      parseBucklerProfileUrl("https://www.streetfighter.com/6/buckler/en/profile/1155748759"),
    ).toEqual({
      locale: "en",
      cfnId: 1155748759,
      isBattlelogRank: false,
      isPlayPage: false,
      page: null,
    });

    expect(
      parseBucklerProfileUrl(
        "https://www.streetfighter.com/6/buckler/en/profile/1155748759/playground",
      ),
    ).toBeNull();

    expect(buildBattlelogPageUrl(1155748759, "en")).toBe(
      "https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank",
    );

    const playDataUrl = buildPlayDataUrl({
      buildId: "build-abc123",
      locale: "en",
      cfnId: 1155748759,
    });
    expect(playDataUrl).toBe(
      "https://www.streetfighter.com/6/buckler/_next/data/build-abc123/en/profile/1155748759/play.json?sid=1155748759",
    );
    expect(isBucklerDataUrl(playDataUrl)).toBe(true);
    expect(() => buildPlayDataUrl({ buildId: "../bad", cfnId: 1155748759 })).toThrow();
    expect(() => buildPlayDataUrl({ buildId: "build-abc123", cfnId: 0 })).toThrow();
  });

  test("parses Buckler /play.json payload with sentinel filtering, alias normalization, and shared schema parity", () => {
    const fixedNow = new Date("2026-12-07T01:02:03.000Z");
    const parsed = parsePlayPagePayload(
      {
        pageProps: {
          sid: "1155748759",
          fighter_banner_info: {
            favorite_character_league_info: {
              master_rating: 1253,
              league_point: 35172,
            },
          },
          play: {
            current_season_id: 14,
            season_ids: [13, 14],
            character_league_infos: [
              {
                character_id: 1,
                character_tool_name: "ryu",
                character_name: "RYU",
                is_played: true,
                extra_cosmetic_field: "ignored",
                league_info: {
                  league_point: 35172,
                  league_rank: 36,
                  master_league: 36,
                  master_rating: 1253,
                  master_rating_ranking: 531524,
                },
              },
              {
                character_id: 4,
                character_tool_name: "chunli",
                is_played: true,
                league_info: {
                  league_point: -1,
                  league_rank: 39,
                  master_league: 0,
                  master_rating: 0,
                  master_rating_ranking: 0,
                },
              },
              {
                character_id: 254,
                character_tool_name: "random",
                is_played: false,
                league_info: {
                  league_point: -1,
                  league_rank: 39,
                  master_league: 0,
                  master_rating: 0,
                },
              },
              {
                character_id: 253,
                character_tool_name: "all",
                is_played: false,
                league_info: {
                  league_point: -1,
                  league_rank: 39,
                  master_league: 0,
                  master_rating: 0,
                },
              },
              {
                character_id: 22,
                character_tool_name: "gouki",
                is_played: true,
                league_info: {
                  league_point: 31000,
                  league_rank: 36,
                  master_league: 37,
                  master_rating: 1620,
                  master_rating_ranking: 12000,
                },
              },
              {
                character_id: 26,
                character_tool_name: "vega",
                is_played: true,
                league_info: {
                  league_point: 24500,
                  league_rank: 35,
                  master_league: 0,
                  master_rating: 0,
                },
              },
            ],
          },
        },
      },
      { now: fixedNow },
    );

    expect(parsed.favoriteMr).toBe(1253);
    expect(parsed.skippedUnranked).toBe(1);
    expect(parsed.skippedSynthetic).toBe(2);
    expect(parsed.snapshot.capturedAt).toBe("2026-12-07T01:02:03.000Z");
    expect(parsed.snapshot.cfnId).toBe(1155748759);
    expect(parsed.snapshot.seasonId).toBe(14);
    expect(parsed.snapshot.characters.map((c) => c.character_tool_name)).toEqual([
      "ryu",
      "akuma",
      "bison",
    ]);
    expect(parsed.snapshot.characters[0]!.league_info.master_rating).toBe(1253);
    expect(parsed.snapshot.characters[0]!.league_info.master_rating_ranking).toBe(531524);
    expect(parsed.snapshot.characters[2]!.league_info.league_point).toBe(24500);
    expect(() => PlaySnapshotPayloadSchema.parse(parsed.snapshot)).not.toThrow();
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
      makeRawMatch({
        replayId: "OLDER_IGNORED",
        uploadedAt: 90,
        myMr: 1604,
        oppMr: 1600,
        win: true,
      }),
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
    const downloadedBatch = JSON.parse(downloads2[0]!.text) as { matches: unknown[] };
    expect(downloadedBatch.matches).toHaveLength(1);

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

    // 4. Remote HTTPS Worker sends Bearer token to /api/ingest and disables download fallback when requested
    let capturedUrl = "";
    let capturedAuth = "";
    const remoteResult = await deliverCaptureBatch(batch, {
      mode: "auto",
      serverUrl: "https://sf6-stats.edwardkcyu.workers.dev",
      ingestToken: "secret-token-123",
      allowDownloadFallback: false,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = String(url);
        const headers = new Headers(init?.headers);
        capturedAuth = headers.get("Authorization") ?? "";
        return new Response(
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
        );
      }) as unknown as typeof fetch,
      downloadBatch: async () => {
        throw new Error("downloadBatch should not be called when allowDownloadFallback is false");
      },
    });
    expect(remoteResult.ok).toBe(true);
    expect(remoteResult.delivery).toBe("server");
    expect(capturedUrl).toBe("https://sf6-stats.edwardkcyu.workers.dev/api/ingest");
    expect(capturedAuth).toBe("Bearer secret-token-123");

    const remoteFailNoFallback = await deliverCaptureBatch(batch, {
      mode: "auto",
      serverUrl: "https://sf6-stats.edwardkcyu.workers.dev",
      ingestToken: "secret-token-123",
      allowDownloadFallback: false,
      fetchImpl: (async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch,
      downloadBatch: async () => {
        throw new Error("downloadBatch should not be called");
      },
    });
    expect(remoteFailNoFallback.ok).toBe(false);
    expect(remoteFailNoFallback.delivery).toBe("none");

    // 5. fetchKnownReplayIds resolves /api/known-replays and sends Bearer token
    let knownUrl = "";
    let knownAuth = "";
    const knownIds = await fetchKnownReplayIds("https://sf6-stats.edwardkcyu.workers.dev", 50, {
      ingestToken: "secret-token-123",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        knownUrl = String(url);
        const headers = new Headers(init?.headers);
        knownAuth = headers.get("Authorization") ?? "";
        return new Response(JSON.stringify({ replayIds: ["R1", "R2"] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });
    expect(knownUrl).toBe("https://sf6-stats.edwardkcyu.workers.dev/api/known-replays?limit=50");
    expect(knownAuth).toBe("Bearer secret-token-123");
    expect(knownIds.has("R1")).toBe(true);
    expect(knownIds.has("R2")).toBe(true);
  });

  test("fetchBucklerPlaySnapshot applies paced delay, handles errors non-fatally, and delivers snapshot-only batches", async () => {
    const delays: number[] = [];
    const playPayload = {
      pageProps: {
        sid: "1155748759",
        play: {
          current_season_id: 14,
          character_league_infos: [
            {
              character_id: 1,
              character_tool_name: "ryu",
              league_info: {
                league_point: 35172,
                league_rank: 36,
                master_league: 36,
                master_rating: 1253,
                master_rating_ranking: 531524,
              },
            },
          ],
        },
      },
    };

    const delayedRes = await fetchBucklerPlaySnapshot({
      buildId: "build-xyz",
      cfnId: 1155748759,
      locale: "en",
      shouldDelay: true,
      baseDelayMs: 2500,
      jitterMs: 500,
      sleep: async (ms) => {
        delays.push(ms);
      },
      random: () => 0.5,
      now: () => new Date("2026-12-07T02:00:00.000Z"),
      fetchPlay: async (url) => {
        expect(url).toContain("/profile/1155748759/play.json?sid=1155748759");
        return playPayload;
      },
    });
    expect(delays).toHaveLength(1);
    expect(delays[0]!).toBeGreaterThanOrEqual(2500);
    expect(delayedRes.ok).toBe(true);
    expect(delayedRes.playSnapshot?.characters).toHaveLength(1);

    const immediateDelays: number[] = [];
    const immediateRes = await fetchBucklerPlaySnapshot({
      buildId: "build-xyz",
      shouldDelay: false,
      sleep: async (ms) => {
        immediateDelays.push(ms);
      },
      fetchPlay: async () => playPayload,
    });
    expect(immediateDelays).toEqual([]);
    expect(immediateRes.ok).toBe(true);

    const failedRes = await fetchBucklerPlaySnapshot({
      buildId: "build-xyz",
      shouldDelay: false,
      fetchPlay: async () => {
        throw new Error("HTTP 503");
      },
    });
    expect(failedRes.ok).toBe(false);
    expect(failedRes.playSnapshot).toBeNull();
    expect(failedRes.error).toContain("HTTP 503");

    // Zero new matches + playSnapshot-only batch is deliverable
    const emptyBatch = buildCaptureBatch({
      cfnId: 1155748759,
      locale: "en",
      pagination: {
        matches: [],
        pagesFetched: 1,
        pagesProcessed: 1,
        earlyExitHit: true,
        stopReason: "early_exit_known_replay",
      },
    });
    expect(hasDeliverableCaptureData(emptyBatch)).toBe(false);

    const snapshotOnlyBatch = buildCaptureBatch({
      cfnId: 1155748759,
      locale: "en",
      pagination: {
        matches: [],
        pagesFetched: 1,
        pagesProcessed: 1,
        earlyExitHit: true,
        stopReason: "early_exit_known_replay",
      },
      playSnapshot: delayedRes.playSnapshot,
      profileCurrentMr: delayedRes.favoriteMr,
    });
    expect(hasDeliverableCaptureData(snapshotOnlyBatch)).toBe(true);

    let postedBody = "";
    const delivery = await deliverCaptureBatch(snapshotOnlyBatch, {
      mode: "auto",
      serverUrl: "http://127.0.0.1:47654",
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        postedBody = String(init?.body ?? "");
        return new Response(
          JSON.stringify({
            status: "ok",
            receivedCount: 0,
            normalizedCount: 0,
            skippedNonRanked: 0,
            skippedOtherPlayer: 0,
            insertedCount: 0,
            duplicateCount: 0,
            archivedCount: 0,
            totalMatches: 155,
            sessionsCount: 12,
            setsCount: 70,
            snapshotsReceived: 1,
            snapshotsArchived: 1,
            tailSettlements: [
              {
                replayId: "SJSCX8Y6B",
                phaseId: 14,
                myCharId: "ryu",
                snapshotMr: 1253,
                status: "settled",
                delta: 9,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as unknown as typeof fetch,
      downloadBatch: async () => undefined,
    });

    expect(delivery.ok).toBe(true);
    expect(delivery.delivery).toBe("server");
    expect(delivery.ingestResponse?.snapshotsArchived).toBe(1);
    const postedPayload = JSON.parse(postedBody) as {
      playSnapshot: { characters: Array<{ league_info: { master_rating: number } }> };
    };
    expect(postedPayload.playSnapshot.characters[0]?.league_info.master_rating).toBe(1253);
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
      commands?: Record<string, { suggested_key?: Record<string, string> }>;
      externally_connectable?: { matches?: string[] };
      content_scripts: Array<{ js: string[] }>;
      icons?: unknown;
    };
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.icons).toBeUndefined();
    expect(manifest.permissions).toEqual(["tabs", "storage", "downloads", "alarms"]);
    expect(manifest.permissions).not.toContain("notifications");
    expect(manifest.host_permissions).toContain("https://www.streetfighter.com/6/buckler/*");
    expect(manifest.host_permissions).toContain("https://*.workers.dev/*");
    expect(manifest.host_permissions).not.toContain("<all_urls>");
    expect(manifest.commands?.["sync-now"]).toBeDefined();
    expect(manifest.externally_connectable?.matches).toContain("http://localhost/*");
    expect(manifest.externally_connectable?.matches).toContain(
      "https://sf6-stats.edwardkcyu.workers.dev/*",
    );
    // Chrome rejects wildcard *.workers.dev in externally_connectable because workers.dev is on the PSL.
    expect(manifest.externally_connectable?.matches).not.toContain("https://*.workers.dev/*");
    expect(await Bun.file(join(outDir, manifest.action.default_popup)).exists()).toBe(true);
    expect(await Bun.file(join(outDir, manifest.background.service_worker)).exists()).toBe(true);
    expect(await Bun.file(join(outDir, manifest.content_scripts[0]!.js[0]!)).exists()).toBe(true);

    // Custom SF6_WORKER_ORIGIN override merges concrete HTTPS origins into manifest.json
    const customDir = await mkdtemp(join(tmpdir(), "sf6-ext-custom-"));
    tempDirs.push(customDir);
    await buildExtension(customDir, { workerOrigins: ["https://custom-sf6.workers.dev"] });
    const customManifest = (await Bun.file(join(customDir, "manifest.json")).json()) as {
      host_permissions: string[];
      externally_connectable?: { matches?: string[] };
    };
    expect(customManifest.host_permissions).toContain("https://custom-sf6.workers.dev/*");
    expect(customManifest.externally_connectable?.matches).toContain(
      "https://custom-sf6.workers.dev/*",
    );

    const popupHtml = await Bun.file(join(outDir, "popup.html")).text();
    expect(popupHtml).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(popupHtml).not.toMatch(/\son[a-z]+\s*=/i);

    const bookmarkletUrl = (await Bun.file(join(outDir, "bookmarklet.url.txt")).text()).trim();
    expect(bookmarkletUrl.startsWith("javascript:")).toBe(true);
    expect(() => decodeURIComponent(bookmarkletUrl.slice("javascript:".length))).not.toThrow();
  });

  test("extracts battle_stats from /play.json non-fatally and treats battleStats-only batches as deliverable", () => {
    const liveBattleStats = {
      battle_hub_match_play_count: 111,
      casual_match_play_count: 3294,
      corner_time: 4.8,
      cornered_time: 12.5,
      custom_room_match_play_count: 46,
      drive_impact: 0.2,
      drive_impact_to_drive_impact: 0.1,
      drive_parry: 1.2,
      drive_reversal: 0,
      gauge_rate_ca: 0.25,
      gauge_rate_drive_arts: 0.1512,
      gauge_rate_drive_guard: 0.1555,
      gauge_rate_drive_impact: 0.0105,
      gauge_rate_drive_other: 0.3059,
      gauge_rate_drive_reversal: 0.0016,
      gauge_rate_drive_rush_from_cancel: 0.2747,
      gauge_rate_drive_rush_from_parry: 0.1003,
      gauge_rate_sa_lv1: 0.375,
      gauge_rate_sa_lv2: 0,
      gauge_rate_sa_lv3: 0.375,
      just_parry: 0.1,
      punish_counter: 0.1,
      rank_match_play_count: 3358,
      received_drive_impact: 0.4,
      received_drive_impact_to_drive_impact: 0,
      received_punish_counter: 0.2,
      received_stun: 0.1,
      received_throw_count: 3,
      received_throw_drive_parry: 0.2,
      rival_ai_achieved_challenge_count: 8,
      rival_ai_highest_league_rank: 36,
      stun: 0,
      target_clear_count: 115,
      throw_count: 2.4,
      throw_drive_parry: 0.3,
      throw_tech: 0.4,
      total_all_character_play_point: 244164,
      rival_ai_highest_league_rank_txt: "Master",
    };

    const parsed = parsePlayPagePayload(
      {
        pageProps: {
          sid: "1155748759",
          play: {
            current_season_id: 14,
            battle_stats: liveBattleStats,
            character_league_infos: [],
          },
        },
      },
      { now: new Date("2026-12-20T08:00:00.000Z") },
    );

    expect(parsed.snapshot.battleStats).toBeDefined();
    expect(parsed.snapshot.battleStats!.corner_time_sec).toBe(4.8);
    expect(parsed.snapshot.battleStats!.cornered_time_sec).toBe(12.5);
    expect(parsed.snapshot.battleStats!.rank_match_play_count).toBe(3358);
    expect(parsed.snapshot.battleStats!.casual_match_play_count).toBe(3294);
    expect("rival_ai_highest_league_rank_txt" in parsed.snapshot.battleStats!.extra).toBe(false);
    expect(() => PlaySnapshotPayloadSchema.parse(parsed.snapshot)).not.toThrow();

    const batch = buildCaptureBatch({
      cfnId: 1155748759,
      locale: "en",
      pagination: {
        matches: [],
        pagesFetched: 1,
        pagesProcessed: 1,
        earlyExitHit: false,
        stopReason: "empty_page",
      },
      playSnapshot: parsed.snapshot,
    });
    expect(hasDeliverableCaptureData(batch)).toBe(true);

    // Malformed battle_stats degrades non-fatally without breaking MR snapshot capture
    const malformed = parsePlayPagePayload(
      {
        pageProps: {
          sid: "1155748759",
          play: {
            current_season_id: 14,
            battle_stats: { corner_time: "bad" },
            character_league_infos: [
              {
                character_id: 1,
                character_tool_name: "ryu",
                is_played: true,
                league_info: {
                  league_point: 35172,
                  league_rank: 36,
                  master_league: 36,
                  master_rating: 1253,
                  master_rating_ranking: 531524,
                },
              },
            ],
          },
        },
      },
      { now: new Date("2026-12-20T08:00:00.000Z") },
    );
    expect(malformed.snapshot.characters).toHaveLength(1);
    expect(malformed.snapshot.battleStats).toBeUndefined();
    expect(() => PlaySnapshotPayloadSchema.parse(malformed.snapshot)).not.toThrow();
  });
});
