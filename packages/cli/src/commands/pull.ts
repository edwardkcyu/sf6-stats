import {
  ArchiveMatchSchema,
  RatingSnapshotSchema,
  type ArchiveMatch,
  type RatingSnapshot,
} from "@sf6-stats/shared";
import {
  DEFAULT_ARCHIVE_DIR,
  appendMatchesToArchive,
  appendRatingSnapshots,
  listArchiveFiles,
  readArchiveReplayIds,
  readRatingSnapshots,
  streamArchiveDirectory,
} from "../db";
import { rebuildDatabase, type RebuildResult } from "./rebuild";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const DEFAULT_TIMEOUT_MS = 30_000;

/** Injectable `fetch` implementation for `pullFromWorker`. */
export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** Options configuring `pullFromWorker`. */
export interface PullOptions {
  url: string;
  token: string;
  archiveDir?: string;
  dbPath?: string;
  includeSnapshots?: boolean;
  dryRun?: boolean;
  rebuild?: boolean;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

/** Summary returned by `pullFromWorker`. */
export interface PullResult {
  baseUrl: string;
  archiveDir: string;
  dryRun: boolean;
  matchesPulled: number;
  matchesAppended: number;
  matchesSkipped: number;
  filesWritten: string[];
  snapshotsPulled: number;
  snapshotsAppended: number;
  snapshotsSkipped: number;
  snapshotsFilePath: string | null;
  rebuildResult: RebuildResult | null;
}

/**
 * Validates a Worker base URL for `sf6 pull`:
 * - Requires `https:` for remote hosts (`http:` allowed only on loopback hosts).
 * - Rejects embedded credentials, query strings, and hash fragments.
 */
export function validatePullUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new Error("Worker URL must not be empty.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Worker URL: ${rawUrl}`);
  }

  if (parsed.username || parsed.password) {
    throw new Error("Worker URL must not contain embedded credentials.");
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new Error("Worker URL must not contain query parameters or hash fragments.");
  }

  const protocol = parsed.protocol.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");

  if (protocol === "https:") {
    return `${parsed.origin}${normalizedPath}`;
  }
  if (protocol === "http:" && LOOPBACK_HOSTS.has(hostname)) {
    return `${parsed.origin}${normalizedPath}`;
  }

  throw new Error(
    `Refusing to send ingest token over cleartext '${parsed.protocol}' to non-loopback host '${parsed.hostname}'. Use https://.`,
  );
}

async function fetchExportNdjson<T>(options: {
  url: string;
  token: string;
  type: "matches" | "snapshots";
  timeoutMs: number;
  fetchImpl: FetchLike;
  parseRecord: (parsedJson: unknown) => T;
}): Promise<T[]> {
  const endpoint = `${options.url}/api/export.jsonl?type=${options.type}`;
  const res = await options.fetchImpl(endpoint, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${options.token}`,
      Accept: "application/x-ndjson",
    },
    redirect: "manual",
    signal: AbortSignal.timeout(options.timeoutMs),
  });

  if (res.status >= 300 && res.status < 400) {
    throw new Error(
      `Refusing HTTP redirect (${res.status}) on credentialed pull request to ${endpoint}`,
    );
  }

  if (res.status === 401 || res.status === 403) {
    throw new Error(
      `Authentication failed (HTTP ${res.status}) on ${endpoint}: check SF6_INGEST_TOKEN`,
    );
  }

  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    const suffix = bodyText.trim().length > 0 ? `: ${bodyText.trim()}` : "";
    throw new Error(`HTTP ${res.status} fetching ${endpoint}${suffix}`);
  }

  const records: T[] = [];
  let lineNumber = 0;

  const consumeLine = (rawLine: string): void => {
    lineNumber += 1;
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Invalid JSON in ${options.type} export at line ${lineNumber}: ${message}`,
        { cause: error },
      );
    }

    try {
      records.push(options.parseRecord(parsedJson));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Invalid ${options.type} record at line ${lineNumber}: ${message}`,
        { cause: error },
      );
    }
  };

  if (res.body === null) {
    const text = await res.text();
    for (const line of text.split(/\r?\n/)) {
      consumeLine(line);
    }
    return records;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      let start = 0;
      let newlineIdx = buffer.indexOf("\n", start);
      while (newlineIdx !== -1) {
        consumeLine(buffer.slice(start, newlineIdx));
        start = newlineIdx + 1;
        newlineIdx = buffer.indexOf("\n", start);
      }
      if (start > 0) {
        buffer = buffer.slice(start);
      }
    }

    if (buffer.length > 0) {
      consumeLine(buffer);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  return records;
}

function formatSnapshotStreamKey(
  snapshot: Pick<RatingSnapshot, "my_cfn_id" | "phase_id" | "my_char_id">,
): string {
  return `${snapshot.my_cfn_id}:${snapshot.phase_id}:${snapshot.my_char_id}`;
}

function formatSnapshotExactKey(snapshot: RatingSnapshot): string {
  return [
    snapshot.captured_at,
    snapshot.phase_id,
    snapshot.my_cfn_id,
    snapshot.my_char_id,
    snapshot.master_rating,
    snapshot.league_point ?? "null",
    snapshot.league_rank,
  ].join("|");
}

function hasSameRatingValues(a: RatingSnapshot, b: RatingSnapshot): boolean {
  return (
    a.master_rating === b.master_rating &&
    a.league_point === b.league_point &&
    a.league_rank === b.league_rank
  );
}

async function computeLatestMatchAtByStream(
  archiveDir: string,
  pulledMatches: readonly ArchiveMatch[],
): Promise<Map<string, number>> {
  const latestByStream = new Map<string, number>();

  const recordMatch = (m: ArchiveMatch): void => {
    const key = `${m.my_cfn_id}:${m.phase_id}:${m.my_char_id}`;
    const prev = latestByStream.get(key);
    if (prev === undefined || m.played_at > prev) {
      latestByStream.set(key, m.played_at);
    }
  };

  for await (const existing of streamArchiveDirectory(archiveDir)) {
    recordMatch(existing);
  }
  for (const match of pulledMatches) {
    recordMatch(match);
  }

  return latestByStream;
}

async function simulateDryRunCounts(options: {
  archiveDir: string;
  matches: readonly ArchiveMatch[];
  snapshots: readonly RatingSnapshot[];
  latestMatchAtByStream: ReadonlyMap<string, number>;
}): Promise<{
  matchesAppended: number;
  matchesSkipped: number;
  snapshotsAppended: number;
  snapshotsSkipped: number;
}> {
  const knownReplayIds = new Set<string>();
  for (const filePath of await listArchiveFiles(options.archiveDir)) {
    const ids = await readArchiveReplayIds(filePath);
    for (const id of ids) {
      knownReplayIds.add(id);
    }
  }

  let matchesAppended = 0;
  let matchesSkipped = 0;
  for (const match of options.matches) {
    if (knownReplayIds.has(match.replay_id)) {
      matchesSkipped += 1;
      continue;
    }
    knownReplayIds.add(match.replay_id);
    matchesAppended += 1;
  }

  const existingSnapshots = await readRatingSnapshots(options.archiveDir);
  const exactKeys = new Set<string>();
  const latestByStream = new Map<string, RatingSnapshot>();

  for (const item of existingSnapshots) {
    exactKeys.add(formatSnapshotExactKey(item));
    const streamKey = formatSnapshotStreamKey(item);
    const prev = latestByStream.get(streamKey);
    if (prev === undefined || item.captured_at >= prev.captured_at) {
      latestByStream.set(streamKey, item);
    }
  }

  const sortedIncoming = [...options.snapshots].sort((a, b) => a.captured_at - b.captured_at);
  let snapshotsAppended = 0;
  let snapshotsSkipped = 0;

  for (const item of sortedIncoming) {
    const exactKey = formatSnapshotExactKey(item);
    if (exactKeys.has(exactKey)) {
      snapshotsSkipped += 1;
      continue;
    }

    const streamKey = formatSnapshotStreamKey(item);
    const prev = latestByStream.get(streamKey);
    const latestMatchAt = options.latestMatchAtByStream.get(streamKey);
    const hadNewMatchAfterPrev =
      prev !== undefined && latestMatchAt !== undefined && latestMatchAt > prev.captured_at;

    if (prev !== undefined && hasSameRatingValues(prev, item) && !hadNewMatchAfterPrev) {
      snapshotsSkipped += 1;
      continue;
    }

    exactKeys.add(exactKey);
    if (prev === undefined || item.captured_at >= prev.captured_at) {
      latestByStream.set(streamKey, item);
    }
    snapshotsAppended += 1;
  }

  return {
    matchesAppended,
    matchesSkipped,
    snapshotsAppended,
    snapshotsSkipped,
  };
}

/**
 * Streams `matches` and (optionally) `rating_snapshots` from a remote Cloudflare Worker
 * `/api/export.jsonl` endpoint and idempotently appends them into `data/archive/`.
 */
export async function pullFromWorker(options: PullOptions): Promise<PullResult> {
  const token = options.token.trim();
  if (token.length === 0) {
    throw new Error("SF6_INGEST_TOKEN must not be empty.");
  }

  const baseUrl = validatePullUrl(options.url);
  const archiveDir = options.archiveDir ?? DEFAULT_ARCHIVE_DIR;
  const includeSnapshots = options.includeSnapshots ?? true;
  const dryRun = options.dryRun ?? false;
  const rebuild = options.rebuild ?? false;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;

  const matches = await fetchExportNdjson<ArchiveMatch>({
    url: baseUrl,
    token,
    type: "matches",
    timeoutMs,
    fetchImpl,
    parseRecord: (raw) => ArchiveMatchSchema.parse(raw),
  });

  const snapshots = includeSnapshots
    ? await fetchExportNdjson<RatingSnapshot>({
        url: baseUrl,
        token,
        type: "snapshots",
        timeoutMs,
        fetchImpl,
        parseRecord: (raw) => RatingSnapshotSchema.parse(raw),
      })
    : [];

  const latestMatchAtByStream =
    snapshots.length > 0
      ? await computeLatestMatchAtByStream(archiveDir, matches)
      : new Map<string, number>();

  if (dryRun) {
    const counts = await simulateDryRunCounts({
      archiveDir,
      matches,
      snapshots,
      latestMatchAtByStream,
    });
    return {
      baseUrl,
      archiveDir,
      dryRun: true,
      matchesPulled: matches.length,
      matchesAppended: counts.matchesAppended,
      matchesSkipped: counts.matchesSkipped,
      filesWritten: [],
      snapshotsPulled: snapshots.length,
      snapshotsAppended: counts.snapshotsAppended,
      snapshotsSkipped: counts.snapshotsSkipped,
      snapshotsFilePath: null,
      rebuildResult: null,
    };
  }

  const matchWrite = await appendMatchesToArchive(matches, { archiveDir });
  const snapshotWrite = includeSnapshots
    ? await appendRatingSnapshots(snapshots, { archiveDir, latestMatchAtByStream })
    : { appendedCount: 0, skippedCount: 0, filePath: null, appendedSnapshots: [] };

  let rebuildResult: RebuildResult | null = null;
  if (rebuild) {
    rebuildResult = await rebuildDatabase({
      archiveDir,
      ...(options.dbPath ? { dbPath: options.dbPath } : {}),
    });
  }

  return {
    baseUrl,
    archiveDir,
    dryRun: false,
    matchesPulled: matches.length,
    matchesAppended: matchWrite.appendedCount,
    matchesSkipped: matchWrite.skippedCount,
    filesWritten: matchWrite.filesWritten,
    snapshotsPulled: snapshots.length,
    snapshotsAppended: snapshotWrite.appendedCount,
    snapshotsSkipped: snapshotWrite.skippedCount,
    snapshotsFilePath: snapshotWrite.filePath,
    rebuildResult,
  };
}

function formatPullHelp(): string {
  return [
    "Usage: bun run sf6 pull [options]",
    "",
    "Pulls portable JSONL backups from a deployed Cloudflare Worker (/api/export.jsonl)",
    "into phase-partitioned data/archive/ files.",
    "",
    "Environment:",
    "  SF6_INGEST_TOKEN    Required Bearer token matching the Worker INGEST_TOKEN secret",
    "  SF6_WORKER_URL      Default Worker base URL when --url is omitted",
    "",
    "Options:",
    "  --url <worker-url>  Worker origin/base URL (https://..., or http:// on loopback)",
    "  --archive <dir>     Target archive directory (default: data/archive)",
    "  --no-snapshots      Skip pulling rating_snapshots.jsonl",
    "  --dry-run           Preview counts without modifying archive files or SQLite DB",
    "  --rebuild           Rebuild local data/sf6_stats.db from archive after pulling",
    "  --db <path>         SQLite DB path when used with --rebuild",
    "  -h, --help          Show this help message",
  ].join("\n");
}

/** CLI handler for `bun run sf6 pull`. */
export async function runPullCommand(args: readonly string[]): Promise<number> {
  let workerUrl: string | undefined = process.env.SF6_WORKER_URL?.trim() || undefined;
  let archiveDir: string | undefined;
  let dbPath: string | undefined;
  let includeSnapshots = true;
  let dryRun = false;
  let rebuild = false;

  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const value = args[i + 1];
    switch (flag) {
      case "-h":
      case "--help":
        console.log(formatPullHelp());
        return 0;
      case "--url":
        if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
          console.error("Missing or invalid value for --url");
          return 1;
        }
        workerUrl = value.trim();
        i += 1;
        break;
      case "--archive":
        if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
          console.error("Missing or invalid value for --archive");
          return 1;
        }
        archiveDir = value;
        i += 1;
        break;
      case "--db":
        if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
          console.error("Missing or invalid value for --db");
          return 1;
        }
        dbPath = value;
        i += 1;
        break;
      case "--no-snapshots":
        includeSnapshots = false;
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "--rebuild":
        rebuild = true;
        break;
      default:
        console.error(`Unknown flag for pull: ${flag}`);
        return 1;
    }
  }

  if (!workerUrl) {
    console.error("Missing Worker URL: pass --url <worker-url> or set SF6_WORKER_URL.");
    return 1;
  }

  const token = process.env.SF6_INGEST_TOKEN?.trim();
  if (!token) {
    console.error("SF6_INGEST_TOKEN environment variable is required.");
    return 1;
  }

  try {
    const result = await pullFromWorker({
      url: workerUrl,
      token,
      ...(archiveDir !== undefined ? { archiveDir } : {}),
      ...(dbPath !== undefined ? { dbPath } : {}),
      includeSnapshots,
      dryRun,
      rebuild,
    });

    const prefix = result.dryRun ? "[dry-run] " : "";
    console.log(
      `${prefix}Pulled from ${result.baseUrl}: ${result.matchesPulled} match(es) (${result.matchesAppended} new, ${result.matchesSkipped} skipped), ${result.snapshotsPulled} snapshot(s) (${result.snapshotsAppended} new, ${result.snapshotsSkipped} skipped).`,
    );
    if (result.filesWritten.length > 0) {
      console.log(`Updated archive files: ${result.filesWritten.join(", ")}`);
    }
    if (result.snapshotsFilePath) {
      console.log(`Updated snapshots file: ${result.snapshotsFilePath}`);
    }
    if (result.rebuildResult) {
      console.log(
        `Rebuilt ${result.rebuildResult.dbPath} (${result.rebuildResult.matchesInserted} matches, ${result.rebuildResult.snapshotsInserted} snapshots).`,
      );
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
