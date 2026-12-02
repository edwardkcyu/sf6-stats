import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { PhaseDefinition } from "@sf6-stats/shared";

/** Default local operational SQLite 3 database path (git-ignored). */
export const DEFAULT_DB_PATH = Bun.fileURLToPath(
  new URL("../../../../data/sf6_stats.db", import.meta.url),
);

/** Default SF6 Ranked Phases configuration file path. */
export const DEFAULT_PHASES_CONFIG_PATH = Bun.fileURLToPath(
  new URL("../../../../config/phases.json", import.meta.url),
);

const SCHEMA_SQL = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

/** Options controlling how a `bun:sqlite` connection is opened and initialized. */
export interface OpenDatabaseOptions {
  path?: string;
  applySchema?: boolean;
}

/** Applies the mandatory WAL, synchronization, foreign-key, and temp-store pragmas. */
export function applyPragmas(db: Database): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA temp_store = MEMORY;
  `);
}

/**
 * Opens `sf6_stats.db` via `bun:sqlite`, creating parent directories when needed,
 * applying mandatory pragmas, and initializing Section 5 tables and composite indexes.
 */
export function openDatabase(options: OpenDatabaseOptions = {}): Database {
  const dbPath = options.path ?? DEFAULT_DB_PATH;
  if (dbPath !== ":memory:" && !dbPath.startsWith("file:")) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath, { create: true });
  try {
    applyPragmas(db);

    if (options.applySchema !== false) {
      db.exec(SCHEMA_SQL);
    }
  } catch (error) {
    db.close();
    throw error;
  }

  return db;
}

/**
 * Idempotently upserts SF6 Ranked Phase definitions inside a single SQLite transaction
 * while preserving computed MR watermark columns (`starting_mr`, `peak_mr`, `ending_mr`).
 */
export function seedPhases(db: Database, phases: readonly PhaseDefinition[]): number {
  const upsertStmt = db.query<
    unknown,
    {
      $phaseId: number;
      $season: number;
      $name: string;
      $patchVersion: string;
      $startsAt: number;
      $endsAt: number | null;
    }
  >(`
    INSERT INTO phases (phase_id, season, name, patch_version, starts_at, ends_at)
    VALUES ($phaseId, $season, $name, $patchVersion, $startsAt, $endsAt)
    ON CONFLICT(phase_id) DO UPDATE SET
      season = excluded.season,
      name = excluded.name,
      patch_version = excluded.patch_version,
      starts_at = excluded.starts_at,
      ends_at = excluded.ends_at
  `);

  const runSeed = db.transaction((items: readonly PhaseDefinition[]) => {
    for (const phase of items) {
      upsertStmt.run({
        $phaseId: phase.phaseId,
        $season: phase.season,
        $name: phase.name,
        $patchVersion: phase.patchVersion,
        $startsAt: phase.startsAt,
        $endsAt: phase.endsAt,
      });
    }
    return items.length;
  });

  return runSeed(phases);
}

/** Loads SF6 Phase boundary definitions from `config/phases.json`. */
export async function loadPhaseDefinitions(
  configPath: string = DEFAULT_PHASES_CONFIG_PATH,
): Promise<PhaseDefinition[]> {
  return (await Bun.file(configPath).json()) as PhaseDefinition[];
}

/** Returns every persisted `replay_id` currently in the `matches` table. */
export function getKnownReplayIds(db: Database): Set<string> {
  const rows = db.query<{ replay_id: string }, []>("SELECT replay_id FROM matches").all();
  return new Set(rows.map((row) => row.replay_id));
}

/** Checks via primary key lookup whether `replayId` is already persisted in `matches`. */
export function hasReplayId(db: Database, replayId: string): boolean {
  const row = db
    .query<{ found: number }, [string]>(
      "SELECT 1 AS found FROM matches WHERE replay_id = ? LIMIT 1",
    )
    .get(replayId);
  return row !== null;
}

/** Lists user-created SQLite table names sorted ascending. */
export function getTableNames(db: Database): string[] {
  const rows = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
    )
    .all();
  return rows.map((row) => row.name);
}

/** Lists user-created SQLite index names sorted ascending. */
export function getIndexNames(db: Database): string[] {
  const rows = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
    )
    .all();
  return rows.map((row) => row.name);
}
