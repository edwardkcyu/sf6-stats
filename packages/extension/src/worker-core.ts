import { DEFAULT_CFN_ID } from "@sf6-stats/shared/constants";
import type {
  ActiveTabStatus,
  AutoSyncState,
  BackgroundRequest,
  BackgroundResponse,
  ChromeApi,
  ChromeMessageSender,
  ChromeTabInfo,
  ExtensionSettings,
  ExtensionStatusSnapshot,
  ExternalBackgroundRequest,
  ExternalBackgroundResponse,
  ExternalStatusSnapshot,
  SyncProgressState,
  SyncSummaryRecord,
  SyncTrigger,
} from "./chrome-api";
import {
  DEFAULT_DELAY_MS,
  DEFAULT_JITTER_MS,
  DEFAULT_KNOWN_REPLAYS_LIMIT,
  DEFAULT_LOCALE,
  DEFAULT_MAX_PAGES,
  DEFAULT_SERVER_URL,
  isAllowedServerUrl,
  isBucklerUrl,
  isLoopbackServerUrl,
  isRemoteHttpsServerUrl,
  normalizeServerUrl,
  parseBucklerProfileUrl,
} from "./parser";
import {
  BucklerAuthError,
  buildCaptureBatch,
  deliverCaptureBatch,
  fetchBucklerBattlelogContext,
  fetchBucklerJsonDirect,
  fetchBucklerPlaySnapshot,
  fetchIngestServerHealth,
  fetchKnownReplayIds,
  hasDeliverableCaptureData,
  isBucklerAuthError,
  paginateBucklerBattlelog,
} from "./sync";

export const SETTINGS_STORAGE_KEY = "sf6_settings";
export const TOKEN_STORAGE_KEY = "sf6_ingest_token";
export const LAST_SYNC_STORAGE_KEY = "sf6_last_sync";
export const AUTO_SYNC_STORAGE_KEY = "sf6_auto_sync_state";
export const PROGRESS_STORAGE_KEY = "sf6_sync_progress";

export const DAILY_HEARTBEAT_ALARM = "sf6-daily-heartbeat";
export const HEARTBEAT_PERIOD_MINUTES = 60;
export const SYNC_COMMAND_NAME = "sync-now";

export const DEFAULT_ACTION_TITLE = "SF6 Stats — Sync Buckler Ranked Matches";
export const AUTH_EXPIRED_BADGE_TEXT = "AUTH";
export const AUTH_EXPIRED_BADGE_COLOR = "#d97706";
export const BADGE_TEXT_COLOR = "#ffffff";
export const AUTH_EXPIRED_ACTION_TITLE = "SF6 Stats — Buckler session expired (click to sign in)";

const STALE_LOCK_MS = 120_000;
const DEFAULT_AUTO_SYNC_INTERVAL_HOURS = 24;

export const DEFAULT_SETTINGS: ExtensionSettings = {
  cfnId: DEFAULT_CFN_ID,
  locale: DEFAULT_LOCALE,
  serverUrl: DEFAULT_SERVER_URL,
  maxPages: DEFAULT_MAX_PAGES,
  delayMs: DEFAULT_DELAY_MS,
  autoSyncEnabled: true,
  autoSyncIntervalHours: DEFAULT_AUTO_SYNC_INTERVAL_HOURS,
};

export const DEFAULT_AUTO_SYNC_STATE: AutoSyncState = {
  lastSuccessSyncAt: null,
  lastHeartbeatAt: null,
  authRequired: false,
  authRequiredAt: null,
  pendingAuthRetry: false,
  pendingDeliveryMode: null,
  pendingDeliveryRetry: false,
  pendingAuthTrigger: null,
};

interface StoredTokenBinding {
  origin: string;
  token: string;
}

function getServerOrigin(serverUrl: string): string | null {
  try {
    return new URL(normalizeServerUrl(serverUrl)).origin;
  } catch {
    return null;
  }
}

export const IDLE_PROGRESS: SyncProgressState = {
  state: "idle",
  startedAt: null,
  updatedAt: null,
  currentPage: 0,
  maxPages: DEFAULT_MAX_PAGES,
  collectedCount: 0,
  message: "Ready",
};

export interface WorkerControllerDeps {
  api: ChromeApi;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** Validates and merges partial user settings onto `base`. */
export function sanitizeSettings(
  raw: Partial<ExtensionSettings> | undefined,
  base: ExtensionSettings,
): ExtensionSettings {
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
    if (!isAllowedServerUrl(raw.serverUrl)) {
      throw new Error(
        "Ingest server URL must use https://... or local loopback http://127.0.0.1 / localhost",
      );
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

  if (raw?.autoSyncEnabled !== undefined) {
    next.autoSyncEnabled = Boolean(raw.autoSyncEnabled);
  }

  if (raw?.autoSyncIntervalHours !== undefined) {
    const parsed = Number(raw.autoSyncIntervalHours);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 168) {
      throw new Error("Auto-sync interval must be an integer between 1 and 168 hours");
    }
    next.autoSyncIntervalHours = parsed;
  }

  return next;
}

/** Pure predicate determining whether a scheduled heartbeat should trigger a sync now. */
export function shouldRunScheduledSync(
  nowMs: number,
  state: AutoSyncState,
  settings: ExtensionSettings,
): boolean {
  if (!settings.autoSyncEnabled || state.authRequired) {
    return false;
  }
  if (state.pendingDeliveryRetry) {
    return true;
  }
  if (state.lastSuccessSyncAt === null) {
    return true;
  }
  const intervalMs = settings.autoSyncIntervalHours * 3_600_000;
  return nowMs - state.lastSuccessSyncAt >= intervalMs;
}

/** Pure helper computing when the next scheduled auto-sync will actually run. */
export function computeNextScheduledSyncAt(
  nowMs: number,
  state: AutoSyncState,
  settings: ExtensionSettings,
  nextAlarmAt: number | null,
): number | null {
  if (!settings.autoSyncEnabled || state.authRequired) {
    return null;
  }
  const periodMs = HEARTBEAT_PERIOD_MINUTES * 60_000;
  if (state.pendingDeliveryRetry || state.lastSuccessSyncAt === null) {
    return nextAlarmAt !== null ? Math.max(nextAlarmAt, nowMs) : nowMs;
  }
  const dueAt = state.lastSuccessSyncAt + settings.autoSyncIntervalHours * 3_600_000;
  if (nextAlarmAt === null) {
    return Math.max(dueAt, nowMs);
  }
  const effectiveDueAt = Math.max(dueAt, nowMs);
  if (effectiveDueAt <= nextAlarmAt) {
    return nextAlarmAt;
  }
  const steps = Math.ceil((effectiveDueAt - nextAlarmAt) / periodMs);
  return nextAlarmAt + steps * periodMs;
}

/** Checks whether an external message sender origin is authorized to control sync. */
export function isAllowedExternalSender(
  sender: ChromeMessageSender,
  settings: ExtensionSettings,
): boolean {
  const rawOrigin = sender.origin ?? sender.url;
  if (!rawOrigin) {
    return false;
  }
  let senderOrigin: string;
  let senderHostname: string;
  let senderProtocol: string;
  try {
    const parsed = new URL(rawOrigin);
    senderOrigin = parsed.origin;
    senderHostname = parsed.hostname.toLowerCase();
    senderProtocol = parsed.protocol;
  } catch {
    return false;
  }

  if (
    senderProtocol === "http:" &&
    (senderHostname === "localhost" || senderHostname === "127.0.0.1")
  ) {
    return true;
  }

  try {
    const configuredOrigin = new URL(normalizeServerUrl(settings.serverUrl)).origin;
    if (senderOrigin === configuredOrigin) {
      return true;
    }
  } catch {
    // Ignore invalid serverUrl
  }

  return false;
}

function buildExternalStatus(status: ExtensionStatusSnapshot): ExternalStatusSnapshot {
  return {
    syncing: status.progress.state === "syncing",
    progress: status.progress,
    lastSync: status.lastSync
      ? {
          completedAt: status.lastSync.completedAt,
          ok: status.lastSync.ok,
          delivery: status.lastSync.delivery,
          collectedCount: status.lastSync.collectedCount,
          ...(status.lastSync.insertedCount !== undefined
            ? { insertedCount: status.lastSync.insertedCount }
            : {}),
          ...(status.lastSync.duplicateCount !== undefined
            ? { duplicateCount: status.lastSync.duplicateCount }
            : {}),
          ...(status.lastSync.totalMatches !== undefined
            ? { totalMatches: status.lastSync.totalMatches }
            : {}),
          ...(status.lastSync.error !== undefined ? { error: status.lastSync.error } : {}),
        }
      : null,
    authRequired: status.autoSync.authRequired,
    lastSuccessSyncAt: status.autoSync.lastSuccessSyncAt,
    serverOrigin: getServerOrigin(status.settings.serverUrl) ?? undefined,
  };
}

/** Creates the stateful MV3 service-worker controller with injectable Chrome/fetch/clock deps. */
export function createExtensionController(deps: WorkerControllerDeps) {
  const { api } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => Date.now());
  let activeSyncLock = false;

  async function loadSettingsAndToken(): Promise<{
    settings: ExtensionSettings;
    ingestToken: string;
  }> {
    const stored = await api.storage.local.get([SETTINGS_STORAGE_KEY, TOKEN_STORAGE_KEY]);
    const rawSettings = stored[SETTINGS_STORAGE_KEY] as Partial<ExtensionSettings> | undefined;
    let settings: ExtensionSettings;
    try {
      settings = sanitizeSettings(rawSettings, DEFAULT_SETTINGS);
    } catch {
      settings = { ...DEFAULT_SETTINGS };
    }

    const expectedOrigin = getServerOrigin(settings.serverUrl);
    const rawToken = stored[TOKEN_STORAGE_KEY] as StoredTokenBinding | string | null | undefined;
    let ingestToken = "";
    if (
      rawToken &&
      typeof rawToken === "object" &&
      typeof rawToken.origin === "string" &&
      typeof rawToken.token === "string" &&
      expectedOrigin !== null &&
      rawToken.origin === expectedOrigin
    ) {
      ingestToken = rawToken.token.trim();
    }

    return { settings, ingestToken };
  }

  async function loadSettings(): Promise<ExtensionSettings> {
    const { settings } = await loadSettingsAndToken();
    return settings;
  }

  async function loadProgress(): Promise<SyncProgressState> {
    const stored = await api.storage.session.get(PROGRESS_STORAGE_KEY);
    const raw = stored[PROGRESS_STORAGE_KEY] as SyncProgressState | undefined;
    if (!raw) {
      return { ...IDLE_PROGRESS };
    }
    if (
      raw.state === "syncing" &&
      raw.updatedAt !== null &&
      now() - raw.updatedAt > STALE_LOCK_MS
    ) {
      const reset: SyncProgressState = { ...IDLE_PROGRESS };
      await api.storage.session.set({ [PROGRESS_STORAGE_KEY]: reset });
      return reset;
    }
    return raw;
  }

  async function saveProgress(progress: SyncProgressState): Promise<void> {
    await api.storage.session.set({ [PROGRESS_STORAGE_KEY]: progress });
  }

  async function loadLastSync(): Promise<SyncSummaryRecord | null> {
    const stored = await api.storage.local.get(LAST_SYNC_STORAGE_KEY);
    return (stored[LAST_SYNC_STORAGE_KEY] as SyncSummaryRecord | undefined) ?? null;
  }

  async function loadAutoSyncState(): Promise<AutoSyncState> {
    const stored = await api.storage.local.get(AUTO_SYNC_STORAGE_KEY);
    const raw = stored[AUTO_SYNC_STORAGE_KEY] as Partial<AutoSyncState> | undefined;
    return {
      ...DEFAULT_AUTO_SYNC_STATE,
      ...(raw ?? {}),
    };
  }

  async function saveAutoSyncState(state: AutoSyncState): Promise<void> {
    await api.storage.local.set({ [AUTO_SYNC_STORAGE_KEY]: state });
  }

  async function findBucklerTab(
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

  async function ensureDailyHeartbeatAlarm(settingsOverride?: ExtensionSettings): Promise<void> {
    if (!api.alarms) {
      return;
    }
    const settings = settingsOverride ?? (await loadSettings());
    if (!settings.autoSyncEnabled) {
      await api.alarms.clear(DAILY_HEARTBEAT_ALARM);
      return;
    }
    const existing = await api.alarms.get(DAILY_HEARTBEAT_ALARM);
    if (!existing) {
      await api.alarms.create(DAILY_HEARTBEAT_ALARM, {
        periodInMinutes: HEARTBEAT_PERIOD_MINUTES,
      });
    }
  }

  async function buildStatusSnapshot(): Promise<ExtensionStatusSnapshot> {
    const { settings, ingestToken } = await loadSettingsAndToken();
    const [progress, lastSync, autoSync, alarm, tabResult, server] = await Promise.all([
      loadProgress(),
      loadLastSync(),
      loadAutoSyncState(),
      api.alarms ? api.alarms.get(DAILY_HEARTBEAT_ALARM) : Promise.resolve(undefined),
      findBucklerTab(settings),
      fetchIngestServerHealth(settings.serverUrl, fetchImpl),
    ]);

    const nextAlarmAt = alarm?.scheduledTime ?? null;
    const nextScheduledSyncAt = computeNextScheduledSyncAt(now(), autoSync, settings, nextAlarmAt);

    return {
      settings,
      hasIngestToken: ingestToken.length > 0,
      progress,
      lastSync,
      autoSync,
      nextAlarmAt,
      nextScheduledSyncAt,
      activeTab: tabResult.status,
      server,
    };
  }

  async function setBadge(
    text: string,
    color: string,
    title: string = DEFAULT_ACTION_TITLE,
  ): Promise<void> {
    await api.action.setBadgeBackgroundColor({ color });
    await api.action.setBadgeTextColor?.({ color: BADGE_TEXT_COLOR });
    await api.action.setBadgeText({ text });
    await api.action.setTitle?.({ title });
  }

  async function syncAuthBadgeState(autoStateOverride?: AutoSyncState): Promise<void> {
    const autoState = autoStateOverride ?? (await loadAutoSyncState());
    if (autoState.authRequired) {
      await setBadge(
        AUTH_EXPIRED_BADGE_TEXT,
        AUTH_EXPIRED_BADGE_COLOR,
        AUTH_EXPIRED_ACTION_TITLE,
      );
    }
  }

  async function downloadJsonInServiceWorker(filename: string, jsonText: string): Promise<void> {
    const dataUrl = `data:application/json;charset=utf-8,${encodeURIComponent(jsonText)}`;
    await api.downloads.download({
      url: dataUrl,
      filename,
      saveAs: false,
      conflictAction: "uniquify",
    });
  }

  async function runSync(
    deliveryMode: "auto" | "download",
    trigger: SyncTrigger = "popup",
    prefetchedConfig?: { settings: ExtensionSettings; ingestToken: string },
  ): Promise<BackgroundResponse> {
    if (activeSyncLock) {
      return {
        ok: false,
        error: "A Buckler sync is already in progress.",
        status: await buildStatusSnapshot(),
      };
    }

    const currentProgress = await loadProgress();
    if (currentProgress.state === "syncing") {
      return {
        ok: false,
        error: "A Buckler sync is already in progress.",
        status: await buildStatusSnapshot(),
      };
    }

    activeSyncLock = true;
    const { settings, ingestToken } = prefetchedConfig ?? (await loadSettingsAndToken());
    const startedAt = now();

    await saveProgress({
      state: "syncing",
      startedAt,
      updatedAt: startedAt,
      currentPage: 0,
      maxPages: settings.maxPages,
      collectedCount: 0,
      message: "Fetching Buckler battlelog...",
    });
    await setBadge("...", "#2563eb");

    let outcome: { ok: true } | { ok: false; error: string } = {
      ok: false,
      error: "Sync failed",
    };

    try {
      const { pageUrl, context } = await fetchBucklerBattlelogContext({
        cfnId: settings.cfnId,
        locale: settings.locale,
        fetchImpl,
      });

      const parsedUrl = parseBucklerProfileUrl(pageUrl);
      const activeLocale = parsedUrl?.locale ?? context.locale ?? settings.locale;

      const knownReplayIds =
        deliveryMode === "auto"
          ? await fetchKnownReplayIds(settings.serverUrl, DEFAULT_KNOWN_REPLAYS_LIMIT, {
              fetchImpl,
              ingestToken,
            })
          : new Set<string>();

      const initialPage1 =
        context.initialReplayList && context.initialReplayList.length > 0
          ? {
              matches: context.initialReplayList,
              totalPages: context.totalPages,
            }
          : null;

      const pagination = await paginateBucklerBattlelog({
        buildId: context.buildId,
        cfnId: settings.cfnId,
        locale: activeLocale,
        maxPages: settings.maxPages,
        baseDelayMs: Math.max(DEFAULT_DELAY_MS, settings.delayMs),
        jitterMs: DEFAULT_JITTER_MS,
        knownReplayIds,
        delayBeforeFirstFetch: true,
        initialPage1,
        sleep: deps.sleep,
        random: deps.random,
        fetchPage: (dataUrl) =>
          fetchBucklerJsonDirect(dataUrl, {
            label: "battlelog page",
            fetchImpl,
          }),
        onProgress: async (p) => {
          await saveProgress({
            state: "syncing",
            startedAt,
            updatedAt: now(),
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
        shouldDelay: true,
        baseDelayMs: Math.max(DEFAULT_DELAY_MS, settings.delayMs),
        jitterMs: DEFAULT_JITTER_MS,
        sleep: deps.sleep,
        random: deps.random,
        now: () => new Date(now()),
        fetchPlay: (dataUrl) =>
          fetchBucklerJsonDirect(dataUrl, {
            label: "play data",
            fetchImpl,
          }),
        onProgress: async (message) => {
          await saveProgress({
            state: "syncing",
            startedAt,
            updatedAt: now(),
            currentPage: pagination.pagesProcessed,
            maxPages: settings.maxPages,
            collectedCount: pagination.matches.length,
            message,
          });
        },
      });

      // If /play.json failed with BucklerAuthError, bubble it so auth expiry handling triggers.
      if (playResult.authError) {
        throw playResult.authError;
      }

      // Buckler session is confirmed valid; clear auth flags before attempting delivery.
      const preDeliveryAuto = await loadAutoSyncState();
      if (
        preDeliveryAuto.authRequired ||
        preDeliveryAuto.pendingAuthRetry ||
        preDeliveryAuto.pendingDeliveryMode !== null ||
        preDeliveryAuto.pendingAuthTrigger !== null
      ) {
        await saveAutoSyncState({
          ...preDeliveryAuto,
          authRequired: false,
          authRequiredAt: null,
          pendingAuthRetry: false,
          pendingDeliveryMode: null,
          pendingAuthTrigger: null,
        });
      }

      const batch = buildCaptureBatch({
        cfnId: settings.cfnId,
        locale: activeLocale,
        pagination,
        profileCurrentMr: playResult.favoriteMr ?? context.profileCurrentMr,
        playSnapshot: playResult.playSnapshot,
        now: new Date(now()),
      });

      const playSnapshotChars = playResult.playSnapshot?.characters.length ?? 0;

      if (!hasDeliverableCaptureData(batch)) {
        const completedAt = now();
        const summary: SyncSummaryRecord = {
          completedAt,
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
          trigger,
        };
        await api.storage.local.set({ [LAST_SYNC_STORAGE_KEY]: summary });

        const prevAuto = await loadAutoSyncState();
        await saveAutoSyncState({
          ...prevAuto,
          ...(deliveryMode === "auto"
            ? { lastSuccessSyncAt: startedAt, pendingDeliveryRetry: false }
            : {}),
          authRequired: false,
          authRequiredAt: null,
          pendingAuthRetry: false,
          pendingDeliveryMode: null,
          pendingAuthTrigger: null,
        });
        await setBadge("0", "#64748b");
        outcome = { ok: true };
      } else {
        const allowDownloadFallback =
          trigger !== "alarm" &&
          trigger !== "startup" &&
          isLoopbackServerUrl(settings.serverUrl);

        const delivery = await deliverCaptureBatch(batch, {
          mode: deliveryMode,
          serverUrl: settings.serverUrl,
          ingestToken,
          allowDownloadFallback,
          fetchImpl,
          now: new Date(now()),
          downloadBatch: async (filename, jsonText) => {
            await downloadJsonInServiceWorker(filename, jsonText);
          },
        });

        const snapshotsInserted = delivery.ingestResponse?.snapshotsInserted ?? 0;
        const snapshotsArchived = delivery.ingestResponse?.snapshotsArchived ?? 0;
        const tailSettledCount =
          delivery.ingestResponse?.tailSettlements?.filter((t) => t.status === "settled").length ??
          0;
        const completedAt = now();

        const summary: SyncSummaryRecord = {
          completedAt,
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
          snapshotsInserted,
          snapshotsArchived,
          tailSettledCount,
          filename: delivery.filename,
          calibration: batch.calibration,
          trigger,
          error: delivery.error,
        };

        await api.storage.local.set({ [LAST_SYNC_STORAGE_KEY]: summary });

        if (delivery.ok) {
          const prevAuto = await loadAutoSyncState();
          await saveAutoSyncState({
            ...prevAuto,
            ...(delivery.delivery === "server" ? { lastSuccessSyncAt: startedAt } : {}),
            authRequired: false,
            authRequiredAt: null,
            pendingAuthRetry: false,
            pendingDeliveryMode: null,
            pendingAuthTrigger: null,
            ...(deliveryMode === "auto" ? { pendingDeliveryRetry: false } : {}),
          });

          if (batch.matches.length > 0) {
            const countText = String(delivery.ingestResponse?.insertedCount ?? batch.matches.length);
            await setBadge(countText, "#16a34a");
          } else if (
            delivery.delivery === "download" ||
            snapshotsArchived > 0 ||
            snapshotsInserted > 0 ||
            tailSettledCount > 0
          ) {
            await setBadge("MR", "#16a34a");
          } else {
            await setBadge("0", "#64748b");
          }
          outcome = { ok: true };
        } else {
          if (deliveryMode === "auto") {
            const prevAuto = await loadAutoSyncState();
            await saveAutoSyncState({
              ...prevAuto,
              pendingDeliveryRetry: true,
            });
          }
          await setBadge("ERR", "#dc2626");
          outcome = { ok: false, error: delivery.error ?? "Delivery failed" };
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const authExpired = isBucklerAuthError(error);
      const completedAt = now();

      const failureSummary: SyncSummaryRecord = {
        completedAt,
        ok: false,
        delivery: "none",
        pagesFetched: 0,
        pagesProcessed: 0,
        collectedCount: 0,
        earlyExitHit: false,
        stopReason: "empty_page",
        trigger,
        authRequired: authExpired,
        error: message,
      };
      await api.storage.local.set({ [LAST_SYNC_STORAGE_KEY]: failureSummary });

      if (authExpired) {
        const prevAuto = await loadAutoSyncState();
        await saveAutoSyncState({
          ...prevAuto,
          authRequired: true,
          authRequiredAt: completedAt,
          pendingAuthRetry: true,
          pendingDeliveryMode: deliveryMode,
          pendingAuthTrigger: trigger,
        });
        await setBadge(
          AUTH_EXPIRED_BADGE_TEXT,
          AUTH_EXPIRED_BADGE_COLOR,
          AUTH_EXPIRED_ACTION_TITLE,
        );
      } else {
        await setBadge("ERR", "#dc2626");
      }

      outcome = { ok: false, error: message };
    } finally {
      activeSyncLock = false;
      await saveProgress({ ...IDLE_PROGRESS });
    }

    const status = await buildStatusSnapshot();
    if (outcome.ok) {
      return {
        ok: true,
        status,
      };
    }

    return {
      ok: false,
      error: outcome.error,
      status,
    };
  }

  async function handleHeartbeatCheck(
    trigger: "alarm" | "startup",
  ): Promise<{ ran: boolean; reason?: string; response?: BackgroundResponse }> {
    const { settings, ingestToken } = await loadSettingsAndToken();
    await ensureDailyHeartbeatAlarm(settings);

    const state = await loadAutoSyncState();
    const currentMs = now();
    await saveAutoSyncState({
      ...state,
      lastHeartbeatAt: currentMs,
    });

    if (!shouldRunScheduledSync(currentMs, state, settings)) {
      if (state.authRequired) {
        await syncAuthBadgeState(state);
      }
      return {
        ran: false,
        reason: state.authRequired
          ? "auth_required"
          : !settings.autoSyncEnabled
            ? "disabled"
            : "not_due",
      };
    }

    if (isRemoteHttpsServerUrl(settings.serverUrl) && ingestToken.length === 0) {
      return { ran: false, reason: "missing_ingest_token" };
    }

    const health = await fetchIngestServerHealth(settings.serverUrl, fetchImpl);
    if (!health.reachable) {
      return { ran: false, reason: "server_unreachable" };
    }

    const response = await runSync("auto", trigger, { settings, ingestToken });
    return { ran: true, response };
  }

  async function handleInternalMessage(message: unknown): Promise<BackgroundResponse> {
    const req = message as BackgroundRequest | undefined;
    if (!req || !req.type) {
      return { ok: false, error: "Unsupported request" };
    }

    if (req.type === "GET_STATUS") {
      return {
        ok: true,
        status: await buildStatusSnapshot(),
      };
    }

    if (req.type === "SAVE_SETTINGS") {
      const current = await loadSettings();
      const updated = sanitizeSettings(req.settings, current);
      const prevOrigin = getServerOrigin(current.serverUrl);
      const nextOrigin = getServerOrigin(updated.serverUrl);
      const updates: Record<string, unknown> = {
        [SETTINGS_STORAGE_KEY]: updated,
      };

      if (req.clearIngestToken) {
        updates[TOKEN_STORAGE_KEY] = null;
      } else if (typeof req.ingestToken === "string" && req.ingestToken.trim().length > 0) {
        updates[TOKEN_STORAGE_KEY] = nextOrigin
          ? ({ origin: nextOrigin, token: req.ingestToken.trim() } satisfies StoredTokenBinding)
          : null;
      } else if (prevOrigin !== nextOrigin) {
        // Never carry a previous Worker's Bearer token across origin changes.
        updates[TOKEN_STORAGE_KEY] = null;
      }

      await api.storage.local.set(updates);
      await ensureDailyHeartbeatAlarm(updated);
      return {
        ok: true,
        status: await buildStatusSnapshot(),
      };
    }

    if (req.type === "START_SYNC") {
      return runSync(req.deliveryMode ?? "auto", "popup");
    }

    if (req.type === "BUCKLER_SESSION_READY") {
      const autoState = await loadAutoSyncState();
      const progress = await loadProgress();
      if (autoState.pendingAuthRetry && progress.state === "idle" && !activeSyncLock) {
        const { settings, ingestToken } = await loadSettingsAndToken();
        const resumeTrigger = autoState.pendingAuthTrigger ?? "reauth";
        const resumeMode = autoState.pendingDeliveryMode ?? "auto";

        if (resumeTrigger === "alarm" || resumeTrigger === "startup") {
          if (!settings.autoSyncEnabled) {
            await saveAutoSyncState({
              ...autoState,
              pendingAuthRetry: false,
              pendingDeliveryMode: null,
              pendingAuthTrigger: null,
            });
            return {
              ok: true,
              status: await buildStatusSnapshot(),
            };
          }
          if (isRemoteHttpsServerUrl(settings.serverUrl) && ingestToken.length === 0) {
            return {
              ok: true,
              status: await buildStatusSnapshot(),
            };
          }
          const health = await fetchIngestServerHealth(settings.serverUrl, fetchImpl);
          if (!health.reachable) {
            return {
              ok: true,
              status: await buildStatusSnapshot(),
            };
          }
        }

        return runSync(resumeMode, resumeTrigger, { settings, ingestToken });
      }
      return {
        ok: true,
        status: await buildStatusSnapshot(),
      };
    }

    return { ok: false, error: "Unsupported request type" };
  }

  async function handleExternalMessage(
    message: unknown,
    sender: ChromeMessageSender,
  ): Promise<ExternalBackgroundResponse> {
    const { settings, ingestToken } = await loadSettingsAndToken();
    if (!isAllowedExternalSender(sender, settings)) {
      return { ok: false, error: "Unauthorized origin" };
    }

    const req = message as ExternalBackgroundRequest | undefined;
    if (!req || !req.type) {
      return { ok: false, error: "Unsupported external request" };
    }

    if (req.type === "PING") {
      const version = api.runtime.getManifest?.()?.version ?? "0.2.0";
      return { ok: true, version };
    }

    if (req.type === "GET_STATUS") {
      const status = await buildStatusSnapshot();
      return {
        ok: true,
        status: buildExternalStatus(status),
      };
    }

    if (req.type === "START_SYNC") {
      const result = await runSync("auto", "external", { settings, ingestToken });
      const externalStatus = result.status ? buildExternalStatus(result.status) : undefined;
      if (result.ok) {
        return {
          ok: true,
          ...(externalStatus ? { status: externalStatus } : {}),
        };
      }
      return {
        ok: false,
        error: result.error,
        authRequired: externalStatus?.authRequired ?? false,
        ...(externalStatus ? { status: externalStatus } : {}),
      };
    }

    return { ok: false, error: "Unsupported external request type" };
  }

  async function handleInstalled(details: { reason: string }): Promise<void> {
    if (details.reason === "install") {
      const existing = await api.storage.local.get(SETTINGS_STORAGE_KEY);
      if (!existing[SETTINGS_STORAGE_KEY]) {
        await api.storage.local.set({ [SETTINGS_STORAGE_KEY]: DEFAULT_SETTINGS });
      }
    }
    await saveProgress({ ...IDLE_PROGRESS });
    await ensureDailyHeartbeatAlarm();
    await syncAuthBadgeState();
  }

  async function handleStartup(): Promise<void> {
    await ensureDailyHeartbeatAlarm();
    await syncAuthBadgeState();
    await handleHeartbeatCheck("startup");
  }

  async function handleAlarm(alarm: { name: string }): Promise<void> {
    if (alarm.name === DAILY_HEARTBEAT_ALARM) {
      await handleHeartbeatCheck("alarm");
    }
  }

  async function handleCommand(command: string): Promise<void> {
    if (command === SYNC_COMMAND_NAME) {
      await runSync("auto", "command");
    }
  }

  function registerListeners(): void {
    api.runtime.onInstalled.addListener((details) => {
      void handleInstalled(details);
    });

    api.runtime.onStartup?.addListener(() => {
      void handleStartup();
    });

    api.alarms?.onAlarm.addListener((alarm) => {
      void handleAlarm(alarm);
    });

    api.commands?.onCommand.addListener((command) => {
      void handleCommand(command);
    });

    api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      const req = message as { type?: string } | undefined;
      if (!req || !req.type) {
        return;
      }
      void (async () => {
        try {
          const response = await handleInternalMessage(req);
          sendResponse(response);
        } catch (error) {
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          } satisfies BackgroundResponse);
        }
      })();
      return true;
    });

    api.runtime.onMessageExternal?.addListener((message, sender, sendResponse) => {
      const req = message as { type?: string } | undefined;
      if (!req || !req.type) {
        return;
      }
      void (async () => {
        try {
          const response = await handleExternalMessage(req, sender);
          sendResponse(response);
        } catch (error) {
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          } satisfies ExternalBackgroundResponse);
        }
      })();
      return true;
    });
  }

  return {
    ensureDailyHeartbeatAlarm,
    buildStatusSnapshot,
    handleHeartbeatCheck,
    runSync,
    handleInternalMessage,
    handleExternalMessage,
    handleInstalled,
    handleStartup,
    handleAlarm,
    handleCommand,
    registerListeners,
  };
}
