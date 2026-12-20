import { appendFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  ArchiveMatchSchema,
  RatingSnapshotSchema,
  type ArchiveMatch,
  type RatingSnapshot,
} from "@sf6-stats/shared";

/** Default directory storing git-tracked phase-partitioned `.jsonl` archives. */
export const DEFAULT_ARCHIVE_DIR = Bun.fileURLToPath(
  new URL("../../../../data/archive", import.meta.url),
);

/** Filename for the append-only per-character rating snapshots archive. */
export const RATING_SNAPSHOTS_FILENAME = "rating_snapshots.jsonl" as const;

const PHASE_ARCHIVE_PATTERN = /^phase_(\d+)\.jsonl$/;

/** Formats the canonical phase-partitioned filename (e.g., `phase_08.jsonl`, `phase_14.jsonl`). */
export function getPhaseArchiveFilename(phaseId: number): string {
  if (!Number.isInteger(phaseId) || phaseId < 0) {
    throw new RangeError(`phaseId must be a non-negative integer, received ${phaseId}`);
  }
  return `phase_${String(phaseId).padStart(2, "0")}.jsonl`;
}

/** Resolves the full file path for a phase's `.jsonl` archive file. */
export function getPhaseArchivePath(
  phaseId: number,
  archiveDir: string = DEFAULT_ARCHIVE_DIR,
): string {
  return join(archiveDir, getPhaseArchiveFilename(phaseId));
}

/** Lists all `phase_XX.jsonl` archive files sorted numerically by phase ID ascending. */
export async function listArchiveFiles(
  archiveDir: string = DEFAULT_ARCHIVE_DIR,
): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(archiveDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const matched: Array<{ phaseId: number; path: string }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const exec = PHASE_ARCHIVE_PATTERN.exec(entry.name);
    if (exec === null || exec[1] === undefined) {
      continue;
    }
    matched.push({
      phaseId: Number(exec[1]),
      path: join(archiveDir, entry.name),
    });
  }

  matched.sort((a, b) => a.phaseId - b.phaseId || a.path.localeCompare(b.path));
  return matched.map((item) => item.path);
}

/** Options controlling archive streaming and deduplication. */
export interface StreamArchiveOptions {
  knownReplayIds?: ReadonlySet<string>;
}

function parseArchiveLine(
  rawLine: string,
  filePath: string,
  lineNumber: number,
): ArchiveMatch | null {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0) {
    return null;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(trimmed);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON at ${filePath}:${lineNumber}: ${message}`, { cause: error });
  }

  try {
    return ArchiveMatchSchema.parse(parsedJson);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid archive record at ${filePath}:${lineNumber}: ${message}`, {
      cause: error,
    });
  }
}

async function* streamArchiveFileWithSeen(
  filePath: string,
  seen: Set<string>,
): AsyncGenerator<ArchiveMatch> {
  const file = Bun.file(filePath);
  if (!(await file.exists())) {
    return;
  }

  const reader = file.stream().getReader();
  const decoder = new TextDecoder("utf-8");

  let buffer = "";
  let lineNumber = 0;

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
        const rawLine = buffer.slice(start, newlineIdx);
        start = newlineIdx + 1;
        lineNumber += 1;

        const match = parseArchiveLine(rawLine, filePath, lineNumber);
        if (match !== null && !seen.has(match.replay_id)) {
          seen.add(match.replay_id);
          yield match;
        }

        newlineIdx = buffer.indexOf("\n", start);
      }
      if (start > 0) {
        buffer = buffer.slice(start);
      }
    }

    if (buffer.length > 0) {
      lineNumber += 1;
      const match = parseArchiveLine(buffer, filePath, lineNumber);
      if (match !== null && !seen.has(match.replay_id)) {
        seen.add(match.replay_id);
        yield match;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * Streams and validates canonical match records from a single `.jsonl` archive file,
 * skipping empty lines and any `replay_id` present in `knownReplayIds` or already seen.
 */
export async function* streamArchiveFile(
  filePath: string,
  options: StreamArchiveOptions = {},
): AsyncGenerator<ArchiveMatch> {
  const seen = new Set<string>(options.knownReplayIds);
  yield* streamArchiveFileWithSeen(filePath, seen);
}

/**
 * Streams all `phase_XX.jsonl` files in `archiveDir` in numeric phase order,
 * deduplicating across files and skipping any `replay_id` in `knownReplayIds`.
 */
export async function* streamArchiveDirectory(
  archiveDir: string = DEFAULT_ARCHIVE_DIR,
  options: StreamArchiveOptions = {},
): AsyncGenerator<ArchiveMatch> {
  const files = await listArchiveFiles(archiveDir);
  const seen = new Set<string>(options.knownReplayIds);

  for (const filePath of files) {
    yield* streamArchiveFileWithSeen(filePath, seen);
  }
}

/** Collects all validated archive records across `archiveDir` (skipping `knownReplayIds`). */
export async function readArchiveMatches(
  archiveDir: string = DEFAULT_ARCHIVE_DIR,
  options: StreamArchiveOptions = {},
): Promise<ArchiveMatch[]> {
  const matches: ArchiveMatch[] = [];
  for await (const match of streamArchiveDirectory(archiveDir, options)) {
    matches.push(match);
  }
  return matches;
}

/** Extracts the set of `replay_id`s currently persisted inside a `.jsonl` archive file. */
export async function readArchiveReplayIds(filePath: string): Promise<Set<string>> {
  const replayIds = new Set<string>();
  for await (const match of streamArchiveFile(filePath)) {
    replayIds.add(match.replay_id);
  }
  return replayIds;
}

/** Options for appending matches into phase-partitioned `.jsonl` archives. */
export interface AppendArchiveOptions {
  archiveDir?: string;
  knownReplayIds?: ReadonlySet<string>;
}

/** Summary of an append-only archive write batch. */
export interface AppendArchiveResult {
  appendedCount: number;
  skippedCount: number;
  filesWritten: string[];
  appendedReplayIds: string[];
}

/**
 * Validates and idempotently appends unseen matches into `data/archive/phase_XX.jsonl`.
 * Strictly rejects records with private `notes` or unknown keys before touching disk.
 */
export async function appendMatchesToArchive(
  matches: readonly ArchiveMatch[],
  options: AppendArchiveOptions = {},
): Promise<AppendArchiveResult> {
  const archiveDir = options.archiveDir ?? DEFAULT_ARCHIVE_DIR;
  const validatedMatches = matches.map((match) => ArchiveMatchSchema.parse(match));

  if (validatedMatches.length === 0) {
    return {
      appendedCount: 0,
      skippedCount: 0,
      filesWritten: [],
      appendedReplayIds: [],
    };
  }

  const knownIds = new Set<string>(options.knownReplayIds);
  for (const existingFile of await listArchiveFiles(archiveDir)) {
    const existingIds = await readArchiveReplayIds(existingFile);
    for (const id of existingIds) {
      knownIds.add(id);
    }
  }

  const grouped = new Map<number, ArchiveMatch[]>();
  const appendedReplayIds: string[] = [];
  let skippedCount = 0;

  for (const match of validatedMatches) {
    if (knownIds.has(match.replay_id)) {
      skippedCount += 1;
      continue;
    }
    knownIds.add(match.replay_id);
    appendedReplayIds.push(match.replay_id);

    const bucket = grouped.get(match.phase_id);
    if (bucket !== undefined) {
      bucket.push(match);
    } else {
      grouped.set(match.phase_id, [match]);
    }
  }

  if (grouped.size === 0) {
    return {
      appendedCount: 0,
      skippedCount,
      filesWritten: [],
      appendedReplayIds: [],
    };
  }

  await mkdir(archiveDir, { recursive: true });
  const filesWritten: string[] = [];
  const sortedPhases = Array.from(grouped.keys()).sort((a, b) => a - b);

  for (const phaseId of sortedPhases) {
    const batch = grouped.get(phaseId);
    if (batch === undefined || batch.length === 0) {
      continue;
    }
    const targetPath = getPhaseArchivePath(phaseId, archiveDir);
    let prefix = "";
    const existingFile = Bun.file(targetPath);
    if ((await existingFile.exists()) && existingFile.size > 0) {
      const lastByte = await existingFile.slice(existingFile.size - 1, existingFile.size).text();
      if (lastByte !== "\n") {
        prefix = "\n";
      }
    }
    const payload = `${prefix}${batch.map((match) => JSON.stringify(match)).join("\n")}\n`;
    await appendFile(targetPath, payload, "utf8");
    filesWritten.push(targetPath);
  }

  return {
    appendedCount: appendedReplayIds.length,
    skippedCount,
    filesWritten,
    appendedReplayIds,
  };
}

/** Resolves the full file path for `data/archive/rating_snapshots.jsonl`. */
export function getRatingSnapshotsPath(archiveDir: string = DEFAULT_ARCHIVE_DIR): string {
  return join(archiveDir, RATING_SNAPSHOTS_FILENAME);
}

/** Options for appending rating snapshots into `data/archive/rating_snapshots.jsonl`. */
export interface AppendRatingSnapshotsOptions {
  archiveDir?: string;
  latestMatchAtByStream?: ReadonlyMap<string, number>;
}

/** Summary of an append-only rating snapshot write batch. */
export interface AppendRatingSnapshotsResult {
  appendedCount: number;
  skippedCount: number;
  filePath: string | null;
  appendedSnapshots: RatingSnapshot[];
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

function parseRatingSnapshotLine(
  rawLine: string,
  filePath: string,
  lineNumber: number,
): RatingSnapshot | null {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0) {
    return null;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(trimmed);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON at ${filePath}:${lineNumber}: ${message}`, { cause: error });
  }

  try {
    return RatingSnapshotSchema.parse(parsedJson);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid rating snapshot at ${filePath}:${lineNumber}: ${message}`, {
      cause: error,
    });
  }
}

/** Reads and validates all persisted per-character rating snapshots from `rating_snapshots.jsonl`. */
export async function readRatingSnapshots(
  archiveDir: string = DEFAULT_ARCHIVE_DIR,
): Promise<RatingSnapshot[]> {
  const filePath = getRatingSnapshotsPath(archiveDir);
  const file = Bun.file(filePath);
  if (!(await file.exists())) {
    return [];
  }

  const text = await file.text();
  const lines = text.split(/\r?\n/);
  const snapshots: RatingSnapshot[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const parsed = parseRatingSnapshotLine(lines[i]!, filePath, i + 1);
    if (parsed !== null) {
      snapshots.push(parsed);
    }
  }

  return snapshots;
}

/**
 * Validates and idempotently appends changed per-character rating snapshots into
 * `data/archive/rating_snapshots.jsonl`. Skips duplicate observations unless ratings changed
 * or a newer match occurred after the stream's previous snapshot.
 */
export async function appendRatingSnapshots(
  snapshots: readonly RatingSnapshot[],
  options: AppendRatingSnapshotsOptions = {},
): Promise<AppendRatingSnapshotsResult> {
  const archiveDir = options.archiveDir ?? DEFAULT_ARCHIVE_DIR;
  const validated = snapshots.map((snapshot) => RatingSnapshotSchema.parse(snapshot));
  if (validated.length === 0) {
    return { appendedCount: 0, skippedCount: 0, filePath: null, appendedSnapshots: [] };
  }

  const existing = await readRatingSnapshots(archiveDir);
  const exactKeys = new Set<string>();
  const latestByStream = new Map<string, RatingSnapshot>();

  for (const item of existing) {
    exactKeys.add(formatSnapshotExactKey(item));
    const streamKey = formatSnapshotStreamKey(item);
    const prev = latestByStream.get(streamKey);
    if (prev === undefined || item.captured_at >= prev.captured_at) {
      latestByStream.set(streamKey, item);
    }
  }

  const sortedIncoming = [...validated].sort((a, b) => a.captured_at - b.captured_at);
  const toAppend: RatingSnapshot[] = [];
  let skippedCount = 0;

  for (const item of sortedIncoming) {
    const exactKey = formatSnapshotExactKey(item);
    if (exactKeys.has(exactKey)) {
      skippedCount += 1;
      continue;
    }

    const streamKey = formatSnapshotStreamKey(item);
    const prev = latestByStream.get(streamKey);
    const latestMatchAt = options.latestMatchAtByStream?.get(streamKey);
    const hadNewMatchAfterPrev =
      prev !== undefined && latestMatchAt !== undefined && latestMatchAt > prev.captured_at;

    if (prev !== undefined && hasSameRatingValues(prev, item) && !hadNewMatchAfterPrev) {
      skippedCount += 1;
      continue;
    }

    exactKeys.add(exactKey);
    if (prev === undefined || item.captured_at >= prev.captured_at) {
      latestByStream.set(streamKey, item);
    }
    toAppend.push(item);
  }

  if (toAppend.length === 0) {
    return { appendedCount: 0, skippedCount, filePath: null, appendedSnapshots: [] };
  }

  await mkdir(archiveDir, { recursive: true });
  const targetPath = getRatingSnapshotsPath(archiveDir);
  let prefix = "";
  const existingFile = Bun.file(targetPath);
  if ((await existingFile.exists()) && existingFile.size > 0) {
    const lastByte = await existingFile.slice(existingFile.size - 1, existingFile.size).text();
    if (lastByte !== "\n") {
      prefix = "\n";
    }
  }

  const payload = `${prefix}${toAppend.map((item) => JSON.stringify(item)).join("\n")}\n`;
  await appendFile(targetPath, payload, "utf8");

  return {
    appendedCount: toAppend.length,
    skippedCount,
    filePath: targetPath,
    appendedSnapshots: toAppend,
  };
}
