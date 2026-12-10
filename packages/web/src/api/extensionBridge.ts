export const EXTENSION_ID_STORAGE_KEY = "sf6_stats_extension_id";

const CHROME_EXTENSION_ID_RE = /^[a-p]{32}$/;

/** Live sync progress snapshot exposed by the MV3 extension over `externally_connectable`. */
export interface ExternalSyncProgress {
  state: "idle" | "syncing";
  startedAt: number | null;
  updatedAt: number | null;
  currentPage: number;
  maxPages: number;
  collectedCount: number;
  message: string;
}

/** Last completed sync summary exposed to the web dashboard. */
export interface ExternalLastSync {
  completedAt: number;
  ok: boolean;
  delivery?: "server" | "download" | "none";
  collectedCount: number;
  insertedCount?: number;
  duplicateCount?: number;
  totalMatches?: number;
  error?: string;
}

/** Sanitized status snapshot returned by the extension for `GET_STATUS` / `START_SYNC`. */
export interface ExternalStatusSnapshot {
  syncing: boolean;
  progress: ExternalSyncProgress;
  lastSync: ExternalLastSync | null;
  authRequired: boolean;
  lastSuccessSyncAt: number | null;
  serverOrigin?: string;
}

export type ExternalBackgroundRequest =
  | { type: "PING" }
  | { type: "GET_STATUS" }
  | { type: "START_SYNC" };

export interface ExternalBackgroundResponse {
  ok: boolean;
  version?: string;
  status?: ExternalStatusSnapshot;
  authRequired?: boolean;
  timedOut?: boolean;
  error?: string;
}

/** Minimal `chrome.runtime` interface needed for `externally_connectable` messaging. */
export interface ChromeRuntimeLike {
  lastError?: { message?: string };
  sendMessage?: (
    extensionId: string,
    message: ExternalBackgroundRequest,
    responseCallback: (response?: ExternalBackgroundResponse) => void,
  ) => void;
}

function getChromeRuntime(override?: ChromeRuntimeLike): ChromeRuntimeLike | null {
  if (override !== undefined) {
    return override;
  }
  const chromeObj = (globalThis as { chrome?: { runtime?: ChromeRuntimeLike } }).chrome;
  return chromeObj?.runtime ?? null;
}

function getLocalStorage(override?: Pick<Storage, "getItem" | "setItem" | "removeItem">) {
  if (override !== undefined) {
    return override;
  }
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Returns true when `raw` matches Chrome's 32-character lowercase `a-p` extension ID format. */
export function isValidExtensionId(raw: string): boolean {
  return CHROME_EXTENSION_ID_RE.test(raw.trim().toLowerCase());
}

/** Resolves the configured Extension ID (`localStorage` override first, then `VITE_EXTENSION_ID`). */
export function resolveExtensionId(options?: {
  storage?: Pick<Storage, "getItem">;
  envId?: string;
}): string | null {
  const storage = options?.storage ?? getLocalStorage();
  try {
    const stored = storage?.getItem(EXTENSION_ID_STORAGE_KEY);
    if (typeof stored === "string") {
      const normalized = stored.trim().toLowerCase();
      if (isValidExtensionId(normalized)) {
        return normalized;
      }
    }
  } catch {
    // Ignore storage access errors in restricted contexts
  }

  const envId =
    options?.envId ??
    (typeof import.meta !== "undefined" ? import.meta.env?.VITE_EXTENSION_ID : undefined);
  if (typeof envId === "string") {
    const normalized = envId.trim().toLowerCase();
    if (isValidExtensionId(normalized)) {
      return normalized;
    }
  }

  return null;
}

/** Validates and persists an Extension ID into `localStorage`, returning whether storage succeeded. */
export function saveExtensionId(
  rawId: string,
  storage?: Pick<Storage, "setItem">,
): { id: string; persisted: boolean } {
  const normalized = rawId.trim().toLowerCase();
  if (!isValidExtensionId(normalized)) {
    throw new Error("Extension ID must be 32 lowercase letters (a–p) from chrome://extensions.");
  }
  const targetStorage = storage ?? getLocalStorage();
  if (!targetStorage) {
    return { id: normalized, persisted: false };
  }
  try {
    targetStorage.setItem(EXTENSION_ID_STORAGE_KEY, normalized);
    return { id: normalized, persisted: true };
  } catch {
    return { id: normalized, persisted: false };
  }
}

/** Removes any saved Extension ID from `localStorage`. */
export function clearSavedExtensionId(storage?: Pick<Storage, "removeItem">): void {
  const targetStorage = storage ?? getLocalStorage();
  try {
    targetStorage?.removeItem(EXTENSION_ID_STORAGE_KEY);
  } catch {
    // Ignore storage access errors in restricted contexts
  }
}

/** Returns true when running in a Chromium browser with `chrome.runtime.sendMessage`. */
export function isChromeExtensionMessagingAvailable(runtime?: ChromeRuntimeLike): boolean {
  const resolved = getChromeRuntime(runtime);
  return typeof resolved?.sendMessage === "function";
}

/** Sends a single `externally_connectable` message to the Chrome extension with a timeout guard. */
export function sendExternalMessage(
  extensionId: string,
  message: ExternalBackgroundRequest,
  options: { timeoutMs?: number; runtime?: ChromeRuntimeLike } = {},
): Promise<ExternalBackgroundResponse> {
  const runtime = getChromeRuntime(options.runtime);
  if (!runtime || typeof runtime.sendMessage !== "function") {
    return Promise.resolve({
      ok: false,
      error: "Chrome extension messaging is unavailable in this browser.",
    });
  }

  const timeoutMs =
    options.timeoutMs ?? (message.type === "START_SYNC" ? 120_000 : 3_000);

  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({
        ok: false,
        timedOut: true,
        error: "Extension did not respond in time.",
      });
    }, timeoutMs);

    try {
      runtime.sendMessage!(extensionId, message, (response) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);

        const lastErrorMsg = runtime.lastError?.message;
        if (lastErrorMsg) {
          resolve({ ok: false, error: lastErrorMsg });
          return;
        }
        if (!response || typeof response.ok !== "boolean") {
          resolve({
            ok: false,
            error: "No response from the SF6 Stats Chrome extension.",
          });
          return;
        }
        resolve(response);
      });
    } catch (error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

/** Pings the Chrome extension to check connectivity and version. */
export async function pingExtension(
  extensionId: string,
  options: { timeoutMs?: number; runtime?: ChromeRuntimeLike } = {},
): Promise<{ connected: boolean; version?: string; error?: string }> {
  const res = await sendExternalMessage(extensionId, { type: "PING" }, options);
  if (res.ok) {
    return { connected: true, version: res.version };
  }
  return { connected: false, error: res.error };
}

/** Fetches the current sanitized sync status from the Chrome extension. */
export async function getExtensionStatus(
  extensionId: string,
  options: { timeoutMs?: number; runtime?: ChromeRuntimeLike } = {},
): Promise<ExternalStatusSnapshot | null> {
  const res = await sendExternalMessage(extensionId, { type: "GET_STATUS" }, options);
  return res.ok && res.status ? res.status : null;
}

/** Triggers `START_SYNC` on the Chrome extension. */
export function triggerExtensionSync(
  extensionId: string,
  options: { timeoutMs?: number; runtime?: ChromeRuntimeLike } = {},
): Promise<ExternalBackgroundResponse> {
  return sendExternalMessage(extensionId, { type: "START_SYNC" }, options);
}
