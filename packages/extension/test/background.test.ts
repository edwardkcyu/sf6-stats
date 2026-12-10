import { describe, expect, test } from "bun:test";
import type {
  ChromeAlarmInfo,
  ChromeApi,
  ChromeMessageSender,
  ChromeNotificationOptions,
  ChromeStorageArea,
  ChromeTabInfo,
} from "../src/chrome-api";
import {
  AUTH_NOTIFICATION_ID,
  DAILY_HEARTBEAT_ALARM,
  SYNC_COMMAND_NAME,
  createExtensionController,
} from "../src/worker-core";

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
  const notifications = new Map<string, ChromeNotificationOptions>();
  const createdTabs: Array<{ url: string; active?: boolean }> = [];
  const downloads: Array<{ url: string; filename?: string }> = [];
  const badgeHistory: Array<{ text?: string; color?: string }> = [];

  const installedListeners: Array<(details: { reason: string }) => void> = [];
  const startupListeners: Array<() => void> = [];
  const alarmListeners: Array<(alarm: ChromeAlarmInfo) => void> = [];
  const notificationClickListeners: Array<(id: string) => void> = [];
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
        badgeHistory.push({ text });
      },
      setBadgeBackgroundColor: async ({ color }) => {
        badgeHistory.push({ color });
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
    notifications: {
      create: async (id, options) => {
        notifications.set(id, options);
        return id;
      },
      clear: async (id) => notifications.delete(id),
      onClicked: {
        addListener: (cb) => notificationClickListeners.push(cb),
      },
      onButtonClicked: {
        addListener: () => undefined,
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
    notifications,
    createdTabs,
    downloads,
    badgeHistory,
    installedListeners,
    startupListeners,
    alarmListeners,
    notificationClickListeners,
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
    let clock = 1_700_000_000_000;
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

  test("detects Buckler session expiry (401, login redirect, missing __NEXT_DATA__, non-JSON), alerts, and auto-resumes on reauth", async () => {
    const scenarios = [
      {
        name: "HTTP 401",
        fetchImpl: (async () => new Response("Unauthorized", { status: 401 })) as unknown as typeof fetch,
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
      expect(mock.badgeHistory.some((b) => b.text === "AUTH"), scenario.name).toBe(true);

      const notif = mock.notifications.get(AUTH_NOTIFICATION_ID);
      expect(notif, scenario.name).toBeDefined();
      expect(notif?.iconUrl.startsWith("data:image/png;base64,")).toBe(true);

      // Clicking notification opens Buckler Battlelog tab
      await controller.handleNotificationAction(AUTH_NOTIFICATION_ID);
      expect(mock.createdTabs).toHaveLength(1);
      expect(mock.createdTabs[0]!.url).toContain("/6/buckler/en/profile/1155748759/battlelog/rank");
      expect(mock.notifications.has(AUTH_NOTIFICATION_ID)).toBe(false);
    }

    // Re-auth resume when content script sends BUCKLER_SESSION_READY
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

    recovered = true;
    const resumed = await controller.handleInternalMessage({
      type: "BUCKLER_SESSION_READY",
      pageUrl: "https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank",
    });
    expect(resumed.ok).toBe(true);
    expect(resumed.status?.autoSync.authRequired).toBe(false);
    expect(resumed.status?.autoSync.pendingAuthRetry).toBe(false);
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

    // Keyboard shortcut triggers sync
    await controller.handleCommand(SYNC_COMMAND_NAME);
    const finalStatus = await controller.buildStatusSnapshot();
    expect(finalStatus.lastSync?.trigger).toBe("command");
  });
});
