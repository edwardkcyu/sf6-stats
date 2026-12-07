import type { BucklerNextDataContext, MrCalibrationReport } from "./parser";

/** User-configurable extension settings persisted in `chrome.storage.local`. */
export interface ExtensionSettings {
  cfnId: number;
  locale: string;
  serverUrl: string;
  maxPages: number;
  delayMs: number;
}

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
  snapshotsArchived?: number;
  tailSettledCount?: number;
  filename?: string;
  calibration?: MrCalibrationReport;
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

/** Local `sf6 listen` server health snapshot returned to the popup. */
export interface LocalServerStatus {
  reachable: boolean;
  knownMatchesCount?: number;
  cfnId?: number;
  mainChar?: string;
  error?: string;
}

/** Full status payload returned by `GET_STATUS`. */
export interface ExtensionStatusSnapshot {
  settings: ExtensionSettings;
  progress: SyncProgressState;
  lastSync: SyncSummaryRecord | null;
  activeTab: ActiveTabStatus;
  server: LocalServerStatus;
}

/** Messages sent from the popup to the MV3 service worker. */
export type BackgroundRequest =
  | { type: "GET_STATUS" }
  | { type: "SAVE_SETTINGS"; settings: Partial<ExtensionSettings> }
  | { type: "START_SYNC"; deliveryMode?: "auto" | "download" };

/** Response returned by the MV3 service worker for popup requests. */
export type BackgroundResponse =
  | { ok: true; status: ExtensionStatusSnapshot }
  | { ok: false; error: string; status?: ExtensionStatusSnapshot };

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
    onInstalled: {
      addListener(callback: (details: { reason: string }) => void): void;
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
}

/** Returns the browser's `chrome` extension API object or throws if unavailable. */
export function getChromeApi(): ChromeApi {
  const api = (globalThis as { chrome?: ChromeApi }).chrome;
  if (!api) {
    throw new Error("Chrome extension API is not available in this context");
  }
  return api;
}
