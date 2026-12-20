import { describe, expect, test } from "bun:test";
import type {
  ChromeAlarmInfo,
  ChromeApi,
  ChromeMessageSender,
  ChromeStorageArea,
  ChromeTabInfo,
} from "../src/chrome-api";
import {
  AUTH_EXPIRED_ACTION_TITLE,
  AUTH_EXPIRED_BADGE_COLOR,
  AUTH_EXPIRED_BADGE_TEXT,
  BADGE_TEXT_COLOR,
  DAILY_HEARTBEAT_ALARM,
  DEFAULT_ACTION_TITLE,
  DEFAULT_AUTO_SYNC_STATE,
  DEFAULT_SETTINGS,
  SYNC_COMMAND_NAME,
  computeNextScheduledSyncAt,
  createExtensionController,
} from "../src/worker-core";
import { describeRunTimestamps } from "../src/popup-format";

function createMemoryStorageArea(): ChromeStorageArea & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = {};
  return {
    data,
    async get(keys) {
      if (keys === undefined || keys === null) {
        return { ...data };
      }
      if (typeof keys === "string") {
        return keys in data ? { [keys]: data[keys] } : {};
      }
      if (Array.isArray(keys)) {
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (k in data) {
            out[k] = data[k];
          }
        }
        return out;
      }
      const out: Record<string, unknown> = {};
      for (const [k, defVal] of Object.entries(keys)) {
        out[k] = k in data ? data[k] : defVal;
      }
      return out;
    },
    async set(items) {
      Object.assign(data, items);
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        delete data[k];
      }
    },
  };
}

function createMockChromeApi() {
  const local = createMemoryStorageArea();
  const session = createMemoryStorageArea();
  const alarms = new Map<string, ChromeAlarmInfo>();
  const createdTabs: Array<{ url: string; active?: boolean }> = [];
  const downloads: Array<{ url: string; filename?: string }> = [];
  const badgeHistory: Array<{
    text?: string;
    color?: string;
    textColor?: string;
    title?: string;
  }> = [];
  const actionState = {
    badgeText: "",
    badgeColor: "",
    badgeTextColor: "",
    title: DEFAULT_ACTION_TITLE,
  };

  const installedListeners: Array<(details: { reason: string }) => void> = [];
  const startupListeners: Array<() => void> = [];
  const alarmListeners: Array<(alarm: ChromeAlarmInfo) => void> = [];
  const commandListeners: Array<(command: string, tab?: ChromeTabInfo) => void> = [];

  const api: ChromeApi = {
    runtime: {
      getManifest: () => ({ version: "0.2.0" }),
      onInstalled: {
        addListener: (cb) => installedListeners.push(cb),
      },
      onStartup: {
        addListener: (cb) => startupListeners.push(cb),
      },
      onMessage: {
        addListener: () => undefined,
      },
      onMessageExternal: {
        addListener: () => undefined,
      },
      sendMessage: (async () => undefined) as ChromeApi["runtime"]["sendMessage"],
    },
    tabs: {
      query: async () => [],
      sendMessage: (async () => undefined) as ChromeApi["tabs"]["sendMessage"],
      create: async (opts) => {
        createdTabs.push(opts);
        return { id: createdTabs.length, url: opts.url, active: opts.active };
      },
    },
    storage: {
      local,
      session,
      onChanged: {
        addListener: () => undefined,
      },
    },
    downloads: {
      download: async (opts) => {
        downloads.push({ url: opts.url, filename: opts.filename });
        return downloads.length;
      },
    },
    action: {
      setBadgeText: async ({ text }) => {
        actionState.badgeText = text;
        badgeHistory.push({ text });
      },
      setBadgeBackgroundColor: async ({ color }) => {
        actionState.badgeColor = color;
        badgeHistory.push({ color });
      },
      setBadgeTextColor: async ({ color }) => {
        actionState.badgeTextColor = color;
        badgeHistory.push({ textColor: color });
      },
      setTitle: async ({ title }) => {
        actionState.title = title;
        badgeHistory.push({ title });
      },
    },
    alarms: {
      create: async (name, info) => {
        alarms.set(name, {
          name,
          scheduledTime: info.when ?? Date.now() + (info.periodInMinutes ?? 60) * 60_000,
          periodInMinutes: info.periodInMinutes,
        });
      },
      get: async (name) => alarms.get(name),
      clear: async (name) => alarms.delete(name),
      onAlarm: {
        addListener: (cb) => alarmListeners.push(cb),
      },
    },
    commands: {
      onCommand: {
        addListener: (cb) => commandListeners.push(cb),
      },
    },
  };

  return {
    api,
    local,
    session,
    alarms,
    createdTabs,
    downloads,
    badgeHistory,
    actionState,
    installedListeners,
    startupListeners,
    alarmListeners,
    commandListeners,
  };
}

function makeRawMatch(replayId: string, uploadedAt: number, myMr: number) {
  return {
    replay_id: replayId,
    replay_battle_type: 1,
    uploaded_at: uploadedAt,
    player1_info: {
      player: { short_id: 1155748759, fighter_id: "RyuMain" },
      character_id: 1,
      character_tool_name: "ryu",
      battle_input_type: 0,
      master_rating: myMr,
      league_point: 32000,
      round_results: [1, 1],
    },
    player2_info: {
      player: { short_id: 2948103741, fighter_id: "KenRival" },
      character_id: 10,
      character_tool_name: "ken",
      battle_input_type: 0,
      master_rating: 1580,
      league_point: 31000,
      round_results: [0, 0],
    },
  };
}

function makeBattlelogHtml(buildId: string, matches: unknown[], totalPages = 2): string {
  const nextData = {
    buildId,
    locale: "en",
    query: { sid: "1155748759", page: "1" },
    props: {
      pageProps: {
        total_page: totalPages,
        master_rating: 1625,
        replay_list: matches,
      },
    },
  };
  return `<!doctype html><html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`;
}

describe("MV3 service worker controller", () => {
  test("syncs directly without any open Buckler tab, using page-1 HTML + _next/data + /play.json + Bearer ingest", async () => {
    const mock = createMockChromeApi();
    const clock = 1_700_000_000_000;
    const requests: Array<{ url: string; method: string; auth: string | null }> = [];

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const auth = new Headers(init?.headers).get("Authorization");
      requests.push({ url, method, auth });

      if (url === "https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank") {
        return new Response(
          makeBattlelogHtml("build-sw-1", [makeRawMatch("R_NEW_1", 200, 1625)], 2),
          { status: 200, headers: { "Content-Type": "text/html" } },
        );
      }

      if (url === "https://sf6-stats.edwardkcyu.workers.dev/api/known-replays?limit=200") {
        return new Response(JSON.stringify({ replayIds: ["R_KNOWN_OLD"] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (
        url ===
        "https://www.streetfighter.com/6/buckler/_next/data/build-sw-1/en/profile/1155748759/battlelog/rank.json?sid=1155748759&page=2"
      ) {
        return new Response(
          JSON.stringify({
            pageProps: {
              current_page: 2,
              total_page: 2,
              replay_list: [makeRawMatch("R_KNOWN_OLD", 100, 1610)],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (
        url ===
        "https://www.streetfighter.com/6/buckler/_next/data/build-sw-1/en/profile/1155748759/play.json?sid=1155748759"
      ) {
        return new Response(
          JSON.stringify({
            pageProps: {
              sid: "1155748759",
              play: {
                current_season_id: 14,
                character_league_infos: [
                  {
                    character_id: 1,
                    character_tool_name: "ryu",
                    league_info: {
                      league_point: 35000,
                      league_rank: 36,
                      master_league: 36,
                      master_rating: 1632,
                      master_rating_ranking: 10000,
                    },
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "https://sf6-stats.edwardkcyu.workers.dev/api/health") {
        return new Response(
          JSON.stringify({ status: "ok", knownMatchesCount: 10, cfnId: 1155748759 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "https://sf6-stats.edwardkcyu.workers.dev/api/ingest") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { matches: unknown[] };
        expect(body.matches).toHaveLength(1);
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
            totalMatches: 11,
            sessionsCount: 1,
            setsCount: 1,
            snapshotsReceived: 1,
            snapshotsInserted: 1,
            snapshotsArchived: 1,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const controller = createExtensionController({
      api: mock.api,
      fetchImpl,
      now: () => clock,
      sleep: async () => undefined,
      random: () => 0,
    });

    await controller.handleInternalMessage({
      type: "SAVE_SETTINGS",
      settings: { serverUrl: "https://sf6-stats.edwardkcyu.workers.dev" },
      ingestToken: "tok_super_secret",
    });

    const syncRes = await controller.runSync("auto", "popup");
    expect(syncRes.ok).toBe(true);
    expect(syncRes.status?.hasIngestToken).toBe(true);
    expect(syncRes.status?.lastSync?.insertedCount).toBe(1);
    expect(syncRes.status?.lastSync?.earlyExitHit).toBe(true);
    expect(syncRes.status?.autoSync.lastSuccessSyncAt).toBe(clock);
    expect(syncRes.status?.autoSync.authRequired).toBe(false);
    expect(mock.downloads).toHaveLength(0);

    // Bearer token sent to Worker endpoints, never to Buckler
    const knownReq = requests.find((r) => r.url.includes("/api/known-replays"));
    const ingestReq = requests.find((r) => r.url.includes("/api/ingest"));
    const bucklerReq = requests.find((r) => r.url.includes("streetfighter.com"));
    expect(knownReq?.auth).toBe("Bearer tok_super_secret");
    expect(ingestReq?.auth).toBe("Bearer tok_super_secret");
    expect(bucklerReq?.auth).toBeNull();
    expect(mock.badgeHistory.some((b) => b.text === "1")).toBe(true);
  });

  test("detects Buckler session expiry (401, login redirect, missing __NEXT_DATA__, non-JSON), overlays AUTH icon badge, restores across restarts, and auto-resumes on reauth", async () => {
    const scenarios = [
      {
        name: "HTTP 401",
        fetchImpl: (async () =>
          new Response("Unauthorized", { status: 401 })) as unknown as typeof fetch,
      },
      {
        name: "login redirect",
        fetchImpl: (async () => {
          const res = new Response("<html>login</html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
          Object.defineProperty(res, "url", { value: "https://cid.capcom.com/en/login" });
          return res;
        }) as unknown as typeof fetch,
      },
      {
        name: "missing __NEXT_DATA__",
        fetchImpl: (async () =>
          new Response("<html><body>Gate</body></html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          })) as unknown as typeof fetch,
      },
      {
        name: "non-JSON _next/data",
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes("/battlelog/rank") && !url.includes("_next/data")) {
            return new Response(makeBattlelogHtml("b1", [makeRawMatch("R1", 100, 1600)], 2), {
              status: 200,
              headers: { "Content-Type": "text/html" },
            });
          }
          if (url.includes("_next/data")) {
            return new Response("<html>login</html>", {
              status: 200,
              headers: { "Content-Type": "text/html" },
            });
          }
          return new Response(JSON.stringify({ replayIds: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }) as unknown as typeof fetch,
      },
    ];

    for (const scenario of scenarios) {
      const mock = createMockChromeApi();
      const controller = createExtensionController({
        api: mock.api,
        fetchImpl: scenario.fetchImpl,
        now: () => 1_700_000_000_000,
        sleep: async () => undefined,
      });

      const res = await controller.runSync("auto", "popup");
      expect(res.ok, scenario.name).toBe(false);
      expect(res.status?.autoSync.authRequired, scenario.name).toBe(true);
      expect(res.status?.autoSync.pendingAuthRetry, scenario.name).toBe(true);
      expect(mock.actionState.badgeText, scenario.name).toBe(AUTH_EXPIRED_BADGE_TEXT);
      expect(mock.actionState.badgeColor, scenario.name).toBe(AUTH_EXPIRED_BADGE_COLOR);
      expect(mock.actionState.badgeTextColor, scenario.name).toBe(BADGE_TEXT_COLOR);
      expect(mock.actionState.title, scenario.name).toBe(AUTH_EXPIRED_ACTION_TITLE);
      expect(mock.createdTabs).toHaveLength(0);
    }

    // Re-auth resume when content script sends BUCKLER_SESSION_READY + badge persistence across restart/update/alarm
    const mock = createMockChromeApi();
    let recovered = false;
    const controller = createExtensionController({
      api: mock.api,
      now: () => 1_700_000_010_000,
      sleep: async () => undefined,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (!recovered) {
          return new Response("Forbidden", { status: 403 });
        }
        if (url.includes("/battlelog/rank") && !url.includes("_next/data")) {
          return new Response(makeBattlelogHtml("b2", [], 1), {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }
        if (url.includes("/battlelog/rank.json")) {
          return new Response(
            JSON.stringify({ pageProps: { current_page: 1, total_page: 1, replay_list: [] } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/play.json")) {
          return new Response(
            JSON.stringify({ pageProps: { play: { character_league_infos: [] } } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ status: "ok", knownMatchesCount: 0, replayIds: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });

    const expired = await controller.runSync("auto", "alarm");
    expect(expired.ok).toBe(false);
    expect(expired.status?.autoSync.pendingAuthRetry).toBe(true);
    expect(mock.actionState.badgeText).toBe(AUTH_EXPIRED_BADGE_TEXT);
    expect(mock.actionState.title).toBe(AUTH_EXPIRED_ACTION_TITLE);

    // Simulate browser restart clearing ephemeral action badge/title while local storage persists
    const resetActionState = () => {
      mock.actionState.badgeText = "";
      mock.actionState.badgeColor = "";
      mock.actionState.badgeTextColor = "";
      mock.actionState.title = DEFAULT_ACTION_TITLE;
    };

    resetActionState();
    await controller.handleStartup();
    expect(mock.actionState.badgeText).toBe(AUTH_EXPIRED_BADGE_TEXT);
    expect(mock.actionState.title).toBe(AUTH_EXPIRED_ACTION_TITLE);

    resetActionState();
    const alarmSkip = await controller.handleHeartbeatCheck("alarm");
    expect(alarmSkip.ran).toBe(false);
    expect(alarmSkip.reason).toBe("auth_required");
    expect(mock.actionState.badgeText).toBe(AUTH_EXPIRED_BADGE_TEXT);
    expect(mock.actionState.title).toBe(AUTH_EXPIRED_ACTION_TITLE);

    resetActionState();
    await controller.handleInstalled({ reason: "update" });
    expect(mock.actionState.badgeText).toBe(AUTH_EXPIRED_BADGE_TEXT);
    expect(mock.actionState.title).toBe(AUTH_EXPIRED_ACTION_TITLE);

    recovered = true;
    const resumed = await controller.handleInternalMessage({
      type: "BUCKLER_SESSION_READY",
      pageUrl: "https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank",
    });
    expect(resumed.ok).toBe(true);
    expect(resumed.status?.autoSync.authRequired).toBe(false);
    expect(resumed.status?.autoSync.pendingAuthRetry).toBe(false);
    expect(mock.actionState.badgeText).toBe("0");
    expect(mock.actionState.title).toBe(DEFAULT_ACTION_TITLE);
  });

  test("manages 60-min heartbeat alarm, skips when recent/unconfigured/unreachable, and never downloads on alarm failure", async () => {
    const mock = createMockChromeApi();
    let clock = 1_700_000_000_000;
    let bucklerHits = 0;
    let healthReachable = true;

    const controller = createExtensionController({
      api: mock.api,
      now: () => clock,
      sleep: async () => undefined,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/health")) {
          if (!healthReachable) {
            throw new Error("offline");
          }
          return new Response(JSON.stringify({ status: "ok", knownMatchesCount: 5 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("streetfighter.com") && url.includes("/battlelog/rank.json")) {
          return new Response(
            JSON.stringify({ pageProps: { current_page: 1, total_page: 1, replay_list: [] } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("streetfighter.com") && url.includes("/play.json")) {
          return new Response(
            JSON.stringify({ pageProps: { play: { character_league_infos: [] } } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("streetfighter.com")) {
          bucklerHits += 1;
          return new Response(makeBattlelogHtml("b3", [], 1), {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }
        return new Response(JSON.stringify({ replayIds: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });

    await controller.handleInstalled({ reason: "install" });
    const alarm = mock.alarms.get(DAILY_HEARTBEAT_ALARM);
    expect(alarm?.periodInMinutes).toBe(60);

    // Remote HTTPS without token -> skip without hitting Buckler
    await controller.handleInternalMessage({
      type: "SAVE_SETTINGS",
      settings: { serverUrl: "https://sf6-stats.edwardkcyu.workers.dev" },
    });
    const noTokenCheck = await controller.handleHeartbeatCheck("alarm");
    expect(noTokenCheck.ran).toBe(false);
    expect(noTokenCheck.reason).toBe("missing_ingest_token");
    expect(bucklerHits).toBe(0);

    // Add token, server unreachable -> skip without hitting Buckler
    await controller.handleInternalMessage({
      type: "SAVE_SETTINGS",
      settings: {},
      ingestToken: "tok_123",
    });
    healthReachable = false;
    const offlineCheck = await controller.handleHeartbeatCheck("alarm");
    expect(offlineCheck.ran).toBe(false);
    expect(offlineCheck.reason).toBe("server_unreachable");
    expect(bucklerHits).toBe(0);

    // Server reachable -> runs initial sync
    healthReachable = true;
    const firstRun = await controller.handleHeartbeatCheck("alarm");
    expect(firstRun.ran).toBe(true);
    expect(firstRun.response?.ok).toBe(true);
    expect(bucklerHits).toBe(1);

    // 2 hours later (< 24h) -> skips
    clock += 2 * 3_600_000;
    const recentCheck = await controller.handleHeartbeatCheck("alarm");
    expect(recentCheck.ran).toBe(false);
    expect(recentCheck.reason).toBe("not_due");
    expect(bucklerHits).toBe(1);

    // 25 hours later (>= 24h) -> runs again
    clock += 23 * 3_600_000;
    const dueCheck = await controller.handleHeartbeatCheck("alarm");
    expect(dueCheck.ran).toBe(true);
    expect(bucklerHits).toBe(2);
    expect(mock.downloads).toHaveLength(0);
  });

  test("enforces origin allowlist and token isolation on onMessageExternal, and supports sync-now command", async () => {
    const mock = createMockChromeApi();
    const controller = createExtensionController({
      api: mock.api,
      now: () => 1_700_000_000_000,
      sleep: async () => undefined,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("streetfighter.com/6/buckler/en/profile") && !url.includes("_next/data")) {
          return new Response(makeBattlelogHtml("b4", [], 1), {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }
        if (url.includes("/battlelog/rank.json")) {
          return new Response(
            JSON.stringify({ pageProps: { current_page: 1, total_page: 1, replay_list: [] } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/play.json")) {
          return new Response(
            JSON.stringify({ pageProps: { play: { character_league_infos: [] } } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ status: "ok", replayIds: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });

    await controller.handleInternalMessage({
      type: "SAVE_SETTINGS",
      settings: { serverUrl: "https://sf6-stats.edwardkcyu.workers.dev" },
      ingestToken: "secret_never_leak",
    });

    // Unauthorized origin rejected
    const evilSender: ChromeMessageSender = { origin: "https://evil.example.com" };
    const evilRes = await controller.handleExternalMessage({ type: "PING" }, evilSender);
    expect(evilRes.ok).toBe(false);

    // Authorized Worker origin accepted for PING, GET_STATUS, START_SYNC
    const workerSender: ChromeMessageSender = {
      origin: "https://sf6-stats.edwardkcyu.workers.dev",
    };
    const pingRes = await controller.handleExternalMessage({ type: "PING" }, workerSender);
    expect(pingRes.ok).toBe(true);
    if (pingRes.ok) {
      expect(pingRes.version).toBe("0.2.0");
    }

    const statusRes = await controller.handleExternalMessage({ type: "GET_STATUS" }, workerSender);
    expect(statusRes.ok).toBe(true);
    expect(JSON.stringify(statusRes)).not.toContain("secret_never_leak");

    const unsupportedRes = await controller.handleExternalMessage(
      { type: "SAVE_SETTINGS" },
      workerSender,
    );
    expect(unsupportedRes.ok).toBe(false);

    const extSync = await controller.handleExternalMessage({ type: "START_SYNC" }, workerSender);
    expect(extSync.ok).toBe(true);
    expect(extSync.status?.syncing).toBe(false);
    expect(extSync.status?.progress.state).toBe("idle");

    // Keyboard shortcut triggers sync
    await controller.handleCommand(SYNC_COMMAND_NAME);
    const finalStatus = await controller.buildStatusSnapshot();
    expect(finalStatus.lastSync?.trigger).toBe("command");
  });

  test("follows benign same-origin Buckler redirects, probes TypeError cross-origin redirects as AUTH, and keeps network outages as ERR", async () => {
    // 1. Benign same-origin redirect followed via redirect: "follow" -> succeeds
    const mockFollow = createMockChromeApi();
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    const ctrlFollow = createExtensionController({
      api: mockFollow.api,
      now: () => 1_700_000_000_000,
      sleep: async () => undefined,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("streetfighter.com")) {
          seenRedirects.push(init?.redirect);
        }
        if (url.includes("/battlelog/rank") && !url.includes("_next/data")) {
          const res = new Response(
            makeBattlelogHtml("b-follow", [makeRawMatch("R_F1", 100, 1600)], 1),
            {
              status: 200,
              headers: { "Content-Type": "text/html" },
            },
          );
          Object.defineProperty(res, "url", {
            value: "https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank/",
          });
          return res;
        }
        if (url.includes("/play.json")) {
          return new Response(
            JSON.stringify({ pageProps: { play: { character_league_infos: [] } } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ status: "ok", replayIds: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });
    const followRes = await ctrlFollow.runSync("auto", "popup");
    expect(followRes.ok).toBe(true);
    expect(seenRedirects.every((r) => r === "follow")).toBe(true);

    // 2. Cross-origin Capcom ID redirect: follow throws TypeError, manual probe returns opaqueredirect -> AUTH
    const mockProbe = createMockChromeApi();
    const ctrlProbe = createExtensionController({
      api: mockProbe.api,
      now: () => 1_700_000_000_000,
      sleep: async () => undefined,
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        if (init?.redirect === "manual") {
          return { type: "opaqueredirect", status: 0 } as unknown as Response;
        }
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch,
    });
    const probeRes = await ctrlProbe.runSync("auto", "popup");
    expect(probeRes.ok).toBe(false);
    expect(probeRes.status?.autoSync.authRequired).toBe(true);
    expect(mockProbe.badgeHistory.some((b) => b.text === "AUTH")).toBe(true);

    // 3. 302 Location: https://cid.capcom.com/login on /play.json -> AUTH
    const mockRedirect = createMockChromeApi();
    const ctrlRedirect = createExtensionController({
      api: mockRedirect.api,
      now: () => 1_700_000_000_000,
      sleep: async () => undefined,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/battlelog/rank") && !url.includes("_next/data")) {
          return new Response(makeBattlelogHtml("b-redir", [makeRawMatch("R_1", 100, 1600)], 1), {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }
        if (url.includes("/play.json")) {
          return new Response(null, {
            status: 302,
            headers: { Location: "https://cid.capcom.com/en/login" },
          });
        }
        return new Response(JSON.stringify({ replayIds: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });
    const redirRes = await ctrlRedirect.runSync("auto", "popup");
    expect(redirRes.ok).toBe(false);
    expect(redirRes.status?.autoSync.authRequired).toBe(true);
    expect(mockRedirect.badgeHistory.some((b) => b.text === "AUTH")).toBe(true);

    // 4. Genuine network outage: both follow and manual probe throw TypeError -> ERR (not AUTH)
    const mockNet = createMockChromeApi();
    const ctrlNet = createExtensionController({
      api: mockNet.api,
      now: () => 1_700_000_000_000,
      sleep: async () => undefined,
      fetchImpl: (async () => {
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch,
    });
    const netRes = await ctrlNet.runSync("auto", "popup");
    expect(netRes.ok).toBe(false);
    expect(netRes.status?.autoSync.authRequired).toBe(false);
    expect(mockNet.badgeHistory.some((b) => b.text === "ERR")).toBe(true);
  });

  test("paces first _next/data JSON fetch >= 2500ms after HTML in download mode while preserving known-replay early exit", async () => {
    const mock = createMockChromeApi();
    const sleeps: number[] = [];
    const fetchedUrls: string[] = [];

    const controller = createExtensionController({
      api: mock.api,
      now: () => 1_700_000_000_000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url.includes("/battlelog/rank") && !url.includes("_next/data")) {
          return new Response(makeBattlelogHtml("b-pace", [makeRawMatch("R_P1", 200, 1600)], 2), {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }
        if (url.includes("page=2")) {
          return new Response(
            JSON.stringify({
              pageProps: {
                current_page: 2,
                total_page: 2,
                replay_list: [makeRawMatch("R_P2", 100, 1590)],
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/play.json")) {
          return new Response(
            JSON.stringify({ pageProps: { play: { character_league_infos: [] } } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ replayIds: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });

    const dlRes = await controller.runSync("download", "popup");
    expect(dlRes.ok).toBe(true);
    // Sleep 1 before page=2 JSON fetch, Sleep 2 before /play.json
    expect(sleeps.length).toBe(2);
    expect(sleeps[0]!).toBeGreaterThanOrEqual(2500);
    expect(sleeps[1]!).toBeGreaterThanOrEqual(2500);
    expect(fetchedUrls.some((u) => u.includes("page=2"))).toBe(true);
  });

  test("binds saved ingest token to Worker origin and clears/withholds it on origin changes", async () => {
    const mock = createMockChromeApi();
    const authHeadersSent: Array<{ url: string; auth: string | null }> = [];

    const controller = createExtensionController({
      api: mock.api,
      now: () => 1_700_000_000_000,
      sleep: async () => undefined,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (!url.includes("streetfighter.com")) {
          authHeadersSent.push({
            url,
            auth: new Headers(init?.headers).get("Authorization"),
          });
        }
        if (url.includes("/battlelog/rank") && !url.includes("_next/data")) {
          return new Response(makeBattlelogHtml("b-tok", [makeRawMatch("R_TOK", 100, 1600)], 1), {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }
        if (url.includes("/play.json")) {
          return new Response(
            JSON.stringify({ pageProps: { play: { character_league_infos: [] } } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ status: "ok", replayIds: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });

    // Save Worker A + token
    await controller.handleInternalMessage({
      type: "SAVE_SETTINGS",
      settings: { serverUrl: "https://worker-a.workers.dev" },
      ingestToken: "tok_worker_a",
    });

    // Same-origin edit (maxPages) preserves token
    const sameOriginRes = await controller.handleInternalMessage({
      type: "SAVE_SETTINGS",
      settings: { maxPages: 5 },
    });
    expect(sameOriginRes.status?.hasIngestToken).toBe(true);

    // Changing origin without new token clears/withholds Worker A's token
    const changedOriginRes = await controller.handleInternalMessage({
      type: "SAVE_SETTINGS",
      settings: { serverUrl: "https://worker-b.workers.dev" },
    });
    expect(changedOriginRes.status?.hasIngestToken).toBe(false);

    await controller.runSync("auto", "popup");
    const workerBReqs = authHeadersSent.filter((r) => r.url.includes("worker-b.workers.dev"));
    expect(workerBReqs.length).toBeGreaterThan(0);
    expect(workerBReqs.every((r) => r.auth === null)).toBe(true);

    // Switching to loopback with a new token binds to loopback
    await controller.handleInternalMessage({
      type: "SAVE_SETTINGS",
      settings: { serverUrl: "http://127.0.0.1:47654" },
      ingestToken: "tok_local",
    });
    await controller.runSync("auto", "popup");
    const localReqs = authHeadersSent.filter((r) => r.url.includes("127.0.0.1:47654/ingest"));
    expect(localReqs[0]?.auth).toBe("Bearer tok_local");
  });

  test("keeps automation recoverable when re-auth succeeds on Buckler but Worker returns 503, and preserves download mode on retry", async () => {
    // 1. Re-auth Buckler succeeds, Worker 503 -> authRequired clears, pendingDeliveryRetry retries on heartbeat and succeeds
    const mock = createMockChromeApi();
    let bucklerAuthed = false;
    let workerStatus = 503;

    const controller = createExtensionController({
      api: mock.api,
      now: () => 1_700_000_000_000,
      sleep: async () => undefined,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("streetfighter.com")) {
          if (!bucklerAuthed) {
            return new Response("Unauthorized", { status: 401 });
          }
          if (url.includes("/battlelog/rank") && !url.includes("_next/data")) {
            return new Response(makeBattlelogHtml("b-503", [makeRawMatch("R_503", 100, 1600)], 1), {
              status: 200,
              headers: { "Content-Type": "text/html" },
            });
          }
          return new Response(
            JSON.stringify({ pageProps: { play: { character_league_infos: [] } } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/health")) {
          return new Response(JSON.stringify({ status: "ok", knownMatchesCount: 0 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/known-replays")) {
          return new Response(JSON.stringify({ replayIds: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/ingest")) {
          if (workerStatus !== 200) {
            return new Response(JSON.stringify({ error: "Service Unavailable" }), {
              status: workerStatus,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ status: "ok", insertedCount: 1, totalMatches: 1 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("Not found", { status: 404 });
      }) as unknown as typeof fetch,
    });

    await controller.handleInternalMessage({
      type: "SAVE_SETTINGS",
      settings: { serverUrl: "https://sf6-stats.edwardkcyu.workers.dev" },
      ingestToken: "tok_503",
    });

    const authFail = await controller.runSync("auto", "popup");
    expect(authFail.ok).toBe(false);
    expect(authFail.status?.autoSync.authRequired).toBe(true);

    // User logs into Buckler, but Worker returns 503
    bucklerAuthed = true;
    const reauth503 = await controller.handleInternalMessage({
      type: "BUCKLER_SESSION_READY",
      pageUrl: "https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank",
    });
    expect(reauth503.ok).toBe(false);
    expect(reauth503.status?.autoSync.authRequired).toBe(false);
    expect(reauth503.status?.autoSync.pendingDeliveryRetry).toBe(true);

    // Worker recovers -> next heartbeat retries immediately and succeeds
    workerStatus = 200;
    const retryCheck = await controller.handleHeartbeatCheck("alarm");
    expect(retryCheck.ran).toBe(true);
    expect(retryCheck.response?.ok).toBe(true);
    expect(retryCheck.response?.status?.autoSync.pendingDeliveryRetry).toBe(false);

    // 2. Download Batch JSON hitting 401 preserves deliveryMode: "download" on re-auth
    const mockDl = createMockChromeApi();
    let dlAuthed = false;
    let ingestPosts = 0;
    const ctrlDl = createExtensionController({
      api: mockDl.api,
      now: () => 1_700_000_000_000,
      sleep: async () => undefined,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/ingest")) {
          ingestPosts += 1;
        }
        if (!dlAuthed) {
          return new Response("Unauthorized", { status: 401 });
        }
        if (url.includes("/battlelog/rank") && !url.includes("_next/data")) {
          return new Response(makeBattlelogHtml("b-dl", [makeRawMatch("R_DL", 100, 1600)], 1), {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }
        return new Response(
          JSON.stringify({ pageProps: { play: { character_league_infos: [] } } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    const dlAuthFail = await ctrlDl.handleInternalMessage({
      type: "START_SYNC",
      deliveryMode: "download",
    });
    expect(dlAuthFail.ok).toBe(false);
    expect(dlAuthFail.status?.autoSync.pendingDeliveryMode).toBe("download");

    dlAuthed = true;
    const dlResumed = await ctrlDl.handleInternalMessage({
      type: "BUCKLER_SESSION_READY",
      pageUrl: "https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank",
    });
    expect(dlResumed.ok).toBe(true);
    expect(dlResumed.status?.lastSync?.delivery).toBe("download");
    expect(mockDl.downloads).toHaveLength(1);
    expect(ingestPosts).toBe(0);
  });

  test("preserves pendingDeliveryRetry across explicit downloads, runs due check on exact 24h boundary, and respects autoSyncEnabled=false on re-auth", async () => {
    // 1. Explicit download preserves pendingDeliveryRetry
    const mock = createMockChromeApi();
    let workerStatus = 503;
    let clock = 1_700_000_000_000;
    const controller = createExtensionController({
      api: mock.api,
      now: () => clock,
      sleep: async () => undefined,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/battlelog/rank") && !url.includes("_next/data")) {
          // Simulate 5-second sync duration
          clock += 5_000;
          return new Response(makeBattlelogHtml("b-exact", [makeRawMatch("R_EX", 100, 1600)], 1), {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }
        if (url.includes("/play.json")) {
          return new Response(
            JSON.stringify({ pageProps: { play: { character_league_infos: [] } } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/health")) {
          return new Response(JSON.stringify({ status: "ok", knownMatchesCount: 0 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/known-replays")) {
          return new Response(JSON.stringify({ replayIds: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/ingest")) {
          if (workerStatus !== 200) {
            return new Response(JSON.stringify({ error: "Unavailable" }), {
              status: workerStatus,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ status: "ok", insertedCount: 1, totalMatches: 1 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("Not found", { status: 404 });
      }) as unknown as typeof fetch,
    });

    await controller.handleInternalMessage({
      type: "SAVE_SETTINGS",
      settings: { serverUrl: "https://sf6-stats.edwardkcyu.workers.dev" },
      ingestToken: "tok_exact",
    });

    // Auto sync fails with 503 -> sets pendingDeliveryRetry
    await controller.runSync("auto", "popup");
    // Explicit download succeeds -> must preserve pendingDeliveryRetry: true
    const dlRes = await controller.runSync("download", "popup");
    expect(dlRes.ok).toBe(true);
    expect(dlRes.status?.autoSync.pendingDeliveryRetry).toBe(true);

    // Worker recovers -> heartbeat retries and succeeds, recording startedAt as lastSuccessSyncAt
    workerStatus = 200;
    const tick0 = clock;
    const retryRes = await controller.handleHeartbeatCheck("alarm");
    expect(retryRes.ran).toBe(true);
    expect(retryRes.response?.ok).toBe(true);
    expect(retryRes.response?.status?.autoSync.pendingDeliveryRetry).toBe(false);
    expect(retryRes.response?.status?.autoSync.lastSuccessSyncAt).toBe(tick0);

    // Exactly 24h after tick0 -> due immediately on the 24th tick even though sync took 5s
    clock = tick0 + 24 * 3_600_000;
    const exactTickRes = await controller.handleHeartbeatCheck("alarm");
    expect(exactTickRes.ran).toBe(true);

    // 2. Disabling autoSyncEnabled after scheduled auth failure prevents BUCKLER_SESSION_READY from auto-running
    const mockDis = createMockChromeApi();
    let authed = false;
    let bucklerHitsAfterDisable = 0;
    const ctrlDis = createExtensionController({
      api: mockDis.api,
      now: () => 1_700_000_000_000,
      sleep: async () => undefined,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/health")) {
          return new Response(JSON.stringify({ status: "ok", knownMatchesCount: 0 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("streetfighter.com")) {
          if (!authed) {
            return new Response("Unauthorized", { status: 401 });
          }
          bucklerHitsAfterDisable += 1;
          return new Response(makeBattlelogHtml("b-dis", [], 1), {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }
        return new Response(JSON.stringify({ replayIds: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });

    const schedFail = await ctrlDis.handleHeartbeatCheck("alarm");
    expect(schedFail.ran).toBe(true);
    expect(schedFail.response?.status?.autoSync.authRequired).toBe(true);
    expect(schedFail.response?.status?.autoSync.pendingAuthTrigger).toBe("alarm");

    await ctrlDis.handleInternalMessage({
      type: "SAVE_SETTINGS",
      settings: { autoSyncEnabled: false },
    });
    authed = true;
    const afterDisable = await ctrlDis.handleInternalMessage({
      type: "BUCKLER_SESSION_READY",
      pageUrl: "https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank",
    });
    expect(afterDisable.ok).toBe(true);
    expect(bucklerHitsAfterDisable).toBe(0);
    expect(afterDisable.status?.autoSync.pendingAuthRetry).toBe(false);
  });

  test("computes nextScheduledSyncAt and formats Last/Next Run timestamps for popup", async () => {
    const baseNow = Date.UTC(2026, 11, 10, 10, 0, 0);
    const nextAlarm = baseNow + 45 * 60_000; // 10:45 UTC (hourly heartbeat tick)
    const periodMs = 60 * 60_000;

    // 1. Pure computeNextScheduledSyncAt cases
    expect(
      computeNextScheduledSyncAt(
        baseNow,
        DEFAULT_AUTO_SYNC_STATE,
        { ...DEFAULT_SETTINGS, autoSyncEnabled: false },
        nextAlarm,
      ),
    ).toBeNull();

    expect(
      computeNextScheduledSyncAt(
        baseNow,
        { ...DEFAULT_AUTO_SYNC_STATE, authRequired: true },
        DEFAULT_SETTINGS,
        nextAlarm,
      ),
    ).toBeNull();

    expect(
      computeNextScheduledSyncAt(baseNow, DEFAULT_AUTO_SYNC_STATE, DEFAULT_SETTINGS, nextAlarm),
    ).toBe(nextAlarm);

    expect(
      computeNextScheduledSyncAt(
        baseNow,
        {
          ...DEFAULT_AUTO_SYNC_STATE,
          lastSuccessSyncAt: baseNow - 3_600_000,
          pendingDeliveryRetry: true,
        },
        DEFAULT_SETTINGS,
        nextAlarm,
      ),
    ).toBe(nextAlarm);

    // Synced 2h ago (08:00 UTC) with 24h interval -> due at 08:00 UTC next day;
    // heartbeat ticks at 10:45, 11:45, ... so first tick >= 08:00 next day is 08:45 UTC (22 steps from 10:45).
    const lastSuccess = baseNow - 2 * 3_600_000;
    const snapped = computeNextScheduledSyncAt(
      baseNow,
      { ...DEFAULT_AUTO_SYNC_STATE, lastSuccessSyncAt: lastSuccess },
      DEFAULT_SETTINGS,
      nextAlarm,
    );
    expect(snapped).toBe(nextAlarm + 22 * periodMs);
    expect(snapped).toBeGreaterThanOrEqual(lastSuccess + 24 * 3_600_000);

    // Due already in the past -> nextAlarm
    expect(
      computeNextScheduledSyncAt(
        baseNow,
        { ...DEFAULT_AUTO_SYNC_STATE, lastSuccessSyncAt: baseNow - 25 * 3_600_000 },
        DEFAULT_SETTINGS,
        nextAlarm,
      ),
    ).toBe(nextAlarm);

    // No alarm registered yet -> falls back to max(dueAt, nowMs)
    expect(
      computeNextScheduledSyncAt(
        baseNow,
        { ...DEFAULT_AUTO_SYNC_STATE, lastSuccessSyncAt: lastSuccess },
        DEFAULT_SETTINGS,
        null,
      ),
    ).toBe(lastSuccess + 24 * 3_600_000);

    // 2. Integration with controller.buildStatusSnapshot() + describeRunTimestamps()
    const mock = createMockChromeApi();
    const clock = baseNow;
    let authed = true;
    const controller = createExtensionController({
      api: mock.api,
      now: () => clock,
      sleep: async () => undefined,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (!authed) {
          return new Response("Unauthorized", { status: 401 });
        }
        if (url.includes("/battlelog/rank") && !url.includes("_next/data")) {
          return new Response(makeBattlelogHtml("b-ts", [], 1), {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }
        if (url.includes("/battlelog/rank.json")) {
          return new Response(
            JSON.stringify({ pageProps: { current_page: 1, total_page: 1, replay_list: [] } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/play.json")) {
          return new Response(
            JSON.stringify({ pageProps: { play: { character_league_infos: [] } } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ status: "ok", replayIds: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });

    await controller.handleInstalled({ reason: "install" });
    mock.alarms.set(DAILY_HEARTBEAT_ALARM, {
      name: DAILY_HEARTBEAT_ALARM,
      scheduledTime: nextAlarm,
      periodInMinutes: 60,
    });
    const initialSnap = await controller.buildStatusSnapshot();
    expect(initialSnap.nextAlarmAt).not.toBeNull();
    expect(initialSnap.nextScheduledSyncAt).toBe(initialSnap.nextAlarmAt);

    const initialView = describeRunTimestamps(initialSnap, "en-US", "UTC");
    expect(initialView.lastRun.text).toBe("Never");
    expect(initialView.lastRun.iso).toBeNull();
    expect(initialView.lastRun.tone).toBe("muted");
    expect(initialView.nextRun.iso).toBe(new Date(initialSnap.nextScheduledSyncAt!).toISOString());
    expect(initialView.nextRun.tone).toBe("default");

    const syncRes = await controller.runSync("auto", "popup");
    expect(syncRes.ok).toBe(true);
    const syncedSnap = await controller.buildStatusSnapshot();
    expect(syncedSnap.lastSync?.completedAt).toBe(clock);
    expect(syncedSnap.nextScheduledSyncAt).toBe(
      computeNextScheduledSyncAt(
        clock,
        syncedSnap.autoSync,
        syncedSnap.settings,
        syncedSnap.nextAlarmAt,
      ),
    );

    const syncedView = describeRunTimestamps(syncedSnap, "en-US", "UTC");
    expect(syncedView.lastRun.text).toContain("Dec 10");
    expect(syncedView.lastRun.iso).toBe(new Date(clock).toISOString());
    expect(syncedView.lastRun.tone).toBe("default");
    expect(syncedView.nextRun.text).toContain("Dec 11");
    expect(syncedView.nextRun.title).toContain("hourly check:");

    // Auth expired -> Paused (auth)
    authed = false;
    await controller.runSync("auto", "alarm");
    const authSnap = await controller.buildStatusSnapshot();
    expect(authSnap.nextScheduledSyncAt).toBeNull();
    const authView = describeRunTimestamps(authSnap, "en-US", "UTC");
    expect(authView.nextRun.text).toBe("Paused (auth)");
    expect(authView.nextRun.tone).toBe("warn");

    // Disabled auto-sync -> Manual only
    await controller.handleInternalMessage({
      type: "SAVE_SETTINGS",
      settings: { autoSyncEnabled: false },
    });
    const disabledSnap = await controller.buildStatusSnapshot();
    expect(disabledSnap.nextScheduledSyncAt).toBeNull();
    const disabledView = describeRunTimestamps(
      { ...disabledSnap, autoSync: { ...disabledSnap.autoSync, authRequired: false } },
      "en-US",
      "UTC",
    );
    expect(disabledView.nextRun.text).toBe("Manual only");
    expect(disabledView.nextRun.tone).toBe("muted");
  });

  test("forwards piggybacked /play.json battleStats to /api/ingest with zero extra Buckler requests", async () => {
    const mock = createMockChromeApi();
    const bucklerUrls: string[] = [];
    const captured: {
      body: {
        playSnapshot?: {
          battleStats?: {
            corner_time_sec: number;
            cornered_time_sec: number;
            rank_match_play_count: number;
            casual_match_play_count: number;
          };
        };
      } | null;
    } = { body: null };

    const controller = createExtensionController({
      api: mock.api,
      now: () => 1_797_754_800_000,
      sleep: async () => undefined,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("streetfighter.com")) {
          bucklerUrls.push(url);
          if (url.includes("/battlelog/rank") && !url.includes("_next/data")) {
            return new Response(makeBattlelogHtml("b-corner", [], 1), {
              status: 200,
              headers: { "Content-Type": "text/html" },
            });
          }
          if (url.includes("/play.json")) {
            return new Response(
              JSON.stringify({
                pageProps: {
                  sid: "1155748759",
                  play: {
                    current_season_id: 14,
                    battle_stats: {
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
                      stun: 0,
                      throw_count: 2.4,
                      throw_drive_parry: 0.3,
                      throw_tech: 0.4,
                    },
                    character_league_infos: [],
                  },
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (url.includes("/battlelog/rank.json")) {
            return new Response(
              JSON.stringify({ pageProps: { replay_list: [], current_page: 1, total_pages: 1 } }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
        }
        if (url.includes("/health")) {
          return new Response(JSON.stringify({ status: "ok", knownMatchesCount: 0 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/known-replays")) {
          return new Response(JSON.stringify({ replayIds: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/ingest")) {
          captured.body = JSON.parse(String(init?.body ?? "{}")) as typeof captured.body;
          return new Response(JSON.stringify({ status: "ok", insertedCount: 0, totalMatches: 0 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("Not found", { status: 404 });
      }) as unknown as typeof fetch,
    });

    await controller.handleInternalMessage({
      type: "SAVE_SETTINGS",
      settings: { serverUrl: "https://sf6-stats.edwardkcyu.workers.dev" },
      ingestToken: "tok_corner",
    });

    const result = await controller.runSync("auto", "popup");
    expect(result.ok).toBe(true);
    // Exactly 1 /play.json request (no extra Buckler endpoint beyond battlelog + existing /play.json)
    expect(bucklerUrls.filter((u) => u.includes("/play.json"))).toHaveLength(1);
    expect(
      bucklerUrls.every((u) => u.includes("/battlelog/rank") || u.includes("/play.json")),
    ).toBe(true);
    expect(captured.body?.playSnapshot?.battleStats?.corner_time_sec).toBe(4.8);
    expect(captured.body?.playSnapshot?.battleStats?.cornered_time_sec).toBe(12.5);
    expect(captured.body?.playSnapshot?.battleStats?.rank_match_play_count).toBe(3358);
    expect(captured.body?.playSnapshot?.battleStats?.casual_match_play_count).toBe(3294);
  });
});
