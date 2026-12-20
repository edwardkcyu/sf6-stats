import { Database } from "bun:sqlite";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, sep } from "node:path";
import {
  DEFAULT_CFN_ID,
  DEFAULT_MAIN_CHAR,
  type PhaseDefinition,
  type PrivateNotes,
} from "@sf6-stats/shared";
import {
  DEFAULT_ARCHIVE_DIR,
  DEFAULT_DB_PATH,
  DEFAULT_PHASES_CONFIG_PATH,
  DEFAULT_PRIVATE_NOTES_PATH,
  applyPrivateNotesToDatabase,
  loadPhaseDefinitions,
  loadPrivateNotes,
  openDatabase,
  readArchiveMatches,
  readRatingSnapshots,
  seedPhases,
  type ApplyPrivateNotesResult,
} from "../db";
import {
  computeSessionId,
  reconcileSessionNotes,
  reconstructMatches,
  writeReconstructedStateToDatabase,
  type ReconstructedState,
} from "../engine";

export { computeSessionId };

/** Options controlling `sf6 rebuild` paths and tracked profile scope. */
export interface RebuildOptions {
  dbPath?: string;
  archiveDir?: string;
  notesPath?: string;
  phasesConfigPath?: string;
  trackedCfnId?: number;
  primaryCharId?: string;
}

/** Summary metrics returned after rebuilding `sf6_stats.db` from archive `.jsonl`. */
export interface RebuildResult {
  dbPath: string;
  phasesSeeded: number;
  playersInserted: number;
  sessionsInserted: number;
  setsInserted: number;
  matchesInserted: number;
  snapshotsInserted: number;
  notesApplied: ApplyPrivateNotesResult;
  reconciledSessionNotes: Record<string, string>;
  unmatchedSessionNotes: string[];
  cleanupWarnings: string[];
  durationMs: number;
  dbBytes: number;
}

/**
 * Resolves symlinks component-by-component in filesystem order BEFORE collapsing `..`
 * segments, preserving support for non-existent trailing paths while rejecting dangling
 * symlinks and parent traversal past missing segments.
 */
async function resolveCanonicalPath(targetPath: string): Promise<string> {
  let current: string;
  let remainder: string;
  let lastVerified = false;

  if (isAbsolute(targetPath)) {
    const { root } = parse(targetPath);
    try {
      current = await realpath(root);
      lastVerified = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        current = root;
      } else {
        throw error;
      }
    }
    remainder = targetPath.slice(root.length);
  } else {
    current = await realpath(process.cwd());
    lastVerified = true;
    remainder = targetPath;
  }

  const separators = process.platform === "win32" ? /[\\/]+/ : /\/+/;
  const segments = remainder.split(separators);
  let inMissingTail = false;

  for (const seg of segments) {
    if (seg === "" || seg === ".") {
      continue;
    }

    if (seg === "..") {
      if (inMissingTail || !lastVerified) {
        throw new Error(`Cannot safely resolve parent traversal in path: ${targetPath}`);
      }
      current = dirname(current);
      try {
        current = await realpath(current);
        lastVerified = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EPERM" || code === "EACCES") {
          lastVerified = false;
        } else {
          throw error;
        }
      }
      continue;
    }

    if (inMissingTail) {
      current = join(current, seg);
      continue;
    }

    const next = join(current, seg);
    try {
      current = await realpath(next);
      lastVerified = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        // Parent directories above permitted workspace/tmpdir subtrees may deny traversal
        // (e.g. Seatbelt sandboxes or 0111 dirs); track unverified status until entering
        // an accessible component.
        current = next;
        lastVerified = false;
        continue;
      }
      if (code !== "ENOENT") {
        throw error;
      }
      try {
        const info = await lstat(next);
        if (info.isSymbolicLink()) {
          throw new Error(`Cannot resolve dangling symlink: ${next}`);
        }
        inMissingTail = true;
        current = next;
      } catch (lstatError) {
        const lstatCode = (lstatError as NodeJS.ErrnoException).code;
        if (lstatCode === "ENOENT") {
          inMissingTail = true;
          current = next;
        } else if (lstatCode === "EPERM" || lstatCode === "EACCES") {
          current = next;
          lastVerified = false;
        } else {
          throw lstatError;
        }
      }
    }
  }

  return current;
}

function validatePhaseDefinitions(raw: unknown): PhaseDefinition[] {
  if (!Array.isArray(raw)) {
    throw new Error("Phases config must be a JSON array");
  }

  const validated: PhaseDefinition[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== "object" || item === null) {
      throw new Error(`Invalid phase definition at index ${i}: expected object`);
    }
    const obj = item as Record<string, unknown>;
    const phaseId = obj.phaseId;
    const season = obj.season;
    const name = obj.name;
    const patchVersion = obj.patchVersion;
    const startsAt = obj.startsAt;
    const endsAt = obj.endsAt;

    if (typeof phaseId !== "number" || !Number.isInteger(phaseId) || phaseId < 0) {
      throw new Error(`Invalid phaseId at index ${i}`);
    }
    if (typeof season !== "number" || !Number.isInteger(season) || season <= 0) {
      throw new Error(`Invalid season at index ${i}`);
    }
    if (typeof name !== "string" || name.trim().length === 0) {
      throw new Error(`Invalid name at index ${i}`);
    }
    if (typeof patchVersion !== "string" || patchVersion.trim().length === 0) {
      throw new Error(`Invalid patchVersion at index ${i}`);
    }
    if (typeof startsAt !== "number" || !Number.isInteger(startsAt) || startsAt < 0) {
      throw new Error(`Invalid startsAt at index ${i}`);
    }
    if (
      endsAt !== null &&
      (typeof endsAt !== "number" || !Number.isInteger(endsAt) || endsAt < 0)
    ) {
      throw new Error(`Invalid endsAt at index ${i}`);
    }

    validated.push({
      phaseId,
      season,
      name,
      patchVersion,
      startsAt,
      endsAt,
      startsAtIso: typeof obj.startsAtIso === "string" ? obj.startsAtIso : "",
      endsAtIso: typeof obj.endsAtIso === "string" || obj.endsAtIso === null ? obj.endsAtIso : null,
    });
  }

  return validated;
}

function populateRebuiltDatabase(
  db: Database,
  phases: readonly PhaseDefinition[],
  reconstructed: ReconstructedState,
  privateNotes: PrivateNotes,
): { phasesSeeded: number; notesApplied: ApplyPrivateNotesResult } {
  const phasesSeeded = seedPhases(db, phases);
  writeReconstructedStateToDatabase(db, reconstructed);

  const notesApplied = applyPrivateNotesToDatabase(db, privateNotes);
  // Gather query-planner statistics before truncating WAL frames into the main DB file.
  db.exec("ANALYZE;");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");

  return { phasesSeeded, notesApplied };
}

async function assertPathNotDirectory(targetPath: string, label: string): Promise<void> {
  try {
    const info = await lstat(targetPath);
    if (info.isDirectory()) {
      throw new Error(`${label} cannot be a directory: ${targetPath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

async function safeRemoveCleanupPath(
  pathToRemove: string,
  swapped: boolean,
  cleanupWarnings: string[],
): Promise<void> {
  try {
    await rm(pathToRemove, { force: true });
  } catch (error) {
    if (swapped) {
      cleanupWarnings.push(
        `Failed to remove ${pathToRemove} after database publication: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

async function acquireRebuildLock(lockPath: string): Promise<Database> {
  // Create the lock file exclusively as owner-only when absent; never open/close an existing
  // lock inode via raw FD since POSIX close() drops fcntl locks held in the same process.
  try {
    const handle = await open(
      lockPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR,
      0o600,
    );
    await handle.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }

  const lockDb = new Database(lockPath, { create: true });
  try {
    lockDb.exec("PRAGMA busy_timeout = 0;");
    lockDb.exec("PRAGMA journal_mode = DELETE;");
    lockDb.exec("PRAGMA locking_mode = EXCLUSIVE;");
    lockDb.exec("BEGIN EXCLUSIVE;");
    return lockDb;
  } catch (error) {
    lockDb.close();
    const message =
      error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    if (message.includes("locked") || message.includes("busy")) {
      throw new Error(`Rebuild already in progress (lock held at ${lockPath})`, {
        cause: error,
      });
    }
    throw error;
  }
}

function releaseRebuildLock(lockDb: Database): void {
  try {
    lockDb.exec("ROLLBACK;");
  } catch {
    // Ignore rollback error if transaction was already closed.
  } finally {
    lockDb.close();
  }
}

async function prepareRebuildData(params: {
  archiveDir: string;
  notesPath: string;
  phasesConfigPath: string;
  trackedCfnId: number;
  primaryCharId: string;
}): Promise<{
  phases: PhaseDefinition[];
  reconstructed: ReconstructedState;
  reconciliation: ReturnType<typeof reconcileSessionNotes>;
}> {
  const [rawPhases, privateNotes, archiveMatches, archiveSnapshots] = await Promise.all([
    loadPhaseDefinitions(params.phasesConfigPath),
    loadPrivateNotes(params.notesPath),
    readArchiveMatches(params.archiveDir),
    readRatingSnapshots(params.archiveDir),
  ]);
  const phases = validatePhaseDefinitions(rawPhases);
  const reconstructed = reconstructMatches(archiveMatches, {
    trackedCfnId: params.trackedCfnId,
    primaryCharId: params.primaryCharId,
    ratingSnapshots: archiveSnapshots,
  });
  const reconciliation = reconcileSessionNotes(
    privateNotes,
    reconstructed.sessions,
    reconstructed.enrichedMatches,
  );
  return { phases, reconstructed, reconciliation };
}

function restoreWalModeAfterFailure(
  db: Database,
  switchedFromWal: boolean,
  primaryError: unknown,
): Error {
  const baseError = primaryError instanceof Error ? primaryError : new Error(String(primaryError));
  try {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Transaction may already be inactive.
    }
    db.exec("PRAGMA locking_mode = NORMAL;");
    if (switchedFromWal) {
      db.exec("PRAGMA busy_timeout = 250;");
      const restored = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL").get();
      if (restored?.journal_mode.toLowerCase() !== "wal") {
        throw new Error("Failed to restore WAL journal mode after aborted publication");
      }
    }
    return baseError;
  } catch (restoreError) {
    const restMsg = restoreError instanceof Error ? restoreError.message : String(restoreError);
    return new Error(`${baseError.message} (also failed to restore WAL mode: ${restMsg})`, {
      cause: primaryError,
    });
  }
}

/**
 * Quiesces the existing destination database, holds an exclusive SQLite lock through `rename()`,
 * clears stale pre-rename sidecars, and restores WAL mode on the original inode if publication fails.
 */
export async function publishStagedDatabase(params: {
  stagingDbPath: string;
  resolvedDbPath: string;
  dbPath: string;
  existingMode: number | null;
  renameFn?: (from: string, to: string) => Promise<void>;
  afterJournalSwitchFn?: () => void;
}): Promise<void> {
  const {
    stagingDbPath,
    resolvedDbPath,
    dbPath,
    existingMode,
    renameFn = rename,
    afterJournalSwitchFn,
  } = params;
  let existingDb: Database | null = null;
  let switchedFromWal = false;

  if (existingMode === null) {
    try {
      await lstat(resolvedDbPath);
      throw new Error(
        `Cannot rebuild ${dbPath}: destination database was created concurrently during rebuild`,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  } else {
    const candidateDb = new Database(resolvedDbPath);
    try {
      candidateDb.exec("PRAGMA busy_timeout = 0;");
      candidateDb.exec("PRAGMA locking_mode = EXCLUSIVE;");
      const modeRow = candidateDb.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get();
      const previousMode = modeRow?.journal_mode.toLowerCase();
      candidateDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      if (previousMode === "wal") {
        const switchedRow = candidateDb
          .query<{ journal_mode: string }, []>("PRAGMA journal_mode = DELETE")
          .get();
        switchedFromWal = switchedRow?.journal_mode.toLowerCase() !== "wal";
      }
      afterJournalSwitchFn?.();
      candidateDb.exec("BEGIN EXCLUSIVE;");
      existingDb = candidateDb;
    } catch (error) {
      const message =
        error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
      if (
        !switchedFromWal &&
        (message.includes("not a database") || message.includes("malformed"))
      ) {
        candidateDb.close();
      } else {
        const primaryError =
          message.includes("locked") || message.includes("busy")
            ? new Error(`Cannot rebuild ${dbPath}: database is in use by another connection`, {
                cause: error,
              })
            : error;
        try {
          throw restoreWalModeAfterFailure(candidateDb, switchedFromWal, primaryError);
        } finally {
          candidateDb.close();
        }
      }
    }
  }

  try {
    await Promise.all([
      rm(`${resolvedDbPath}-wal`, { force: true }),
      rm(`${resolvedDbPath}-shm`, { force: true }),
    ]);
    await renameFn(stagingDbPath, resolvedDbPath);
  } catch (publishError) {
    if (existingDb !== null) {
      try {
        throw restoreWalModeAfterFailure(existingDb, switchedFromWal, publishError);
      } finally {
        existingDb.close();
        existingDb = null;
      }
    }
    throw publishError;
  } finally {
    if (existingDb !== null) {
      try {
        existingDb.exec("ROLLBACK;");
      } catch {
        // Ignore rollback errors on closed/unlinked inode after successful swap.
      } finally {
        existingDb.close();
        existingDb = null;
      }
    }
  }
}

/**
 * Deterministically rebuilds `sf6_stats.db` into a private sibling staging file (`0o600` or
 * existing DB permissions, restricted to owner-only when private notes apply) and atomically swaps
 * it into place under an OS-scoped exclusive rebuild lock.
 */
export async function rebuildDatabase(options: RebuildOptions = {}): Promise<RebuildResult> {
  const startedAtMs = performance.now();

  for (const [label, optVal] of [
    ["dbPath", options.dbPath],
    ["archiveDir", options.archiveDir],
    ["notesPath", options.notesPath],
    ["phasesConfigPath", options.phasesConfigPath],
  ] as const) {
    if (optVal !== undefined && optVal.trim().length === 0) {
      throw new Error(`${label} cannot be empty`);
    }
  }

  const dbPath = options.dbPath ?? DEFAULT_DB_PATH;
  const archiveDir = options.archiveDir ?? DEFAULT_ARCHIVE_DIR;
  const notesPath = options.notesPath ?? DEFAULT_PRIVATE_NOTES_PATH;
  const phasesConfigPath = options.phasesConfigPath ?? DEFAULT_PHASES_CONFIG_PATH;
  const trackedCfnId = options.trackedCfnId ?? DEFAULT_CFN_ID;
  const primaryCharId = options.primaryCharId ?? DEFAULT_MAIN_CHAR;

  if (dbPath.startsWith("file:")) {
    throw new Error(
      "SQLite file: URI targets are not supported by rebuild; pass a filesystem path or :memory:",
    );
  }

  const trailingSepPattern = process.platform === "win32" ? /[\\/]$/ : /\/$/;
  if (dbPath !== ":memory:" && trailingSepPattern.test(dbPath)) {
    throw new Error(`Database path cannot end with a path separator: ${dbPath}`);
  }

  let archiveInfo;
  try {
    archiveInfo = await stat(archiveDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Archive directory does not exist: ${archiveDir}`, { cause: error });
    }
    throw error;
  }
  if (!archiveInfo.isDirectory()) {
    throw new Error(`Archive path is not a directory: ${archiveDir}`);
  }

  const isFileBackedDb = dbPath !== ":memory:";
  let resolvedDbPath = dbPath;

  if (isFileBackedDb) {
    const [canonDb, canonNotes, canonPhases, canonArchive] = await Promise.all([
      resolveCanonicalPath(dbPath),
      resolveCanonicalPath(notesPath),
      resolveCanonicalPath(phasesConfigPath),
      resolveCanonicalPath(archiveDir),
    ]);
    resolvedDbPath = canonDb;

    const lockPath = `${resolvedDbPath}.rebuild.lock`;
    for (const target of [
      resolvedDbPath,
      `${resolvedDbPath}-wal`,
      `${resolvedDbPath}-shm`,
      lockPath,
      `${lockPath}-journal`,
    ]) {
      if (target === canonNotes) {
        throw new Error(`Database path (${dbPath}) cannot overlap notes path (${notesPath})`);
      }
      if (target === canonPhases) {
        throw new Error(
          `Database path (${dbPath}) cannot overlap phases config (${phasesConfigPath})`,
        );
      }
      const relToArchive = relative(canonArchive, target);
      if (
        relToArchive === "" ||
        (relToArchive !== ".." &&
          !relToArchive.startsWith(`..${sep}`) &&
          !relToArchive.startsWith("../") &&
          !isAbsolute(relToArchive))
      ) {
        throw new Error(
          `Database path (${dbPath}) cannot overlap archive directory (${archiveDir})`,
        );
      }
    }

    await assertPathNotDirectory(lockPath, "Rebuild lock path");
  }

  let phasesSeeded = 0;
  let notesApplied: ApplyPrivateNotesResult = {
    playersUpdated: 0,
    sessionsUpdated: 0,
    matchesUpdated: 0,
  };
  let dbBytes = 0;
  const cleanupWarnings: string[] = [];
  let playersInserted = 0;
  let sessionsInserted = 0;
  let setsInserted = 0;
  let matchesInserted = 0;
  let snapshotsInserted = 0;
  let reconciledSessionNotes: Record<string, string> = {};
  let unmatchedSessionNotes: string[] = [];

  if (!isFileBackedDb) {
    const prepared = await prepareRebuildData({
      archiveDir,
      notesPath,
      phasesConfigPath,
      trackedCfnId,
      primaryCharId,
    });
    playersInserted = prepared.reconstructed.players.length;
    sessionsInserted = prepared.reconstructed.sessions.length;
    setsInserted = prepared.reconstructed.sets.length;
    matchesInserted = prepared.reconstructed.enrichedMatches.length;
    snapshotsInserted = prepared.reconstructed.ratingSnapshots.length;
    reconciledSessionNotes = prepared.reconciliation.reconciledSessionNotes;
    unmatchedSessionNotes = prepared.reconciliation.unmatchedSessionNotes;

    const db = openDatabase({ path: dbPath, applySchema: true });
    try {
      const populated = populateRebuiltDatabase(
        db,
        prepared.phases,
        prepared.reconstructed,
        prepared.reconciliation.resolvedNotes,
      );
      phasesSeeded = populated.phasesSeeded;
      notesApplied = populated.notesApplied;
    } finally {
      db.close();
    }
  } else {
    await mkdir(dirname(resolvedDbPath), { recursive: true });
    const lockPath = `${resolvedDbPath}.rebuild.lock`;
    const lockDb = await acquireRebuildLock(lockPath);

    const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const stagingDbPath = join(
      dirname(resolvedDbPath),
      `.${basename(resolvedDbPath)}.rebuild-${suffix}.tmp`,
    );
    let swapped = false;

    try {
      // Read destination existence, permissions, and sidecar status strictly under the rebuild lock.
      let existingMode: number | null = null;
      try {
        const dbInfo = await lstat(resolvedDbPath);
        if (dbInfo.isDirectory()) {
          throw new Error(`Database path is a directory: ${dbPath}`);
        }
        existingMode = dbInfo.mode & 0o777;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }

      await assertPathNotDirectory(`${resolvedDbPath}-wal`, "SQLite WAL sidecar path");
      await assertPathNotDirectory(`${resolvedDbPath}-shm`, "SQLite SHM sidecar path");

      const prepared = await prepareRebuildData({
        archiveDir,
        notesPath,
        phasesConfigPath,
        trackedCfnId,
        primaryCharId,
      });
      playersInserted = prepared.reconstructed.players.length;
      sessionsInserted = prepared.reconstructed.sessions.length;
      setsInserted = prepared.reconstructed.sets.length;
      matchesInserted = prepared.reconstructed.enrichedMatches.length;
      snapshotsInserted = prepared.reconstructed.ratingSnapshots.length;
      reconciledSessionNotes = prepared.reconciliation.reconciledSessionNotes;
      unmatchedSessionNotes = prepared.reconciliation.unmatchedSessionNotes;

      // Create staging DB strictly with 0600 before writing private notes (CWE-732).
      const stagingHandle = await open(
        stagingDbPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR,
        0o600,
      );
      await stagingHandle.close();

      const db = openDatabase({ path: stagingDbPath, applySchema: true });
      try {
        const populated = populateRebuiltDatabase(
          db,
          prepared.phases,
          prepared.reconstructed,
          prepared.reconciliation.resolvedNotes,
        );
        phasesSeeded = populated.phasesSeeded;
        notesApplied = populated.notesApplied;
      } finally {
        db.close();
      }

      dbBytes = (await stat(stagingDbPath)).size;

      // Keep DBs containing private notes owner-only even if prior destination was broader (CWE-732).
      const hasAppliedPrivateNotes =
        notesApplied.playersUpdated + notesApplied.sessionsUpdated + notesApplied.matchesUpdated >
        0;
      const publishedMode = hasAppliedPrivateNotes
        ? existingMode !== null
          ? existingMode & 0o600
          : 0o600
        : (existingMode ?? 0o600);
      await chmod(stagingDbPath, publishedMode);

      await publishStagedDatabase({
        stagingDbPath,
        resolvedDbPath,
        dbPath,
        existingMode,
      });
      swapped = true;
    } finally {
      if (!swapped) {
        await safeRemoveCleanupPath(stagingDbPath, false, cleanupWarnings);
      }
      await safeRemoveCleanupPath(`${stagingDbPath}-wal`, swapped, cleanupWarnings);
      await safeRemoveCleanupPath(`${stagingDbPath}-shm`, swapped, cleanupWarnings);
      releaseRebuildLock(lockDb);
    }
  }

  const durationMs = performance.now() - startedAtMs;

  return {
    dbPath,
    phasesSeeded,
    playersInserted,
    sessionsInserted,
    setsInserted,
    matchesInserted,
    snapshotsInserted,
    notesApplied,
    reconciledSessionNotes,
    unmatchedSessionNotes,
    cleanupWarnings,
    durationMs,
    dbBytes,
  };
}

/** CLI handler for `bun run sf6 rebuild [--db <path>] [--archive <dir>] [--notes <path>] [--phases <path>]`. */
export async function runRebuildCommand(args: readonly string[]): Promise<number> {
  const options: RebuildOptions = {};

  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const value = args[i + 1];
    switch (flag) {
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
      case "--notes":
        if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
          console.error("Missing or invalid value for --notes");
          return 1;
        }
        options.notesPath = value;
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
      default:
        console.error(`Unknown flag for rebuild: ${flag}`);
        return 1;
    }
  }

  try {
    const result = await rebuildDatabase(options);
    const sizeMb = (result.dbBytes / (1024 * 1024)).toFixed(2);
    console.log(
      [
        `Rebuilt ${result.dbPath} in ${result.durationMs.toFixed(1)} ms (${sizeMb} MB)`,
        `Phases: ${result.phasesSeeded} | Players: ${result.playersInserted} | Sessions: ${result.sessionsInserted} | Sets: ${result.setsInserted} | Matches: ${result.matchesInserted} | Snapshots: ${result.snapshotsInserted}`,
        `Private notes merged -> players: ${result.notesApplied.playersUpdated}, sessions: ${result.notesApplied.sessionsUpdated}, matches: ${result.notesApplied.matchesUpdated}`,
      ].join("\n"),
    );
    const reconciledEntries = Object.entries(result.reconciledSessionNotes);
    if (reconciledEntries.length > 0) {
      console.log(`Reconciled ${reconciledEntries.length} session note key(s) across backfill.`);
    }
    if (result.unmatchedSessionNotes.length > 0) {
      console.warn(
        `Warning: ${result.unmatchedSessionNotes.length} unmatched session note key(s): ${result.unmatchedSessionNotes.join(", ")}`,
      );
    }
    for (const warning of result.cleanupWarnings) {
      console.warn(`Cleanup warning: ${warning}`);
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
