import { describe, expect, test } from "bun:test";
import {
  ApiRequestError,
  buildHistoryUrl,
  buildTrajectoryUrl,
  fetchHealth,
  fetchHistory,
  fetchTrajectory,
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
  patchVersion: "all",
  oppControlType: "all",
  dateFrom: "",
  dateTo: "",
};

const BASE_HISTORY_QUERY: GameHistoryQueryOptions = {
  searchQuery: "",
  resultFilter: "all",
  rivalCfnId: null,
  recurringOnly: false,
  sortKey: "playedAt",
  sortDirection: "descending",
  page: 1,
  pageSize: 25,
};

describe("Worker API client URL builders", () => {
  test("buildTrajectoryUrl omits phase when null and includes explicit filters", () => {
    expect(buildTrajectoryUrl(BASE_FILTERS, "")).toBe("/api/trajectory?char=ryu");

    expect(
      buildTrajectoryUrl(
        {
          charId: "all",
          phaseId: 14,
          patchVersion: "4.02",
          oppControlType: "modern",
          dateFrom: "2026-12-01",
          dateTo: "2026-12-10",
        },
        "https://sf6-stats.example.workers.dev/",
      ),
    ).toBe(
      "https://sf6-stats.example.workers.dev/api/trajectory?char=all&phase=14&patch=4.02&control=modern&from=2026-12-01&to=2026-12-10",
    );
  });

  test("buildHistoryUrl serializes search, rival, recurring, sort, and pagination", () => {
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
});

describe("Worker API fetch helpers", () => {
  test("fetchHealth, fetchTrajectory, and fetchHistory parse JSON responses and forward AbortSignal", async () => {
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

    expect(seenUrls).toEqual([
      "/api/health",
      "/api/trajectory?char=ryu",
      "/api/history?char=ryu&sort=playedAt&dir=descending&page=1&pageSize=25",
    ]);
    expect(seenSignals).toEqual([controller.signal, controller.signal, controller.signal]);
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
