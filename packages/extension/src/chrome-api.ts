import type { BucklerNextDataContext, MrCalibrationReport } from "./parser";

/** User-configurable extension settings persisted in `chrome.storage.local`. */
export interface ExtensionSettings {
  cfnId: number;
  locale: string;
  serverUrl: string;
  maxPages: number;
  delayMs: number;
  autoSyncEnabled: boolean;
  autoSyncIntervalHours: number;
}

/** Persistent daily heartbeat & auth-expiry state stored in `chrome.storage.local`. */
export interface AutoSyncState {
  lastSuccessSyncAt: number | null;
  lastHeartbeatAt: number | null;
  authRequired: boolean;
  authRequiredAt: number | null;
  pendingAuthRetry: boolean;
  pendingDeliveryMode?: "auto" | "download" | null;
  pendingDeliveryRetry?: boolean;
  pendingAuthTrigger?: SyncTrigger | null;
}

/** Origin of a sync invocation for diagnostics and fallback policy. */
export type SyncTrigger = "popup" | "alarm" | "startup" | "command" | "external" | "reauth";

/** Live sync lock and progress state persisted in `chrome.storage.session`. */
export interface SyncProgressState {
  state: "idle" | "syncing";
  startedAt: number | null;
  updatedAt: number | null;
  currentPage: number;
  maxPages: number;
  collectedCount: number;
  message: string;
}

/** Last completed sync summary persisted in `chrome.storage.local`. */
export interface SyncSummaryRecord {
  completedAt: number;
  ok: boolean;
  delivery: "server" | "download" | "none";
  pagesFetched: number;
  pagesProcessed: number;
  collectedCount: number;
  earlyExitHit: boolean;
  stopReason: string;
  insertedCount?: number;
  duplicateCount?: number;
  archivedCount?: number;
  totalMatches?: number;
  playSnapshotChars?: number;
  playSnapshotError?: string;
  snapshotsInserted?: number;
  snapshotsArchived?: number;
  tailSettledCount?: number;
  filename?: string;
  calibration?: MrCalibrationReport;
  trigger?: SyncTrigger;
  authRequired?: boolean;
  error?: string;
}

/** Active Buckler tab snapshot returned to the popup. */
export interface ActiveTabStatus {
  id: number | null;
  url: string | null;
  onBuckler: boolean;
  onTargetBattlelog: boolean;
  onTargetPlay?: boolean;
}

/** Local `sf6 listen` or remote Cloudflare Worker server health snapshot returned to the popup. */
export interface LocalServerStatus {
  reachable: boolean;
  knownMatchesCount?: number;
  cfnId?: number;
  mainChar?: string;
  lastSyncedAt?: number | null;
  service?: string;
  error?: string;
}

/** Full status payload returned by `GET_STATUS`. Never includes raw `ingestToken`. */
export interface ExtensionStatusSnapshot {
  settings: ExtensionSettings;
  hasIngestToken: boolean;
  progress: SyncProgressState;
  lastSync: SyncSummaryRecord | null;
  autoSync: AutoSyncState;
  nextAlarmAt: number | null;
  activeTab: ActiveTabStatus;
  server: LocalServerStatus;
}

/** Sanitized status subset exposed to `externally_connectable` web dashboard origins. */
export interface ExternalStatusSnapshot {
  syncing: boolean;
  progress: SyncProgressState;
  lastSync: {
    completedAt: number;
    ok: boolean;
    delivery?: "server" | "download" | "none";
    collectedCount: number;
    insertedCount?: number;
    duplicateCount?: number;
    totalMatches?: number;
    error?: string;
  } | null;
  authRequired: boolean;
  lastSuccessSyncAt: number | null;
  serverOrigin?: string;
}

/** Messages sent from the popup or content script to the MV3 service worker. */
export type BackgroundRequest =
  | { type: "GET_STATUS" }
  | {
      type: "SAVE_SETTINGS";
      settings: Partial<ExtensionSettings>;
      ingestToken?: string;
      clearIngestToken?: boolean;
    }
  | { type: "START_SYNC"; deliveryMode?: "auto" | "download" }
  | { type: "BUCKLER_SESSION_READY"; pageUrl?: string };

/** Response returned by the MV3 service worker for popup requests. */
export type BackgroundResponse =
  | { ok: true; status: ExtensionStatusSnapshot }
  | { ok: false; error: string; status?: ExtensionStatusSnapshot };

/** Messages accepted from `externally_connectable` dashboard origins. */
export type ExternalBackgroundRequest =
  | { type: "PING" }
  | { type: "GET_STATUS" }
  | { type: "START_SYNC" };

/** Response returned to `externally_connectable` dashboard origins. */
export type ExternalBackgroundResponse =
  | { ok: true; version?: string; status?: ExternalStatusSnapshot }
  | { ok: false; error: string; authRequired?: boolean; status?: ExternalStatusSnapshot };

/** Messages sent from the service worker to the Buckler content script. */
export type ContentRequest =
  | { type: "GET_NEXT_DATA" }
  | { type: "FETCH_BATTLELOG_PAGE"; url: string }
  | { type: "FETCH_PLAY_PAGE"; url: string };

/** Response returned by the Buckler content script. */
export type ContentResponse =
  | { ok: true; pageUrl: string; context: BucklerNextDataContext }
  | { ok: true; payload: unknown }
  | { ok: false; error: string };

export interface ChromeTabInfo {
  id?: number;
  url?: string;
  active?: boolean;
  windowId?: number;
}

export interface ChromeMessageSender {
  tab?: ChromeTabInfo;
  id?: string;
  url?: string;
  origin?: string;
}

export interface ChromeAlarmInfo {
  name: string;
  scheduledTime: number;
  periodInMinutes?: number;
}

export interface ChromeAlarmCreateInfo {
  delayInMinutes?: number;
  periodInMinutes?: number;
  when?: number;
}

export interface ChromeNotificationOptions {
  type: "basic" | "image" | "list" | "progress";
  iconUrl: string;
  title: string;
  message: string;
  buttons?: Array<{ title: string }>;
  requireInteraction?: boolean;
}

export interface ChromeStorageArea {
  get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

/**
 * Minimal Promise-based MV3 Chrome API surface used by `packages/extension`.
 * Keeps `@sf6-stats/extension` dependency-free without requiring `@types/chrome`.
 */
export interface ChromeApi {
  runtime: {
    lastError?: { message?: string };
    getManifest?: () => { version?: string };
    onInstalled: {
      addListener(callback: (details: { reason: string }) => void): void;
    };
    onStartup?: {
      addListener(callback: () => void): void;
    };
    onMessage: {
      addListener(
        callback: (
          message: unknown,
          sender: ChromeMessageSender,
          sendResponse: (response?: unknown) => void,
        ) => boolean | void,
      ): void;
    };
    onMessageExternal?: {
      addListener(
        callback: (
          message: unknown,
          sender: ChromeMessageSender,
          sendResponse: (response?: unknown) => void,
        ) => boolean | void,
      ): void;
    };
    sendMessage<TResponse = unknown>(message: unknown): Promise<TResponse>;
  };
  tabs: {
    query(queryInfo: {
      active?: boolean;
      currentWindow?: boolean;
      url?: string | string[];
    }): Promise<ChromeTabInfo[]>;
    sendMessage<TResponse = unknown>(tabId: number, message: unknown): Promise<TResponse>;
    create(createProperties: { url: string; active?: boolean }): Promise<ChromeTabInfo>;
  };
  storage: {
    local: ChromeStorageArea;
    session: ChromeStorageArea;
    onChanged: {
      addListener(
        callback: (
          changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
          areaName: string,
        ) => void,
      ): void;
    };
  };
  downloads: {
    download(options: {
      url: string;
      filename?: string;
      saveAs?: boolean;
      conflictAction?: "uniquify" | "overwrite" | "prompt";
    }): Promise<number>;
  };
  action: {
    setBadgeText(details: { text: string; tabId?: number }): Promise<void>;
    setBadgeBackgroundColor(details: { color: string; tabId?: number }): Promise<void>;
  };
  alarms?: {
    create(name: string, alarmInfo: ChromeAlarmCreateInfo): Promise<void> | void;
    get(name: string): Promise<ChromeAlarmInfo | undefined>;
    clear(name: string): Promise<boolean>;
    onAlarm: {
      addListener(callback: (alarm: ChromeAlarmInfo) => void): void;
    };
  };
  notifications?: {
    create(notificationId: string, options: ChromeNotificationOptions): Promise<string> | void;
    clear(notificationId: string): Promise<boolean>;
    onClicked: {
      addListener(callback: (notificationId: string) => void): void;
    };
    onButtonClicked?: {
      addListener(callback: (notificationId: string, buttonIndex: number) => void): void;
    };
  };
  commands?: {
    onCommand: {
      addListener(callback: (command: string, tab?: ChromeTabInfo) => void): void;
    };
  };
}

/** Returns the browser's `chrome` extension API object or throws if unavailable. */
export function getChromeApi(): ChromeApi {
  const api = (globalThis as { chrome?: ChromeApi }).chrome;
  if (!api) {
    throw new Error("Chrome extension API is not available in this context");
  }
  return api;
}
