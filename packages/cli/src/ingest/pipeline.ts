import type { Database } from "bun:sqlite";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readdir, rename, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  ArchiveMatchSchema,
  DEFAULT_CFN_ID,
  DEFAULT_MAIN_CHAR,
  RatingSnapshotSchema,
  type ArchiveMatch,
  type PhaseDefinition,
  type RatingSnapshot,
  type RawSource,
} from "@sf6-stats/shared";
import {
  DEFAULT_ARCHIVE_DIR,
  DEFAULT_DB_PATH,
  DEFAULT_PHASES_CONFIG_PATH,
  DEFAULT_PRIVATE_NOTES_PATH,
  appendMatchesToArchive,
  appendRatingSnapshots,
  applyPrivateNotesToDatabase,
  getKnownReplayIds,
  getRatingSnapshotsPath,
  listArchiveFiles,
  loadPhaseDefinitions,
  loadPrivateNotes,
  openDatabase,
  readArchiveMatches,
  readArchiveReplayIds,
  readRatingSnapshots,
  seedPhases,
} from "../db";
import {
  reconstructDatabase,
  type RatingSnapshotTiming,
  type TailSettlementDiagnostic,
} from "../engine";
import {
  extractPlaySnapshotFromPayload,
  normalizeBucklerPayload,
  normalizePlaySnapshot,
  type NormalizationItemError,
} from "./normalize";

/** Default local drop folder for Buckler JSON capture batches (git-ignored). */
export const DEFAULT_INBOX_DIR = Bun.fileURLToPath(
  new URL("../../../../data/inbox", import.meta.url),
);

/** Thrown when one or more items in a Buckler batch fail normalization atomically. */
export class IngestBatchError extends Error {
  readonly errors: readonly NormalizationItemError[];

  constructor(message: string, errors: readonly NormalizationItemError[]) {
    super(message);
    this.name = "IngestBatchError";
    this.errors = errors;
  }
}

/** Options controlling match ingestion into SQLite and `data/archive/phase_XX.jsonl`. */
export interface IngestOptions {
  db?: Database;
  dbPath?: string;
  archiveDir?: string;
  phasesConfigPath?: string;
  phases?: readonly PhaseDefinition[];
  notesPath?: string;
  trackedCfnId?: number;
  primaryCharId?: string;
  rawSource?: RawSource;
  snapshotTiming?: RatingSnapshotTiming;
  allowDropUnmatchedSessionNotes?: boolean;
  ingestedAt?: number;
  knownArchiveIds?: Set<string>;
  additionalSnapshots?: readonly RatingSnapshot[];
}

/** Summary returned after ingesting a batch of matches or Buckler payload. */
export interface IngestResult {
  receivedCount: number;
  normalizedCount: number;
  skippedNonRanked: number;
  skippedOtherPlayer: number;
  insertedCount: number;
  duplicateCount: number;
  archivedCount: number;
  archiveFilesWritten: string[];
  totalMatches: number;
  sessionsCount: number;
  setsCount: number;
  snapshotsReceived: number;
  snapshotsArchived: number;
  tailSettlements: TailSettlementDiagnostic[];
}

function getDatabaseCounts(db: Database): {
  totalMatches: number;
  sessionsCount: number;
  setsCount: number;
} {
  const totalMatches =
    db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM matches").get()?.c ?? 0;
  const sessionsCount =
    db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM sessions").get()?.c ?? 0;
  const setsCount = db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM sets").get()?.c ?? 0;
  return { totalMatches, sessionsCount, setsCount };
}

function getLatestMatchAtByStream(
  db: Database,
  pendingMatches: readonly ArchiveMatch[] = [],
): Map<string, number> {
  const rows = db
    .query<{ my_cfn_id: number; phase_id: number; my_char_id: string; max_played_at: number }, []>(
      `SELECT my_cfn_id, phase_id, my_char_id, MAX(played_at) AS max_played_at
       FROM matches
       GROUP BY my_cfn_id, phase_id, my_char_id`,
    )
    .all();

  const map = new Map<string, number>();
  for (const row of rows) {
    map.set(`${row.my_cfn_id}:${row.phase_id}:${row.my_char_id}`, row.max_played_at);
  }
  for (const m of pendingMatches) {
    const key = `${m.my_cfn_id}:${m.phase_id}:${m.my_char_id}`;
    const prev = map.get(key);
    if (prev === undefined || m.played_at > prev) {
      map.set(key, m.played_at);
    }
  }
  return map;
}

function formatSnapshotKey(snapshot: {
  captured_at: number;
  phase_id: number;
  my_cfn_id: number;
  my_char_id: string;
  master_rating: number;
  league_point: number | null;
  league_rank: number;
}): string {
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

function getKnownSnapshotKeysFromDb(db: Database): Set<string> {
  const hasTable =
    db
      .query<{ found: number }, []>(
        "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'rating_snapshots' LIMIT 1",
      )
      .get() !== null;
  if (!hasTable) {
    return new Set<string>();
  }
  const rows = db
    .query<
      {
        captured_at: number;
        phase_id: number;
        my_cfn_id: number;
        my_char_id: string;
        master_rating: number;
        league_point: number | null;
        league_rank: number;
      },
      []
    >(
      "SELECT captured_at, phase_id, my_cfn_id, my_char_id, master_rating, league_point, league_rank FROM rating_snapshots",
    )
    .all();
  return new Set(rows.map(formatSnapshotKey));
}

/**
 * Idempotently ingests validated `ArchiveMatch[]` records into SQLite (updating sessions,
 * FT2 sets, and intra-phase MR/LP deltas) and appends unseen matches to `phase_XX.jsonl`.
 */
export async function ingestArchiveMatches(
  matches: readonly ArchiveMatch[],
  options: IngestOptions = {},
): Promise<IngestResult> {
  const validated = matches.map((match) => ArchiveMatchSchema.parse(match));
  const incomingSnapshots = (options.additionalSnapshots ?? []).map((snapshot) =>
    RatingSnapshotSchema.parse(snapshot),
  );

  // Deduplicate within the incoming batch (first occurrence wins).
  const batchSeen = new Set<string>();
  const uniqueBatch: ArchiveMatch[] = [];
  let intraBatchDuplicates = 0;

  for (const match of validated) {
    if (batchSeen.has(match.replay_id)) {
      intraBatchDuplicates += 1;
      continue;
    }
    batchSeen.add(match.replay_id);
    uniqueBatch.push(match);
  }

  const archiveDir = options.archiveDir ?? DEFAULT_ARCHIVE_DIR;
  const notesPath = options.notesPath ?? DEFAULT_PRIVATE_NOTES_PATH;
  const phasesConfigPath = options.phasesConfigPath ?? DEFAULT_PHASES_CONFIG_PATH;
  const trackedCfnId = options.trackedCfnId ?? DEFAULT_CFN_ID;
  const primaryCharId = options.primaryCharId ?? DEFAULT_MAIN_CHAR;

  const phases = options.phases ?? (await loadPhaseDefinitions(phasesConfigPath));
  const phaseIdSet = new Set(phases.map((phase) => phase.phaseId));

  for (const match of uniqueBatch) {
    if (!phaseIdSet.has(match.phase_id)) {
      throw new Error(
        `Match ${match.replay_id} references unknown phase_id=${match.phase_id} not present in phases config`,
      );
    }
  }

  const ownsDb = options.db === undefined;
  const db = options.db ?? openDatabase({ path: options.dbPath ?? DEFAULT_DB_PATH });

  try {
    seedPhases(db, phases);

    let existingDbIds = getKnownReplayIds(db);

    let existingArchiveIds = options.knownArchiveIds;
    const archiveFiles =
      existingArchiveIds === undefined ? await listArchiveFiles(archiveDir) : null;
    if (existingArchiveIds === undefined) {
      existingArchiveIds = new Set<string>();
      for (const filePath of archiveFiles!) {
        const ids = await readArchiveReplayIds(filePath);
        for (const id of ids) {
          existingArchiveIds.add(id);
        }
      }
    }

    // Cold-DB hydration: if SQLite is empty but archive/*.jsonl or rating_snapshots.jsonl exists,
    // hydrate first so session clustering, FT2 sets, MR deltas, and private notes stay consistent.
    const hasSnapshotArchive = await Bun.file(getRatingSnapshotsPath(archiveDir)).exists();
    if (
      existingDbIds.size === 0 &&
      ((archiveFiles ?? (await listArchiveFiles(archiveDir))).length > 0 || hasSnapshotArchive)
    ) {
      const [archiveMatches, archiveSnapshots] = await Promise.all([
        readArchiveMatches(archiveDir),
        readRatingSnapshots(archiveDir),
      ]);
      if (archiveMatches.length > 0 || archiveSnapshots.length > 0) {
        const privateNotes = await loadPrivateNotes(notesPath);
        reconstructDatabase(db, {
          additionalMatches: archiveMatches,
          additionalSnapshots: archiveSnapshots,
          trackedCfnId,
          primaryCharId,
          snapshotTiming: options.snapshotTiming,
          allowDropUnmatchedSessionNotes: options.allowDropUnmatchedSessionNotes,
        });
        applyPrivateNotesToDatabase(db, privateNotes);
        existingDbIds = getKnownReplayIds(db);
      }
    }

    const unseenDbMatches: ArchiveMatch[] = [];
    const unseenArchiveMatches: ArchiveMatch[] = [];
    let dbDuplicates = 0;

    for (const match of uniqueBatch) {
      const inDb = existingDbIds.has(match.replay_id);
      const inArchive = existingArchiveIds.has(match.replay_id);
      if (inDb) {
        dbDuplicates += 1;
      } else {
        unseenDbMatches.push(match);
      }
      if (!inArchive) {
        unseenArchiveMatches.push(match);
      }
    }

    const duplicateCount = intraBatchDuplicates + dbDuplicates;

    if (
      unseenDbMatches.length === 0 &&
      unseenArchiveMatches.length === 0 &&
      incomingSnapshots.length === 0
    ) {
      const counts = getDatabaseCounts(db);
      return {
        receivedCount: matches.length,
        normalizedCount: matches.length,
        skippedNonRanked: 0,
        skippedOtherPlayer: 0,
        insertedCount: 0,
        duplicateCount,
        archivedCount: 0,
        archiveFilesWritten: [],
        totalMatches: counts.totalMatches,
        sessionsCount: counts.sessionsCount,
        setsCount: counts.setsCount,
        snapshotsReceived: 0,
        snapshotsArchived: 0,
        tailSettlements: [],
      };
    }

    const snapshotArchiveResult =
      incomingSnapshots.length > 0
        ? await appendRatingSnapshots(incomingSnapshots, {
            archiveDir,
            latestMatchAtByStream: getLatestMatchAtByStream(db, unseenDbMatches),
          })
        : {
            appendedCount: 0,
            skippedCount: 0,
            filePath: null,
            appendedSnapshots: [] as RatingSnapshot[],
          };

    // Recover any archived snapshots missing from SQLite (e.g. if a previous run failed after archive append).
    const knownDbSnapshotKeys = getKnownSnapshotKeysFromDb(db);
    const archivedSnapshots = await readRatingSnapshots(archiveDir);
    const unappliedArchivedSnapshots = archivedSnapshots.filter(
      (s) => !knownDbSnapshotKeys.has(formatSnapshotKey(s)),
    );
    const snapshotsToApplyMap = new Map<string, RatingSnapshot>();
    for (const s of [...unappliedArchivedSnapshots, ...snapshotArchiveResult.appendedSnapshots]) {
      snapshotsToApplyMap.set(formatSnapshotKey(s), s);
    }
    const snapshotsToApply = Array.from(snapshotsToApplyMap.values());

    let tailSettlements: TailSettlementDiagnostic[] = [];
    const counts =
      unseenDbMatches.length > 0 || snapshotsToApply.length > 0
        ? (() => {
            const reconstructed = reconstructDatabase(db, {
              additionalMatches: unseenDbMatches,
              additionalSnapshots: snapshotsToApply,
              trackedCfnId,
              primaryCharId,
              snapshotTiming: options.snapshotTiming,
              allowDropUnmatchedSessionNotes: options.allowDropUnmatchedSessionNotes,
            });
            tailSettlements = reconstructed.tailSettlements;
            return {
              totalMatches: reconstructed.matchesCount,
              sessionsCount: reconstructed.sessionsCount,
              setsCount: reconstructed.setsCount,
            };
          })()
        : getDatabaseCounts(db);

    const archiveResult =
      unseenArchiveMatches.length > 0
        ? await appendMatchesToArchive(unseenArchiveMatches, {
            archiveDir,
            knownReplayIds: existingArchiveIds,
          })
        : { appendedCount: 0, filesWritten: [] as string[], appendedReplayIds: [] as string[] };

    if (options.knownArchiveIds !== undefined) {
      for (const id of archiveResult.appendedReplayIds) {
        options.knownArchiveIds.add(id);
      }
    }

    const archiveFilesWritten = [...archiveResult.filesWritten];
    if (snapshotArchiveResult.filePath !== null) {
      archiveFilesWritten.push(snapshotArchiveResult.filePath);
    }

    return {
      receivedCount: matches.length,
      normalizedCount: matches.length,
      skippedNonRanked: 0,
      skippedOtherPlayer: 0,
      insertedCount: unseenDbMatches.length,
      duplicateCount,
      archivedCount: archiveResult.appendedCount,
      archiveFilesWritten,
      totalMatches: counts.totalMatches,
      sessionsCount: counts.sessionsCount,
      setsCount: counts.setsCount,
      snapshotsReceived: incomingSnapshots.length,
      snapshotsArchived: snapshotArchiveResult.appendedCount,
      tailSettlements,
    };
  } finally {
    if (ownsDb) {
      db.close();
    }
  }
}

function hasMatchListInPayload(payload: unknown): boolean {
  if (Array.isArray(payload)) {
    return true;
  }
  if (typeof payload !== "object" || payload === null) {
    return false;
  }
  const record = payload as Record<string, unknown>;
  if (Array.isArray(record.matches)) {
    return true;
  }
  const pageProps = record.pageProps;
  if (
    typeof pageProps === "object" &&
    pageProps !== null &&
    Array.isArray((pageProps as Record<string, unknown>).replay_list)
  ) {
    return true;
  }
  const props = record.props;
  if (typeof props === "object" && props !== null) {
    const nestedPageProps = (props as Record<string, unknown>).pageProps;
    if (
      typeof nestedPageProps === "object" &&
      nestedPageProps !== null &&
      Array.isArray((nestedPageProps as Record<string, unknown>).replay_list)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Normalizes a raw Buckler payload (array, `{ matches }`, Next.js `replay_list`, and/or
 * `/play` `playSnapshot`) and ingests all valid ranked matches and rating snapshots atomically.
 */
export async function ingestBucklerPayload(
  payload: unknown,
  options: IngestOptions = {},
): Promise<IngestResult> {
  const phasesConfigPath = options.phasesConfigPath ?? DEFAULT_PHASES_CONFIG_PATH;
  const phases = options.phases ?? (await loadPhaseDefinitions(phasesConfigPath));
  const trackedCfnId = options.trackedCfnId ?? DEFAULT_CFN_ID;

  const rawPlaySnapshot = extractPlaySnapshotFromPayload(payload);
  const normalizedPlay =
    rawPlaySnapshot !== null
      ? normalizePlaySnapshot(rawPlaySnapshot, {
          phases,
          trackedCfnId,
          defaultCapturedAt: options.ingestedAt,
        })
      : null;

  const hasMatches = hasMatchListInPayload(payload);
  const normalized =
    hasMatches || normalizedPlay === null
      ? normalizeBucklerPayload(payload, {
          phases,
          trackedCfnId,
          rawSource: options.rawSource ?? "buckler-ext",
          ingestedAt: options.ingestedAt,
        })
      : {
          receivedCount: 0,
          matches: [] as ArchiveMatch[],
          skippedNonRanked: 0,
          skippedOtherPlayer: 0,
          errors: [] as NormalizationItemError[],
        };

  if (normalized.errors.length > 0) {
    const first = normalized.errors[0];
    throw new IngestBatchError(
      `Buckler batch normalization failed with ${normalized.errors.length} error(s): ${first?.message ?? "unknown error"}`,
      normalized.errors,
    );
  }

  const combinedSnapshots = [
    ...(options.additionalSnapshots ?? []),
    ...(normalizedPlay?.snapshots ?? []),
  ];

  const result = await ingestArchiveMatches(normalized.matches, {
    ...options,
    phases,
    trackedCfnId,
    additionalSnapshots: combinedSnapshots,
  });

  return {
    ...result,
    receivedCount: normalized.receivedCount,
    normalizedCount: normalized.matches.length,
    skippedNonRanked: normalized.skippedNonRanked,
    skippedOtherPlayer: normalized.skippedOtherPlayer,
  };
}

/** Reads a JSON capture file from disk and ingests its Buckler payload. */
export async function ingestJsonFile(
  filePath: string,
  options: IngestOptions = {},
): Promise<IngestResult> {
  const rawText = await Bun.file(filePath).text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${filePath}: ${message}`, { cause: error });
  }
  return ingestBucklerPayload(parsed, options);
}

/** Options controlling `ingestInbox`. */
export interface IngestInboxOptions extends IngestOptions {
  inboxDir?: string;
  moveProcessed?: boolean;
}

/** Per-file outcome reported by `ingestInbox`. */
export interface IngestInboxFileOutcome {
  filePath: string;
  ok: boolean;
  insertedCount: number;
  duplicateCount: number;
  archivedCount: number;
  snapshotsArchived?: number;
  fileSignature?: string;
  movedTo?: string;
  error?: string;
}

/** Aggregate summary returned by `ingestInbox`. */
export interface IngestInboxResult {
  inboxDir: string;
  filesFound: number;
  filesProcessed: number;
  filesFailed: number;
  insertedCount: number;
  duplicateCount: number;
  archivedCount: number;
  snapshotsArchived: number;
  outcomes: IngestInboxFileOutcome[];
}

async function moveFileToProcessed(inboxDir: string, filePath: string): Promise<string> {
  const processedDir = join(inboxDir, "processed");
  await mkdir(processedDir, { recursive: true });
  const name = basename(filePath);
  let targetPath = join(processedDir, name);

  try {
    await stat(targetPath);
    const dotIdx = name.lastIndexOf(".");
    const stem = dotIdx > 0 ? name.slice(0, dotIdx) : name;
    const ext = dotIdx > 0 ? name.slice(dotIdx) : "";
    targetPath = join(processedDir, `${stem}_${Date.now()}${ext}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  await rename(filePath, targetPath);
  return targetPath;
}

/**
 * Scans `inboxDir` (default `data/inbox/`) for `.json` files in sorted filename order,
 * ingests each idempotently, and optionally moves processed files to `processed/`.
 */
export async function ingestInbox(options: IngestInboxOptions = {}): Promise<IngestInboxResult> {
  const inboxDir = options.inboxDir ?? DEFAULT_INBOX_DIR;
  let entries;
  try {
    entries = await readdir(inboxDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        inboxDir,
        filesFound: 0,
        filesProcessed: 0,
        filesFailed: 0,
        insertedCount: 0,
        duplicateCount: 0,
        archivedCount: 0,
        snapshotsArchived: 0,
        outcomes: [],
      };
    }
    throw error;
  }

  const jsonFiles = entries
    .filter(
      (entry) =>
        entry.isFile() && !entry.name.startsWith(".") && entry.name.toLowerCase().endsWith(".json"),
    )
    .map((entry) => join(inboxDir, entry.name))
    .sort((a, b) => a.localeCompare(b));

  const outcomes: IngestInboxFileOutcome[] = [];
  let filesProcessed = 0;
  let filesFailed = 0;
  let insertedCount = 0;
  let duplicateCount = 0;
  let archivedCount = 0;
  let snapshotsArchived = 0;

  const archiveDir = options.archiveDir ?? DEFAULT_ARCHIVE_DIR;
  let knownArchiveIds = options.knownArchiveIds;
  if (knownArchiveIds === undefined && jsonFiles.length > 0) {
    knownArchiveIds = new Set<string>();
    for (const archiveFile of await listArchiveFiles(archiveDir)) {
      for (const id of await readArchiveReplayIds(archiveFile)) {
        knownArchiveIds.add(id);
      }
    }
  }

  for (const filePath of jsonFiles) {
    try {
      const preStat = await stat(filePath);
      const fileSignature = `${preStat.mtimeMs}:${preStat.size}`;
      const res = await ingestJsonFile(filePath, {
        ...options,
        ...(knownArchiveIds !== undefined ? { knownArchiveIds } : {}),
      });
      let movedTo: string | undefined;
      if (options.moveProcessed === true) {
        movedTo = await moveFileToProcessed(inboxDir, filePath);
      }
      filesProcessed += 1;
      insertedCount += res.insertedCount;
      duplicateCount += res.duplicateCount;
      archivedCount += res.archivedCount;
      snapshotsArchived += res.snapshotsArchived;
      outcomes.push({
        filePath,
        ok: true,
        insertedCount: res.insertedCount,
        duplicateCount: res.duplicateCount,
        archivedCount: res.archivedCount,
        snapshotsArchived: res.snapshotsArchived,
        fileSignature,
        ...(movedTo !== undefined ? { movedTo } : {}),
      });
    } catch (error) {
      if (options.knownArchiveIds === undefined && knownArchiveIds !== undefined) {
        knownArchiveIds = new Set<string>();
        for (const archiveFile of await listArchiveFiles(archiveDir)) {
          for (const id of await readArchiveReplayIds(archiveFile)) {
            knownArchiveIds.add(id);
          }
        }
      }
      filesFailed += 1;
      outcomes.push({
        filePath,
        ok: false,
        insertedCount: 0,
        duplicateCount: 0,
        archivedCount: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    inboxDir,
    filesFound: jsonFiles.length,
    filesProcessed,
    filesFailed,
    insertedCount,
    duplicateCount,
    archivedCount,
    snapshotsArchived,
    outcomes,
  };
}

/** Options controlling `watchInbox`. */
export interface WatchInboxOptions extends IngestInboxOptions {
  debounceMs?: number;
  processInitial?: boolean;
  onIngest?: (outcome: IngestInboxFileOutcome) => void;
  onError?: (error: Error, filePath?: string) => void;
}

/** Handle returned by `watchInbox` to await readiness and stop watching cleanly. */
export interface InboxWatcherHandle {
  inboxDir: string;
  ready: Promise<void>;
  close: () => void;
}

/**
 * Watches `inboxDir` for newly added or updated `.json` files, debouncing and serializing
 * ingestion so concurrent file drops never race on SQLite or JSONL appends.
 */
export function watchInbox(options: WatchInboxOptions = {}): InboxWatcherHandle {
  const inboxDir = options.inboxDir ?? DEFAULT_INBOX_DIR;
  const debounceMs = options.debounceMs ?? 150;
  const processInitial = options.processInitial ?? true;

  let watcher: FSWatcher | null = null;
  let closed = false;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const processedSignatures = new Map<string, string>();
  let queue: Promise<void> = Promise.resolve();

  const enqueue = (task: () => Promise<void>): void => {
    queue = queue.then(task).catch((error) => {
      options.onError?.(error instanceof Error ? error : new Error(String(error)));
    });
  };

  const processSingleFile = async (fileName: string): Promise<void> => {
    if (closed) {
      return;
    }
    const filePath = join(inboxDir, fileName);
    let fileStat;
    try {
      fileStat = await stat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }

    if (!fileStat.isFile()) {
      return;
    }

    const signature = `${fileStat.mtimeMs}:${fileStat.size}`;
    if (options.moveProcessed !== true && processedSignatures.get(fileName) === signature) {
      return;
    }

    try {
      const res = await ingestJsonFile(filePath, options);
      let movedTo: string | undefined;
      if (options.moveProcessed === true) {
        movedTo = await moveFileToProcessed(inboxDir, filePath);
      } else {
        processedSignatures.set(fileName, signature);
      }
      options.onIngest?.({
        filePath,
        ok: true,
        insertedCount: res.insertedCount,
        duplicateCount: res.duplicateCount,
        archivedCount: res.archivedCount,
        ...(movedTo !== undefined ? { movedTo } : {}),
      });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      options.onIngest?.({
        filePath,
        ok: false,
        insertedCount: 0,
        duplicateCount: 0,
        archivedCount: 0,
        error: err.message,
      });
      options.onError?.(err, filePath);
    }
  };

  const scheduleFile = (fileName: string): void => {
    if (
      closed ||
      fileName.startsWith(".") ||
      !fileName.toLowerCase().endsWith(".json") ||
      fileName.includes("/") ||
      fileName.includes("\\")
    ) {
      return;
    }

    const existingTimer = timers.get(fileName);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
    }

    const timer = setTimeout(() => {
      timers.delete(fileName);
      enqueue(() => processSingleFile(fileName));
    }, debounceMs);
    timers.set(fileName, timer);
  };

  const ready = (async () => {
    await mkdir(inboxDir, { recursive: true });
    if (closed) {
      return;
    }

    // Register watcher before the initial scan so file drops during backlog import are queued.
    watcher = watch(inboxDir, (_eventType, fileName) => {
      if (typeof fileName === "string") {
        scheduleFile(fileName);
      }
    });

    if (processInitial) {
      await new Promise<void>((resolve, reject) => {
        enqueue(async () => {
          try {
            const initial = await ingestInbox(options);
            for (const outcome of initial.outcomes) {
              if (
                outcome.ok &&
                options.moveProcessed !== true &&
                outcome.fileSignature !== undefined
              ) {
                processedSignatures.set(basename(outcome.filePath), outcome.fileSignature);
              }
              options.onIngest?.(outcome);
            }
            resolve();
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error), { cause: error }));
          }
        });
      });
    }
  })();

  const close = (): void => {
    closed = true;
    for (const timer of timers.values()) {
      clearTimeout(timer);
    }
    timers.clear();
    watcher?.close();
    watcher = null;
  };

  return {
    inboxDir,
    ready,
    close,
  };
}

/**
 * CLI handler for `bun run sf6 ingest [--inbox <dir>] [--file <path>] [--db <path>]
 * [--archive <dir>] [--phases <path>] [--notes <path>] [--move-processed] [--watch]`.
 */
export async function runIngestCommand(args: readonly string[]): Promise<number> {
  const options: IngestInboxOptions = {};
  let singleFilePath: string | undefined;
  let watchMode = false;

  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const value = args[i + 1];
    switch (flag) {
      case "--inbox":
        if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
          console.error("Missing or invalid value for --inbox");
          return 1;
        }
        options.inboxDir = value;
        i += 1;
        break;
      case "--file":
        if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
          console.error("Missing or invalid value for --file");
          return 1;
        }
        singleFilePath = value;
        i += 1;
        break;
      case "--db":
        if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
          console.error("Missing or invalid value for --db");
          return 1;
        }
        options.dbPath = value;
        i += 1;
        break;
      case "--archive":
        if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
          console.error("Missing or invalid value for --archive");
          return 1;
        }
        options.archiveDir = value;
        i += 1;
        break;
      case "--phases":
        if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
          console.error("Missing or invalid value for --phases");
          return 1;
        }
        options.phasesConfigPath = value;
        i += 1;
        break;
      case "--notes":
        if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
          console.error("Missing or invalid value for --notes");
          return 1;
        }
        options.notesPath = value;
        i += 1;
        break;
      case "--move-processed":
        options.moveProcessed = true;
        break;
      case "--watch":
        watchMode = true;
        break;
      default:
        console.error(`Unknown flag for ingest: ${flag}`);
        return 1;
    }
  }

  if (singleFilePath !== undefined && watchMode) {
    console.error("Cannot combine --file with --watch");
    return 1;
  }

  try {
    if (singleFilePath !== undefined) {
      const result = await ingestJsonFile(singleFilePath, options);
      console.log(
        [
          `Ingested ${singleFilePath}:`,
          `  Inserted: ${result.insertedCount} | Duplicates: ${result.duplicateCount} | Archived: ${result.archivedCount}`,
          `  Totals -> Matches: ${result.totalMatches} | Sessions: ${result.sessionsCount} | Sets: ${result.setsCount}`,
        ].join("\n"),
      );
      return 0;
    }

    if (watchMode) {
      const handle = watchInbox({
        ...options,
        onIngest: (outcome) => {
          if (outcome.ok) {
            console.log(
              `[watch] ${basename(outcome.filePath)}: +${outcome.insertedCount} inserted, ${outcome.duplicateCount} duplicate(s), ${outcome.archivedCount} archived`,
            );
          } else {
            console.error(`[watch] ${basename(outcome.filePath)} failed: ${outcome.error}`);
          }
        },
        onError: (err) => {
          console.error(`[watch] error: ${err.message}`);
        },
      });

      await handle.ready;
      console.log(`Watching ${handle.inboxDir} for Buckler JSON files (Ctrl+C to stop)...`);

      await new Promise<void>((resolve) => {
        const shutdown = (): void => {
          process.off("SIGINT", shutdown);
          process.off("SIGTERM", shutdown);
          handle.close();
          resolve();
        };
        process.on("SIGINT", shutdown);
        process.on("SIGTERM", shutdown);
      });
      return 0;
    }

    const summary = await ingestInbox(options);
    console.log(
      [
        `Inbox: ${summary.inboxDir}`,
        `Files: ${summary.filesFound} found, ${summary.filesProcessed} processed, ${summary.filesFailed} failed`,
        `Matches: +${summary.insertedCount} inserted, ${summary.duplicateCount} duplicate(s), ${summary.archivedCount} archived`,
      ].join("\n"),
    );

    for (const outcome of summary.outcomes) {
      if (!outcome.ok) {
        console.error(`Failed ${outcome.filePath}: ${outcome.error}`);
      }
    }

    return summary.filesFailed > 0 ? 1 : 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
