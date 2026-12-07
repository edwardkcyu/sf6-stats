import { DEFAULT_CFN_ID } from "@sf6-stats/shared/constants";
import {
  getChromeApi,
  type ActiveTabStatus,
  type BackgroundRequest,
  type BackgroundResponse,
  type ChromeApi,
  type ChromeTabInfo,
  type ContentRequest,
  type ContentResponse,
  type ExtensionSettings,
  type ExtensionStatusSnapshot,
  type SyncProgressState,
  type SyncSummaryRecord,
} from "./chrome-api";
import {
  DEFAULT_DELAY_MS,
  DEFAULT_JITTER_MS,
  DEFAULT_KNOWN_REPLAYS_LIMIT,
  DEFAULT_LOCALE,
  DEFAULT_MAX_PAGES,
  DEFAULT_SERVER_URL,
  isBucklerUrl,
  isLoopbackServerUrl,
  normalizeServerUrl,
  parseBucklerProfileUrl,
} from "./parser";
import {
  buildCaptureBatch,
  deliverCaptureBatch,
  fetchBucklerPlaySnapshot,
  fetchKnownReplayIds,
  fetchLocalServerHealth,
  hasDeliverableCaptureData,
  paginateBucklerBattlelog,
} from "./sync";

const SETTINGS_STORAGE_KEY = "sf6_settings";
const LAST_SYNC_STORAGE_KEY = "sf6_last_sync";
const PROGRESS_STORAGE_KEY = "sf6_sync_progress";
const STALE_LOCK_MS = 120_000;

const DEFAULT_SETTINGS: ExtensionSettings = {
  cfnId: DEFAULT_CFN_ID,
  locale: DEFAULT_LOCALE,
  serverUrl: DEFAULT_SERVER_URL,
  maxPages: DEFAULT_MAX_PAGES,
  delayMs: DEFAULT_DELAY_MS,
};

const IDLE_PROGRESS: SyncProgressState = {
  state: "idle",
  startedAt: null,
  updatedAt: null,
  currentPage: 0,
  maxPages: DEFAULT_MAX_PAGES,
  collectedCount: 0,
  message: "Ready",
};

function sanitizeSettings(raw: Partial<ExtensionSettings> | undefined, base: ExtensionSettings): ExtensionSettings {
  const next: ExtensionSettings = { ...base };

  if (raw?.cfnId !== undefined) {
    const parsed = Number(raw.cfnId);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new Error("CFN ID must be a positive integer");
    }
    next.cfnId = parsed;
  }

  if (raw?.locale !== undefined) {
    const trimmed = raw.locale.trim().toLowerCase();
    if (!/^[a-z]{2,5}(-[a-z0-9]{2,4})?$/.test(trimmed)) {
      throw new Error("Locale must be a valid Buckler locale code (e.g. en, ja)");
    }
    next.locale = trimmed;
  }

  if (raw?.serverUrl !== undefined) {
    if (!isLoopbackServerUrl(raw.serverUrl)) {
      throw new Error("Ingest server URL must use http://127.0.0.1, localhost, or [::1]");
    }
    next.serverUrl = normalizeServerUrl(raw.serverUrl);
  }

  if (raw?.maxPages !== undefined) {
    const parsed = Number(raw.maxPages);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10) {
      throw new Error("Max pages must be an integer between 1 and 10");
    }
    next.maxPages = parsed;
  }

  if (raw?.delayMs !== undefined) {
    const parsed = Number(raw.delayMs);
    if (!Number.isInteger(parsed) || parsed < DEFAULT_DELAY_MS || parsed > 15000) {
      throw new Error(`Page delay must be an integer between ${DEFAULT_DELAY_MS} and 15000 ms`);
    }
    next.delayMs = parsed;
  }

  return next;
}

async function loadSettings(api: ChromeApi): Promise<ExtensionSettings> {
  const stored = await api.storage.local.get(SETTINGS_STORAGE_KEY);
  const raw = stored[SETTINGS_STORAGE_KEY] as Partial<ExtensionSettings> | undefined;
  try {
    return sanitizeSettings(raw, DEFAULT_SETTINGS);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

async function loadProgress(api: ChromeApi): Promise<SyncProgressState> {
  const stored = await api.storage.session.get(PROGRESS_STORAGE_KEY);
  const raw = stored[PROGRESS_STORAGE_KEY] as SyncProgressState | undefined;
  if (!raw) {
    return { ...IDLE_PROGRESS };
  }
  if (
    raw.state === "syncing" &&
    raw.updatedAt !== null &&
    Date.now() - raw.updatedAt > STALE_LOCK_MS
  ) {
    const reset: SyncProgressState = { ...IDLE_PROGRESS };
    await api.storage.session.set({ [PROGRESS_STORAGE_KEY]: reset });
    return reset;
  }
  return raw;
}

async function saveProgress(api: ChromeApi, progress: SyncProgressState): Promise<void> {
  await api.storage.session.set({ [PROGRESS_STORAGE_KEY]: progress });
}

async function loadLastSync(api: ChromeApi): Promise<SyncSummaryRecord | null> {
  const stored = await api.storage.local.get(LAST_SYNC_STORAGE_KEY);
  return (stored[LAST_SYNC_STORAGE_KEY] as SyncSummaryRecord | undefined) ?? null;
}

async function findBucklerTab(
  api: ChromeApi,
  settings: ExtensionSettings,
): Promise<{ tab: ChromeTabInfo | null; status: ActiveTabStatus }> {
  const [activeTab] = await api.tabs.query({ active: true, currentWindow: true });
  const evaluateTab = (tab: ChromeTabInfo | undefined): ActiveTabStatus => {
    const url = tab?.url ?? null;
    if (!url || !isBucklerUrl(url)) {
      return {
        id: tab?.id ?? null,
        url,
        onBuckler: false,
        onTargetBattlelog: false,
      };
    }
    const parsed = parseBucklerProfileUrl(url);
    return {
      id: tab?.id ?? null,
      url,
      onBuckler: true,
      onTargetBattlelog: Boolean(
        parsed && parsed.isBattlelogRank && parsed.cfnId === settings.cfnId,
      ),
      onTargetPlay: Boolean(parsed && parsed.isPlayPage && parsed.cfnId === settings.cfnId),
    };
  };

  const activeStatus = evaluateTab(activeTab);
  if (activeStatus.onBuckler && activeTab?.id !== undefined) {
    return { tab: activeTab, status: activeStatus };
  }

  const bucklerTabs = await api.tabs.query({
    url: ["https://www.streetfighter.com/6/buckler/*"],
  });
  const preferred =
    bucklerTabs.find((t) => {
      const evaluated = evaluateTab(t);
      return evaluated.onTargetBattlelog || evaluated.onTargetPlay;
    }) ??
    bucklerTabs[0] ??
    null;
  if (preferred && preferred.id !== undefined) {
    return { tab: preferred, status: evaluateTab(preferred) };
  }

  return { tab: null, status: activeStatus };
}

async function buildStatusSnapshot(api: ChromeApi): Promise<ExtensionStatusSnapshot> {
  const settings = await loadSettings(api);
  const [progress, lastSync, tabResult, server] = await Promise.all([
    loadProgress(api),
    loadLastSync(api),
    findBucklerTab(api, settings),
    fetchLocalServerHealth(settings.serverUrl),
  ]);

  return {
    settings,
    progress,
    lastSync,
    activeTab: tabResult.status,
    server,
  };
}

async function sendTabMessage(
  api: ChromeApi,
  tabId: number,
  message: ContentRequest,
): Promise<ContentResponse> {
  const response = (await api.tabs.sendMessage(tabId, message)) as ContentResponse | undefined;
  if (!response) {
    throw new Error(
      "No response from Buckler page script. Reload the Buckler tab and try again.",
    );
  }
  if (!response.ok) {
    throw new Error(response.error);
  }
  return response;
}

async function setBadge(api: ChromeApi, text: string, color: string): Promise<void> {
  await api.action.setBadgeBackgroundColor({ color });
  await api.action.setBadgeText({ text });
}

async function downloadJsonInServiceWorker(
  api: ChromeApi,
  filename: string,
  jsonText: string,
): Promise<void> {
  const dataUrl = `data:application/json;charset=utf-8,${encodeURIComponent(jsonText)}`;
  await api.downloads.download({
    url: dataUrl,
    filename,
    saveAs: false,
    conflictAction: "uniquify",
  });
}

async function runSync(
  api: ChromeApi,
  deliveryMode: "auto" | "download",
): Promise<BackgroundResponse> {
  const currentProgress = await loadProgress(api);
  if (currentProgress.state === "syncing") {
    return {
      ok: false,
      error: "A Buckler sync is already in progress.",
      status: await buildStatusSnapshot(api),
    };
  }

  const settings = await loadSettings(api);
  const { tab } = await findBucklerTab(api, settings);
  if (!tab || tab.id === undefined) {
    return {
      ok: false,
      error: "Open your logged-in Buckler Ranked Battlelog tab before syncing.",
      status: await buildStatusSnapshot(api),
    };
  }

  const tabId = tab.id;
  const startedAt = Date.now();
  await saveProgress(api, {
    state: "syncing",
    startedAt,
    updatedAt: startedAt,
    currentPage: 0,
    maxPages: settings.maxPages,
    collectedCount: 0,
    message: "Reading Buckler __NEXT_DATA__...",
  });
  await setBadge(api, "...", "#2563eb");

  try {
    const nextDataResp = await sendTabMessage(api, tabId, { type: "GET_NEXT_DATA" });
    if (!("context" in nextDataResp)) {
      throw new Error("Unexpected response from Buckler content script");
    }

    const context = nextDataResp.context;
    const parsedTabUrl = parseBucklerProfileUrl(nextDataResp.pageUrl);
    const activeLocale = parsedTabUrl?.locale ?? context.locale ?? settings.locale;

    const knownReplayIds =
      deliveryMode === "auto"
        ? await fetchKnownReplayIds(settings.serverUrl, DEFAULT_KNOWN_REPLAYS_LIMIT)
        : new Set<string>();

    const pagination = await paginateBucklerBattlelog({
      buildId: context.buildId,
      cfnId: settings.cfnId,
      locale: activeLocale,
      maxPages: settings.maxPages,
      baseDelayMs: Math.max(DEFAULT_DELAY_MS, settings.delayMs),
      jitterMs: DEFAULT_JITTER_MS,
      knownReplayIds,
      // Always fetch a fresh page 1 so leaving the Buckler tab open across matches never serves stale __NEXT_DATA__.
      initialPage1: null,
      fetchPage: async (dataUrl) => {
        const resp = await sendTabMessage(api, tabId, {
          type: "FETCH_BATTLELOG_PAGE",
          url: dataUrl,
        });
        if (!("payload" in resp)) {
          throw new Error("Unexpected battlelog page response");
        }
        return resp.payload;
      },
      onProgress: async (p) => {
        await saveProgress(api, {
          state: "syncing",
          startedAt,
          updatedAt: Date.now(),
          currentPage: p.page,
          maxPages: p.maxPages,
          collectedCount: p.collectedCount,
          message: `Fetched page ${p.page}/${p.maxPages} (${p.collectedCount} new matches)`,
        });
      },
    });

    const playResult = await fetchBucklerPlaySnapshot({
      buildId: context.buildId,
      cfnId: settings.cfnId,
      locale: activeLocale,
      shouldDelay: pagination.pagesFetched > 0,
      baseDelayMs: Math.max(DEFAULT_DELAY_MS, settings.delayMs),
      jitterMs: DEFAULT_JITTER_MS,
      fetchPlay: async (dataUrl) => {
        const resp = await sendTabMessage(api, tabId, {
          type: "FETCH_PLAY_PAGE",
          url: dataUrl,
        });
        if (!("payload" in resp)) {
          throw new Error("Unexpected play page response");
        }
        return resp.payload;
      },
      onProgress: async (message) => {
        await saveProgress(api, {
          state: "syncing",
          startedAt,
          updatedAt: Date.now(),
          currentPage: pagination.pagesProcessed,
          maxPages: settings.maxPages,
          collectedCount: pagination.matches.length,
          message,
        });
      },
    });

    const batch = buildCaptureBatch({
      cfnId: settings.cfnId,
      locale: activeLocale,
      pagination,
      profileCurrentMr: playResult.favoriteMr ?? context.profileCurrentMr,
      playSnapshot: playResult.playSnapshot,
    });

    const playSnapshotChars = playResult.playSnapshot?.characters.length ?? 0;

    if (!hasDeliverableCaptureData(batch)) {
      const summary: SyncSummaryRecord = {
        completedAt: Date.now(),
        ok: true,
        delivery: "none",
        pagesFetched: pagination.pagesFetched,
        pagesProcessed: pagination.pagesProcessed,
        collectedCount: 0,
        earlyExitHit: pagination.earlyExitHit,
        stopReason: pagination.stopReason,
        playSnapshotChars,
        ...(playResult.error ? { playSnapshotError: playResult.error } : {}),
        calibration: batch.calibration,
      };
      await api.storage.local.set({ [LAST_SYNC_STORAGE_KEY]: summary });
      await setBadge(api, "0", "#64748b");
      return {
        ok: true,
        status: await buildStatusSnapshot(api),
      };
    }

    const delivery = await deliverCaptureBatch(batch, {
      mode: deliveryMode,
      serverUrl: settings.serverUrl,
      downloadBatch: async (filename, jsonText) => {
        await downloadJsonInServiceWorker(api, filename, jsonText);
      },
    });

    const snapshotsArchived = delivery.ingestResponse?.snapshotsArchived ?? 0;
    const tailSettledCount =
      delivery.ingestResponse?.tailSettlements?.filter((t) => t.status === "settled").length ?? 0;

    const summary: SyncSummaryRecord = {
      completedAt: Date.now(),
      ok: delivery.ok,
      delivery: delivery.delivery,
      pagesFetched: pagination.pagesFetched,
      pagesProcessed: pagination.pagesProcessed,
      collectedCount: batch.matches.length,
      earlyExitHit: pagination.earlyExitHit,
      stopReason: pagination.stopReason,
      insertedCount: delivery.ingestResponse?.insertedCount,
      duplicateCount: delivery.ingestResponse?.duplicateCount,
      archivedCount: delivery.ingestResponse?.archivedCount,
      totalMatches: delivery.ingestResponse?.totalMatches,
      playSnapshotChars,
      ...(playResult.error ? { playSnapshotError: playResult.error } : {}),
      snapshotsArchived,
      tailSettledCount,
      filename: delivery.filename,
      calibration: batch.calibration,
      error: delivery.error,
    };

    await api.storage.local.set({ [LAST_SYNC_STORAGE_KEY]: summary });
    if (delivery.ok) {
      if (batch.matches.length > 0) {
        const countText = String(delivery.ingestResponse?.insertedCount ?? batch.matches.length);
        await setBadge(api, countText, "#16a34a");
      } else if (delivery.delivery === "download" || snapshotsArchived > 0 || tailSettledCount > 0) {
        await setBadge(api, "MR", "#16a34a");
      } else {
        await setBadge(api, "0", "#64748b");
      }
    } else {
      await setBadge(api, "ERR", "#dc2626");
    }

    const status = await buildStatusSnapshot(api);
    if (delivery.ok) {
      return {
        ok: true,
        status,
      };
    }

    return {
      ok: false,
      error: delivery.error ?? "Delivery failed",
      status,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failureSummary: SyncSummaryRecord = {
      completedAt: Date.now(),
      ok: false,
      delivery: "none",
      pagesFetched: 0,
      pagesProcessed: 0,
      collectedCount: 0,
      earlyExitHit: false,
      stopReason: "empty_page",
      error: message,
    };
    await api.storage.local.set({ [LAST_SYNC_STORAGE_KEY]: failureSummary });
    await setBadge(api, "ERR", "#dc2626");
    return {
      ok: false,
      error: message,
      status: await buildStatusSnapshot(api),
    };
  } finally {
    await saveProgress(api, { ...IDLE_PROGRESS });
  }
}

const chromeApi = getChromeApi();

// Register MV3 lifecycle listeners synchronously at top level.
chromeApi.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install") {
    void (async () => {
      const existing = await chromeApi.storage.local.get(SETTINGS_STORAGE_KEY);
      if (!existing[SETTINGS_STORAGE_KEY]) {
        await chromeApi.storage.local.set({ [SETTINGS_STORAGE_KEY]: DEFAULT_SETTINGS });
      }
      await saveProgress(chromeApi, { ...IDLE_PROGRESS });
    })();
  }
});

chromeApi.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const req = message as BackgroundRequest | undefined;
  if (!req || !req.type) {
    return;
  }

  (async () => {
    try {
      if (req.type === "GET_STATUS") {
        sendResponse({
          ok: true,
          status: await buildStatusSnapshot(chromeApi),
        } satisfies BackgroundResponse);
        return;
      }

      if (req.type === "SAVE_SETTINGS") {
        const current = await loadSettings(chromeApi);
        const updated = sanitizeSettings(req.settings, current);
        await chromeApi.storage.local.set({ [SETTINGS_STORAGE_KEY]: updated });
        sendResponse({
          ok: true,
          status: await buildStatusSnapshot(chromeApi),
        } satisfies BackgroundResponse);
        return;
      }

      if (req.type === "START_SYNC") {
        const result = await runSync(chromeApi, req.deliveryMode ?? "auto");
        sendResponse(result);
        return;
      }

      sendResponse({ ok: false, error: "Unsupported request type" } satisfies BackgroundResponse);
    } catch (error) {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      } satisfies BackgroundResponse);
    }
  })();

  return true;
});
