import { DEFAULT_CFN_ID } from "@sf6-stats/shared/constants";
import {
  DEFAULT_DELAY_MS,
  DEFAULT_JITTER_MS,
  DEFAULT_KNOWN_REPLAYS_LIMIT,
  DEFAULT_LOCALE,
  DEFAULT_MAX_PAGES,
  buildBattlelogDataUrl,
  buildBattlelogPageUrl,
  buildPlayDataUrl,
  extractNextDataFromHtmlText,
  extractNextDataScriptText,
  formatBatchFilename,
  inspectMrCalibration,
  isBucklerDataUrl,
  isBucklerLoginRedirectUrl,
  isBucklerUrl,
  parseBattlelogPagePayload,
  parsePlayPagePayload,
  resolveIngestApiBaseUrl,
  type BucklerNextDataContext,
  type BucklerRawMatchLike,
  type MrCalibrationReport,
  type PlaySnapshotPayloadLike,
} from "./parser";

/** Canonical JSON batch posted to `POST /ingest` or saved to `data/inbox/buckler_batch_<ts>.json`. */
export interface BucklerCaptureBatch {
  source: "buckler-ext";
  capturedAt: string;
  cfnId: number;
  locale: string;
  pagesFetched: number;
  pagesProcessed: number;
  earlyExitHit: boolean;
  stopReason:
    "early_exit_known_replay" | "empty_page" | "total_pages_reached" | "max_pages_reached";
  calibration: MrCalibrationReport;
  playSnapshot?: PlaySnapshotPayloadLike;
  matches: BucklerRawMatchLike[];
}

export interface PaginateProgressUpdate {
  page: number;
  maxPages: number;
  pagesFetched: number;
  pagesProcessed: number;
  collectedCount: number;
}

export interface PaginateBucklerOptions {
  buildId: string;
  cfnId?: number;
  locale?: string;
  maxPages?: number;
  baseDelayMs?: number;
  jitterMs?: number;
  knownReplayIds?: ReadonlySet<string>;
  delayBeforeFirstFetch?: boolean;
  initialPage1?: {
    matches: BucklerRawMatchLike[];
    totalPages?: number | null;
  } | null;
  fetchPage: (dataUrl: string, page: number) => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onProgress?: (progress: PaginateProgressUpdate) => Promise<void> | void;
}

export interface PaginateBucklerResult {
  matches: BucklerRawMatchLike[];
  pagesFetched: number;
  pagesProcessed: number;
  earlyExitHit: boolean;
  stopReason: BucklerCaptureBatch["stopReason"];
}

export interface LocalServerHealth {
  reachable: boolean;
  knownMatchesCount?: number;
  cfnId?: number;
  mainChar?: string;
  lastSyncedAt?: number | null;
  service?: string;
  error?: string;
}

/** Raised when Buckler returns 401/403, a Capcom ID login redirect, or HTML/non-JSON without `#__NEXT_DATA__`. */
export class BucklerAuthError extends Error {
  readonly statusCode?: number;
  readonly redirectedUrl?: string;

  constructor(message: string, options?: { statusCode?: number; redirectedUrl?: string }) {
    super(message);
    this.name = "BucklerAuthError";
    this.statusCode = options?.statusCode;
    this.redirectedUrl = options?.redirectedUrl;
  }
}

/** Returns true when `error` represents an expired Buckler/Capcom ID session or WAF gate. */
export function isBucklerAuthError(error: unknown): error is BucklerAuthError {
  return error instanceof BucklerAuthError;
}

export interface TailSettlementSummary {
  replayId: string;
  phaseId: number;
  myCharId: string;
  snapshotMr: number;
  status: "settled" | "rejected";
  reason?: string;
  delta?: number;
}

export interface IngestServerSuccessPayload {
  status: "ok";
  receivedCount: number;
  normalizedCount: number;
  skippedNonRanked: number;
  skippedOtherPlayer: number;
  insertedCount: number;
  duplicateCount: number;
  archivedCount: number;
  totalMatches: number;
  sessionsCount: number;
  setsCount: number;
  snapshotsReceived?: number;
  snapshotsInserted?: number;
  snapshotsArchived?: number;
  tailSettlements?: TailSettlementSummary[];
}

export interface FetchPlaySnapshotOptions {
  buildId: string;
  cfnId?: number;
  locale?: string;
  shouldDelay?: boolean;
  baseDelayMs?: number;
  jitterMs?: number;
  fetchPlay: (dataUrl: string) => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => Date;
  onProgress?: (message: string) => Promise<void> | void;
}

export interface FetchPlaySnapshotResult {
  ok: boolean;
  playSnapshot: PlaySnapshotPayloadLike | null;
  favoriteMr: number | null;
  skippedUnranked: number;
  skippedSynthetic: number;
  error?: string;
  authError?: BucklerAuthError;
}

export interface DeliverBatchOptions {
  mode: "auto" | "download";
  serverUrl: string;
  ingestToken?: string;
  allowDownloadFallback?: boolean;
  fetchImpl?: typeof fetch;
  downloadBatch: (filename: string, jsonText: string) => Promise<void>;
  now?: Date;
  timeoutMs?: number;
}

export interface DeliverBatchResult {
  ok: boolean;
  delivery: "server" | "download" | "none";
  filename?: string;
  fallbackReason?: string;
  ingestResponse?: IngestServerSuccessPayload;
  error?: string;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Computes `baseDelayMs + floor(random * jitterMs)` clamped to non-negative integers. */
export function computePacedDelayMs(
  baseDelayMs: number = DEFAULT_DELAY_MS,
  jitterMs: number = DEFAULT_JITTER_MS,
  random: () => number = Math.random,
): number {
  const safeBase = Math.max(0, Math.round(baseDelayMs));
  const safeJitter = Math.max(0, Math.round(jitterMs));
  const r = Math.min(1, Math.max(0, random()));
  return safeBase + Math.floor(r * (safeJitter + 1));
}

/**
 * Paginates Buckler's ranked battlelog (pages 1..10) with polite 2.5s+ jittered pacing,
 * optional page-1 `__NEXT_DATA__` reuse, cross-page deduplication, and immediate early-exit
 * when any known `replay_id` is encountered.
 */
export async function paginateBucklerBattlelog(
  options: PaginateBucklerOptions,
): Promise<PaginateBucklerResult> {
  const cfnId = options.cfnId ?? DEFAULT_CFN_ID;
  const locale = options.locale ?? DEFAULT_LOCALE;
  const maxPages = Math.min(10, Math.max(1, Math.round(options.maxPages ?? DEFAULT_MAX_PAGES)));
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_DELAY_MS;
  const jitterMs = options.jitterMs ?? DEFAULT_JITTER_MS;
  const knownReplayIds = options.knownReplayIds ?? new Set<string>();
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;

  const collected: BucklerRawMatchLike[] = [];
  const seenReplayIds = new Set<string>();

  let pagesFetched = 0;
  let pagesProcessed = 0;
  let earlyExitHit = false;
  let stopReason: BucklerCaptureBatch["stopReason"] = "max_pages_reached";
  let knownTotalPages: number | null = options.initialPage1?.totalPages ?? null;

  for (let page = 1; page <= maxPages; page += 1) {
    let pageMatches: BucklerRawMatchLike[];

    if (page === 1 && options.initialPage1 && options.initialPage1.matches.length > 0) {
      pageMatches = options.initialPage1.matches;
    } else {
      if (pagesFetched > 0 || options.delayBeforeFirstFetch) {
        const delayMs = computePacedDelayMs(baseDelayMs, jitterMs, random);
        if (delayMs > 0) {
          await sleep(delayMs);
        }
      }

      const dataUrl = buildBattlelogDataUrl({
        buildId: options.buildId,
        locale,
        cfnId,
        page,
      });
      const payload = await options.fetchPage(dataUrl, page);
      pagesFetched += 1;

      const parsed = parseBattlelogPagePayload(payload);
      pageMatches = parsed.matches;
      if (parsed.totalPages !== null) {
        knownTotalPages = parsed.totalPages;
      }
    }

    pagesProcessed += 1;

    if (pageMatches.length === 0) {
      stopReason = "empty_page";
      await options.onProgress?.({
        page,
        maxPages,
        pagesFetched,
        pagesProcessed,
        collectedCount: collected.length,
      });
      break;
    }

    let hitKnownOnPage = false;
    for (const match of pageMatches) {
      if (knownReplayIds.has(match.replay_id)) {
        hitKnownOnPage = true;
        continue;
      }
      if (!seenReplayIds.has(match.replay_id)) {
        seenReplayIds.add(match.replay_id);
        collected.push(match);
      }
    }

    await options.onProgress?.({
      page,
      maxPages,
      pagesFetched,
      pagesProcessed,
      collectedCount: collected.length,
    });

    if (hitKnownOnPage) {
      earlyExitHit = true;
      stopReason = "early_exit_known_replay";
      break;
    }

    if (knownTotalPages !== null && page >= knownTotalPages) {
      stopReason = "total_pages_reached";
      break;
    }
  }

  return {
    matches: collected,
    pagesFetched,
    pagesProcessed,
    earlyExitHit,
    stopReason,
  };
}

/** Wraps paginated matches with capture metadata, optional `/play` snapshot, and MR calibration diagnostics. */
export function buildCaptureBatch(params: {
  cfnId: number;
  locale: string;
  pagination: PaginateBucklerResult;
  profileCurrentMr?: number | null;
  playSnapshot?: PlaySnapshotPayloadLike | null;
  now?: Date;
}): BucklerCaptureBatch {
  const now = params.now ?? new Date();
  const calibration = inspectMrCalibration(params.pagination.matches, {
    trackedCfnId: params.cfnId,
    profileCurrentMr: params.profileCurrentMr ?? null,
  });

  return {
    source: "buckler-ext",
    capturedAt: now.toISOString(),
    cfnId: params.cfnId,
    locale: params.locale,
    pagesFetched: params.pagination.pagesFetched,
    pagesProcessed: params.pagination.pagesProcessed,
    earlyExitHit: params.pagination.earlyExitHit,
    stopReason: params.pagination.stopReason,
    calibration,
    ...(params.playSnapshot ? { playSnapshot: params.playSnapshot } : {}),
    matches: params.pagination.matches,
  };
}

/** Returns true when a capture batch contains unseen matches, `/play` character ratings, or `battleStats`. */
export function hasDeliverableCaptureData(batch: BucklerCaptureBatch): boolean {
  return (
    batch.matches.length > 0 ||
    (batch.playSnapshot !== undefined &&
      (batch.playSnapshot.characters.length > 0 || batch.playSnapshot.battleStats !== undefined))
  );
}

/**
 * Fetches Buckler's per-character `/play.json` rating snapshot non-fatally after battlelog
 * pagination completes, applying `>= 2500ms` jittered pacing when prior page fetches occurred.
 */
export async function fetchBucklerPlaySnapshot(
  options: FetchPlaySnapshotOptions,
): Promise<FetchPlaySnapshotResult> {
  const cfnId = options.cfnId ?? DEFAULT_CFN_ID;
  const locale = options.locale ?? DEFAULT_LOCALE;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_DELAY_MS;
  const jitterMs = options.jitterMs ?? DEFAULT_JITTER_MS;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;

  try {
    if (options.shouldDelay !== false) {
      const delayMs = computePacedDelayMs(baseDelayMs, jitterMs, random);
      if (delayMs > 0) {
        await sleep(delayMs);
      }
    }

    await options.onProgress?.("Fetching per-character ratings (/play)...");
    const dataUrl = buildPlayDataUrl({
      buildId: options.buildId,
      locale,
      cfnId,
    });
    const payload = await options.fetchPlay(dataUrl);
    const parsed = parsePlayPagePayload(payload, {
      cfnId,
      now: options.now?.() ?? new Date(),
    });

    return {
      ok: true,
      playSnapshot: parsed.snapshot,
      favoriteMr: parsed.favoriteMr,
      skippedUnranked: parsed.skippedUnranked,
      skippedSynthetic: parsed.skippedSynthetic,
    };
  } catch (error) {
    return {
      ok: false,
      playSnapshot: null,
      favoriteMr: null,
      skippedUnranked: 0,
      skippedSynthetic: 0,
      error: error instanceof Error ? error.message : String(error),
      ...(isBucklerAuthError(error) ? { authError: error } : {}),
    };
  }
}

async function probeManualRedirectAsAuthError(
  url: string,
  acceptHeader: string,
  label: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<BucklerAuthError | null> {
  try {
    const probe = await fetchImpl(url, {
      method: "GET",
      credentials: "include",
      redirect: "manual",
      headers: {
        Accept: acceptHeader,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (probe.type === "opaqueredirect") {
      return new BucklerAuthError(
        `Buckler redirected while fetching ${label} (Capcom ID login session may have expired).`,
      );
    }

    if (probe.status >= 300 && probe.status < 400) {
      const location = probe.headers.get("location")?.trim() ?? "";
      if (!location) {
        return new BucklerAuthError(
          `Buckler returned redirect HTTP ${probe.status} without Location while fetching ${label}.`,
          { statusCode: probe.status },
        );
      }
      let resolvedUrl = location;
      try {
        resolvedUrl = new URL(location, url).toString();
      } catch {
        // Keep raw location for error reporting.
      }
      if (isBucklerLoginRedirectUrl(resolvedUrl) || !isBucklerUrl(resolvedUrl)) {
        return new BucklerAuthError(
          `Buckler redirected to login (${resolvedUrl}) while fetching ${label}.`,
          { statusCode: probe.status, redirectedUrl: resolvedUrl },
        );
      }
    }
  } catch {
    // Probe failed too — treat as genuine network failure, not auth expiry.
  }
  return null;
}

async function fetchBucklerWithRedirectCheck(
  url: string,
  acceptHeader: string,
  label: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "GET",
      credentials: "include",
      redirect: "follow",
      headers: {
        Accept: acceptHeader,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error instanceof TypeError) {
      const authErr = await probeManualRedirectAsAuthError(
        url,
        acceptHeader,
        label,
        fetchImpl,
        timeoutMs,
      );
      if (authErr) {
        throw authErr;
      }
    }
    throw error;
  }

  if (res.type === "opaqueredirect") {
    throw new BucklerAuthError(
      `Buckler redirected while fetching ${label} (Capcom ID login session may have expired).`,
    );
  }

  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("location")?.trim() ?? "";
    const resolvedUrl = location ? new URL(location, url).toString() : "";
    if (!resolvedUrl || isBucklerLoginRedirectUrl(resolvedUrl) || !isBucklerUrl(resolvedUrl)) {
      throw new BucklerAuthError(
        `Buckler redirected to login (${resolvedUrl || "unknown"}) while fetching ${label}.`,
        { statusCode: res.status, ...(resolvedUrl ? { redirectedUrl: resolvedUrl } : {}) },
      );
    }
  }

  if (res.status === 401 || res.status === 403) {
    throw new BucklerAuthError(
      `Buckler returned HTTP ${res.status} while fetching ${label} (Capcom ID login session may have expired).`,
      { statusCode: res.status },
    );
  }

  if (res.url && isBucklerLoginRedirectUrl(res.url)) {
    throw new BucklerAuthError(
      `Buckler redirected to login (${res.url}) while fetching ${label}.`,
      { redirectedUrl: res.url },
    );
  }

  if (!res.ok) {
    throw new Error(`Buckler returned HTTP ${res.status} while fetching ${label}`);
  }

  return res;
}

/**
 * Fetches Buckler's Ranked Battlelog HTML directly from the MV3 service worker using
 * Chrome's cookie jar (`credentials: "include"`) and extracts `#__NEXT_DATA__`.
 */
export async function fetchBucklerBattlelogContext(options: {
  cfnId?: number;
  locale?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{ pageUrl: string; context: BucklerNextDataContext }> {
  const targetUrl = buildBattlelogPageUrl(options.cfnId, options.locale);
  const res = await fetchBucklerWithRedirectCheck(
    targetUrl,
    "text/html,application/xhtml+xml",
    "battlelog page",
    options,
  );

  const html = await res.text();
  const scriptText = extractNextDataScriptText(html);
  if (scriptText === null) {
    throw new BucklerAuthError(
      "Buckler page is missing #__NEXT_DATA__ (Capcom ID session may have expired).",
    );
  }

  const context = extractNextDataFromHtmlText(scriptText);
  return {
    pageUrl: res.url || targetUrl,
    context,
  };
}

/**
 * Fetches a Buckler `_next/data/.../*.json` endpoint directly from the MV3 service worker
 * using Chrome's cookie jar (`credentials: "include"`), raising `BucklerAuthError` on session expiry.
 */
export async function fetchBucklerJsonDirect(
  dataUrl: string,
  options: { label?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<unknown> {
  if (!isBucklerDataUrl(dataUrl)) {
    throw new Error(`Refused non-Buckler _next/data URL: ${dataUrl}`);
  }

  const label = options.label ?? "data";
  const res = await fetchBucklerWithRedirectCheck(dataUrl, "application/json", label, options);

  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new BucklerAuthError(
      "Buckler returned non-JSON content (Capcom ID login session may have expired).",
    );
  }

  return res.json();
}

/** Queries `GET <apiBase>/health` on the local `sf6 listen` server or remote Cloudflare Worker. */
export async function fetchLocalServerHealth(
  serverUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = 2500,
): Promise<LocalServerHealth> {
  let apiBase: string;
  try {
    apiBase = resolveIngestApiBaseUrl(serverUrl);
  } catch (error) {
    return {
      reachable: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  try {
    const res = await fetchImpl(`${apiBase}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return {
        reachable: false,
        error: `HTTP ${res.status}`,
      };
    }
    const data = (await res.json()) as Partial<{
      knownMatchesCount: number;
      cfnId: number;
      mainChar: string;
      lastSyncedAt: number | null;
      service: string;
    }>;
    return {
      reachable: true,
      knownMatchesCount: data.knownMatchesCount,
      cfnId: data.cfnId,
      mainChar: data.mainChar,
      lastSyncedAt: data.lastSyncedAt,
      service: data.service,
    };
  } catch (error) {
    return {
      reachable: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Alias for `fetchLocalServerHealth` covering both local CLI and remote Worker `/api/health`. */
export const fetchIngestServerHealth = fetchLocalServerHealth;

/** Fetches recent known `replay_id`s from `GET <apiBase>/known-replays` for early-exit pagination. */
export async function fetchKnownReplayIds(
  serverUrl: string,
  limit: number = DEFAULT_KNOWN_REPLAYS_LIMIT,
  fetchImplOrOptions?:
    typeof fetch | { fetchImpl?: typeof fetch; timeoutMs?: number; ingestToken?: string },
  timeoutMsArg: number = 2500,
): Promise<Set<string>> {
  let apiBase: string;
  try {
    apiBase = resolveIngestApiBaseUrl(serverUrl);
  } catch {
    return new Set<string>();
  }

  const opts =
    typeof fetchImplOrOptions === "function"
      ? { fetchImpl: fetchImplOrOptions, timeoutMs: timeoutMsArg }
      : (fetchImplOrOptions ?? {});
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? timeoutMsArg;
  const token = opts.ingestToken?.trim();

  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  try {
    const res = await fetchImpl(`${apiBase}/known-replays?limit=${limit}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return new Set<string>();
    }
    const data = (await res.json()) as { replayIds?: unknown };
    if (!Array.isArray(data.replayIds)) {
      return new Set<string>();
    }
    return new Set(
      data.replayIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0),
    );
  } catch {
    return new Set<string>();
  }
}

/**
 * Delivers a captured Buckler batch either to `POST <apiBase>/ingest` (with optional Bearer token)
 * or via local `buckler_batch_<ts>.json` download (automatic fallback when enabled).
 */
export async function deliverCaptureBatch(
  batch: BucklerCaptureBatch,
  options: DeliverBatchOptions,
): Promise<DeliverBatchResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const filename = formatBatchFilename(options.now);
  const jsonText = JSON.stringify(batch, null, 2);
  const allowFallback = options.allowDownloadFallback !== false;

  if (options.mode === "download") {
    await options.downloadBatch(filename, jsonText);
    return {
      ok: true,
      delivery: "download",
      filename,
    };
  }

  let apiBase: string;
  try {
    apiBase = resolveIngestApiBaseUrl(options.serverUrl);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (!allowFallback) {
      return {
        ok: false,
        delivery: "none",
        error: reason,
      };
    }
    await options.downloadBatch(filename, jsonText);
    return {
      ok: true,
      delivery: "download",
      filename,
      fallbackReason: reason,
    };
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const token = options.ingestToken?.trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  try {
    const res = await fetchImpl(`${apiBase}/ingest`, {
      method: "POST",
      headers,
      body: jsonText,
      signal: AbortSignal.timeout(options.timeoutMs ?? 15000),
    });

    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const errBody = (await res.json()) as { error?: string };
        if (typeof errBody.error === "string" && errBody.error.length > 0) {
          detail = errBody.error;
        }
      } catch {
        // Ignore malformed error body and fall back to status code.
      }
      if (!allowFallback) {
        return {
          ok: false,
          delivery: "none",
          error: `Ingest server rejected batch (${detail})`,
        };
      }
      // Save a backup file so captured matches are never lost on server validation rejection.
      await options.downloadBatch(filename, jsonText);
      return {
        ok: false,
        delivery: "download",
        filename,
        error: `Ingest server rejected batch (${detail}); saved backup ${filename}`,
      };
    }

    const payload = (await res.json()) as IngestServerSuccessPayload;
    return {
      ok: true,
      delivery: "server",
      ingestResponse: payload,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (!allowFallback) {
      return {
        ok: false,
        delivery: "none",
        error: `Ingest server unreachable (${reason})`,
      };
    }
    await options.downloadBatch(filename, jsonText);
    return {
      ok: true,
      delivery: "download",
      filename,
      fallbackReason: `Local ingest server unreachable (${reason})`,
    };
  }
}
