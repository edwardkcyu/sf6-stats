import { DEFAULT_CFN_ID } from "@sf6-stats/shared/constants";
import {
  DEFAULT_DELAY_MS,
  DEFAULT_JITTER_MS,
  DEFAULT_KNOWN_REPLAYS_LIMIT,
  DEFAULT_LOCALE,
  DEFAULT_MAX_PAGES,
  buildBattlelogDataUrl,
  buildPlayDataUrl,
  formatBatchFilename,
  inspectMrCalibration,
  normalizeServerUrl,
  parseBattlelogPagePayload,
  parsePlayPagePayload,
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
    | "early_exit_known_replay"
    | "empty_page"
    | "total_pages_reached"
    | "max_pages_reached";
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
  error?: string;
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
}

export interface DeliverBatchOptions {
  mode: "auto" | "download";
  serverUrl: string;
  fetchImpl?: typeof fetch;
  downloadBatch: (filename: string, jsonText: string) => Promise<void>;
  now?: Date;
  timeoutMs?: number;
}

export interface DeliverBatchResult {
  ok: boolean;
  delivery: "server" | "download";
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
      if (pagesFetched > 0) {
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

/** Returns true when a capture batch contains unseen matches or non-empty `/play` character ratings. */
export function hasDeliverableCaptureData(batch: BucklerCaptureBatch): boolean {
  return (
    batch.matches.length > 0 ||
    (batch.playSnapshot !== undefined && batch.playSnapshot.characters.length > 0)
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
    };
  }
}

/** Queries `GET /health` on the local loopback `sf6 listen` server. */
export async function fetchLocalServerHealth(
  serverUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = 2500,
): Promise<LocalServerHealth> {
  let baseUrl: string;
  try {
    baseUrl = normalizeServerUrl(serverUrl);
  } catch (error) {
    return {
      reachable: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  try {
    const res = await fetchImpl(`${baseUrl}/health`, {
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
    }>;
    return {
      reachable: true,
      knownMatchesCount: data.knownMatchesCount,
      cfnId: data.cfnId,
      mainChar: data.mainChar,
    };
  } catch (error) {
    return {
      reachable: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Fetches recent known `replay_id`s from `GET /known-replays` for early-exit pagination. */
export async function fetchKnownReplayIds(
  serverUrl: string,
  limit: number = DEFAULT_KNOWN_REPLAYS_LIMIT,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = 2500,
): Promise<Set<string>> {
  let baseUrl: string;
  try {
    baseUrl = normalizeServerUrl(serverUrl);
  } catch {
    return new Set<string>();
  }

  try {
    const res = await fetchImpl(`${baseUrl}/known-replays?limit=${limit}`, {
      method: "GET",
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
 * Delivers a captured Buckler batch either to `POST <serverUrl>/ingest` or via local
 * `buckler_batch_<ts>.json` download (automatic fallback when the local server is offline).
 */
export async function deliverCaptureBatch(
  batch: BucklerCaptureBatch,
  options: DeliverBatchOptions,
): Promise<DeliverBatchResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const filename = formatBatchFilename(options.now);
  const jsonText = JSON.stringify(batch, null, 2);

  if (options.mode === "download") {
    await options.downloadBatch(filename, jsonText);
    return {
      ok: true,
      delivery: "download",
      filename,
    };
  }

  let baseUrl: string;
  try {
    baseUrl = normalizeServerUrl(options.serverUrl);
  } catch (error) {
    await options.downloadBatch(filename, jsonText);
    return {
      ok: true,
      delivery: "download",
      filename,
      fallbackReason: error instanceof Error ? error.message : String(error),
    };
  }

  try {
    const res = await fetchImpl(`${baseUrl}/ingest`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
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
    await options.downloadBatch(filename, jsonText);
    return {
      ok: true,
      delivery: "download",
      filename,
      fallbackReason: `Local ingest server unreachable (${reason})`,
    };
  }
}
