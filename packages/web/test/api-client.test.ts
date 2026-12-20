import { describe, expect, test } from "bun:test";
import { localDayEpochBounds } from "@sf6-stats/shared/daily";
import {
  ApiRequestError,
  buildHistoryUrl,
  buildPlayStatsUrl,
  buildTrajectoryUrl,
  fetchHealth,
  fetchHistory,
  fetchPlayStats,
  fetchTrajectory,
  resolveEpochDateBounds,
  type ApiFilterQuery,
} from "../src/api/client";
import {
  EXTENSION_ID_STORAGE_KEY,
  clearSavedExtensionId,
  getExtensionStatus,
  isValidExtensionId,
  pingExtension,
  resolveExtensionId,
  saveExtensionId,
  triggerExtensionSync,
  type ChromeRuntimeLike,
  type ExternalBackgroundResponse,
} from "../src/api/extensionBridge";
import type { GameHistoryQueryOptions } from "../src/types";

const BASE_FILTERS: ApiFilterQuery = {
  charId: "ryu",
  phaseId: null,
  oppControlType: "all",
  dateFrom: "",
  dateTo: "",
};

const BASE_HISTORY_QUERY: GameHistoryQueryOptions = {
  searchQuery: "",
  resultFilter: "all",
  rivalCfnId: null,
  recurringOnly: false,
  selectedDay: null,
  sortKey: "playedAt",
  sortDirection: "descending",
  page: 1,
  pageSize: 25,
};

describe("Worker API client URL builders", () => {
  test("buildTrajectoryUrl omits phase when null and converts FilterBar dates to local fromTs/toTs", () => {
    expect(buildTrajectoryUrl(BASE_FILTERS, "")).toBe("/api/trajectory?char=ryu");

    const fromExpected = localDayEpochBounds("2026-12-01", "Pacific/Auckland").fromTs;
    const toExpected = localDayEpochBounds("2026-12-10", "Pacific/Auckland").toTs;
    const aucklandUrl = buildTrajectoryUrl(
      {
        charId: "all",
        phaseId: 14,
        oppControlType: "modern",
        dateFrom: "2026-12-01",
        dateTo: "2026-12-10",
      },
      "https://sf6-stats.example.workers.dev/",
      "Pacific/Auckland",
    );
    expect(aucklandUrl).toBe(
      `https://sf6-stats.example.workers.dev/api/trajectory?char=all&phase=14&control=modern&fromTs=${fromExpected}&toTs=${toExpected}`,
    );

    const localFrom = localDayEpochBounds("2026-12-01").fromTs;
    const localTo = localDayEpochBounds("2026-12-10").toTs;
    expect(
      buildTrajectoryUrl({ ...BASE_FILTERS, dateFrom: "2026-12-01", dateTo: "2026-12-10" }, ""),
    ).toBe(`/api/trajectory?char=ryu&fromTs=${localFrom}&toTs=${localTo}`);
  });

  test("buildHistoryUrl serializes search, rival, recurring, selectedDay, sort, and pagination", () => {
    expect(buildHistoryUrl(BASE_FILTERS, BASE_HISTORY_QUERY, "")).toBe(
      "/api/history?char=ryu&sort=playedAt&dir=descending&page=1&pageSize=25",
    );

    expect(
      buildHistoryUrl(
        { ...BASE_FILTERS, phaseId: "all" },
        {
          searchQuery: "  Daigo ",
          resultFilter: "win",
          rivalCfnId: 987654,
          recurringOnly: true,
          selectedDay: null,
          sortKey: "mrDelta",
          sortDirection: "ascending",
          page: 3,
          pageSize: 50,
        },
        "",
      ),
    ).toBe(
      "/api/history?char=ryu&phase=all&result=win&rival=987654&recurring=true&q=Daigo&sort=mrDelta&dir=ascending&page=3&pageSize=50",
    );
  });

  test("resolveEpochDateBounds and buildHistoryUrl handle selectedDay, DST bounds, and FilterBar intersections", () => {
    // DST fall-back (25h day in Pacific/Auckland: 2026-04-05)
    const dstFallBack = localDayEpochBounds("2026-04-05", "Pacific/Auckland");
    expect(dstFallBack.toTs - dstFallBack.fromTs + 1).toBe(25 * 3600);
    expect(resolveEpochDateBounds("", "", "2026-04-05", "Pacific/Auckland")).toEqual({
      fromTs: dstFallBack.fromTs,
      toTs: dstFallBack.toTs,
      isEmptyIntersection: false,
    });

    // DST spring-forward (23h day in Pacific/Auckland: 2026-09-27)
    const dstSpringForward = localDayEpochBounds("2026-09-27", "Pacific/Auckland");
    expect(dstSpringForward.toTs - dstSpringForward.fromTs + 1).toBe(23 * 3600);

    // Pinned day inside FilterBar range intersects to the exact pinned day bounds
    const insideBounds = localDayEpochBounds("2026-12-05", "Pacific/Auckland");
    const insideUrl = buildHistoryUrl(
      { ...BASE_FILTERS, dateFrom: "2026-12-01", dateTo: "2026-12-10" },
      { ...BASE_HISTORY_QUERY, selectedDay: "2026-12-05" },
      "",
      "Pacific/Auckland",
    );
    expect(insideUrl).toContain(`fromTs=${insideBounds.fromTs}&toTs=${insideBounds.toTs}`);
    expect(insideUrl).not.toContain("from=");
    expect(insideUrl).not.toContain("to=");

    // Pinned day outside FilterBar range returns empty intersection (fromTs=0&toTs=0) without HTTP 400
    expect(
      resolveEpochDateBounds("2026-12-01", "2026-12-10", "2026-12-13", "Pacific/Auckland"),
    ).toEqual({
      fromTs: 0,
      toTs: 0,
      isEmptyIntersection: true,
    });
    const outsideUrl = buildHistoryUrl(
      { ...BASE_FILTERS, dateFrom: "2026-12-01", dateTo: "2026-12-10" },
      { ...BASE_HISTORY_QUERY, selectedDay: "2026-12-13" },
      "",
      "Pacific/Auckland",
    );
    expect(outsideUrl).toContain("fromTs=0&toTs=0");

    // Malformed dates are safely ignored without throwing
    expect(
      resolveEpochDateBounds("2026-02-29", "not-a-date", "2026-99-99", "Pacific/Auckland"),
    ).toEqual({
      fromTs: null,
      toTs: null,
      isEmptyIntersection: false,
    });
  });

  test("buildPlayStatsUrl sends only phase, fromTs, and toTs (omitting char and control)", () => {
    expect(
      buildPlayStatsUrl({ phaseId: null, dateFrom: "", dateTo: "" }, "", "Pacific/Auckland"),
    ).toBe("/api/play-stats");

    const fromExpected = localDayEpochBounds("2026-12-01", "Pacific/Auckland").fromTs;
    const toExpected = localDayEpochBounds("2026-12-10", "Pacific/Auckland").toTs;
    const url = buildPlayStatsUrl(
      { phaseId: 14, dateFrom: "2026-12-01", dateTo: "2026-12-10" },
      "https://sf6-stats.example.workers.dev/",
      "Pacific/Auckland",
    );
    expect(url).toBe(
      `https://sf6-stats.example.workers.dev/api/play-stats?phase=14&fromTs=${fromExpected}&toTs=${toExpected}`,
    );

    expect(
      buildPlayStatsUrl({ phaseId: "all", dateFrom: "", dateTo: "" }, "", "Pacific/Auckland"),
    ).toBe("/api/play-stats?phase=all");
  });
});

describe("Worker API fetch helpers", () => {
  test("fetchHealth, fetchTrajectory, fetchHistory, and fetchPlayStats parse JSON responses and forward AbortSignal", async () => {
    const seenUrls: string[] = [];
    const seenSignals: Array<AbortSignal | undefined> = [];

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      seenUrls.push(url);
      seenSignals.push(init?.signal ?? undefined);
      return new Response(JSON.stringify({ ok: true, url }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const controller = new AbortController();
    await fetchHealth({ fetchImpl: mockFetch, signal: controller.signal, baseUrl: "" });
    await fetchTrajectory(BASE_FILTERS, {
      fetchImpl: mockFetch,
      signal: controller.signal,
      baseUrl: "",
    });
    await fetchHistory(BASE_FILTERS, BASE_HISTORY_QUERY, {
      fetchImpl: mockFetch,
      signal: controller.signal,
      baseUrl: "",
    });
    await fetchPlayStats(
      { phaseId: 14, dateFrom: "", dateTo: "" },
      { fetchImpl: mockFetch, signal: controller.signal, baseUrl: "" },
    );

    expect(seenUrls).toEqual([
      "/api/health",
      "/api/trajectory?char=ryu",
      "/api/history?char=ryu&sort=playedAt&dir=descending&page=1&pageSize=25",
      "/api/play-stats?phase=14",
    ]);
    expect(seenSignals).toEqual([
      controller.signal,
      controller.signal,
      controller.signal,
      controller.signal,
    ]);
  });

  test("throws ApiRequestError with server error message on non-2xx JSON and fallback on non-JSON", async () => {
    const jsonErrFetch = (async () =>
      new Response(JSON.stringify({ error: "Invalid phase parameter" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;

    await expect(fetchTrajectory(BASE_FILTERS, { fetchImpl: jsonErrFetch })).rejects.toMatchObject({
      name: "ApiRequestError",
      status: 400,
      message: "Invalid phase parameter",
    });

    const textErrFetch = (async () =>
      new Response("Bad Gateway", { status: 502 })) as unknown as typeof fetch;

    try {
      await fetchHealth({ fetchImpl: textErrFetch });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ApiRequestError);
      expect((err as ApiRequestError).status).toBe(502);
      expect((err as ApiRequestError).message).toBe("Request failed (502)");
    }
  });
});

describe("extensionBridge", () => {
  const VALID_EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
  const ENV_EXT_ID = "ponmlkjihgfedcbaponmlkjihgfedcba";

  test("validates Chrome extension IDs and resolves localStorage before env fallback", () => {
    expect(isValidExtensionId(VALID_EXT_ID)).toBe(true);
    expect(isValidExtensionId("  ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP  ")).toBe(true);
    expect(isValidExtensionId("too-short")).toBe(false);
    expect(isValidExtensionId("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz")).toBe(false);

    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    };

    expect(resolveExtensionId({ storage, envId: ENV_EXT_ID })).toBe(ENV_EXT_ID);
    expect(resolveExtensionId({ storage, envId: "invalid" })).toBeNull();

    expect(saveExtensionId(VALID_EXT_ID.toUpperCase(), storage)).toEqual({
      id: VALID_EXT_ID,
      persisted: true,
    });
    expect(store.get(EXTENSION_ID_STORAGE_KEY)).toBe(VALID_EXT_ID);
    expect(resolveExtensionId({ storage, envId: ENV_EXT_ID })).toBe(VALID_EXT_ID);

    const throwingStorage = {
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(saveExtensionId(VALID_EXT_ID, throwingStorage)).toEqual({
      id: VALID_EXT_ID,
      persisted: false,
    });

    clearSavedExtensionId(storage);
    expect(resolveExtensionId({ storage, envId: ENV_EXT_ID })).toBe(ENV_EXT_ID);
  });

  test("handles PING, GET_STATUS, START_SYNC, runtime.lastError, and timeouts", async () => {
    const okRuntime: ChromeRuntimeLike = {
      sendMessage: (_id, msg, cb) => {
        if (msg.type === "PING") {
          cb({ ok: true, version: "0.2.0" });
          return;
        }
        if (msg.type === "GET_STATUS") {
          cb({
            ok: true,
            status: {
              syncing: false,
              progress: {
                state: "idle",
                startedAt: null,
                updatedAt: null,
                currentPage: 0,
                maxPages: 10,
                collectedCount: 0,
                message: "Ready",
              },
              lastSync: {
                completedAt: 1796000000000,
                ok: true,
                collectedCount: 2,
                insertedCount: 2,
              },
              authRequired: false,
              lastSuccessSyncAt: 1796000000000,
            },
          });
          return;
        }
        cb({ ok: false, authRequired: true, error: "Session expired" });
      },
    };

    expect(await pingExtension(VALID_EXT_ID, { runtime: okRuntime })).toEqual({
      connected: true,
      version: "0.2.0",
    });

    const status = await getExtensionStatus(VALID_EXT_ID, { runtime: okRuntime });
    expect(status?.lastSuccessSyncAt).toBe(1796000000000);
    expect(status?.lastSync?.insertedCount).toBe(2);

    const syncRes: ExternalBackgroundResponse = await triggerExtensionSync(VALID_EXT_ID, {
      runtime: okRuntime,
    });
    expect(syncRes).toEqual({
      ok: false,
      authRequired: true,
      error: "Session expired",
    });

    const errRuntime: ChromeRuntimeLike = {
      lastError: { message: "Could not establish connection. Receiving end does not exist." },
      sendMessage: (_id, _msg, cb) => cb(undefined),
    };
    expect(await pingExtension(VALID_EXT_ID, { runtime: errRuntime })).toEqual({
      connected: false,
      error: "Could not establish connection. Receiving end does not exist.",
    });

    const timeoutRuntime: ChromeRuntimeLike = {
      sendMessage: () => {
        // Never invokes callback
      },
    };
    expect(
      await triggerExtensionSync(VALID_EXT_ID, { runtime: timeoutRuntime, timeoutMs: 10 }),
    ).toEqual({
      ok: false,
      timedOut: true,
      error: "Extension did not respond in time.",
    });
  });
});
