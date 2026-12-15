import { Database, type SQLQueryBindings } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
} from "../src/env";

export const MIGRATIONS_DIR = Bun.fileURLToPath(
  new URL("../migrations", import.meta.url),
);

class SqliteD1PreparedStatement implements D1PreparedStatementLike {
  readonly query: string;
  readonly bindings: SQLQueryBindings[];
  private readonly db: Database;
  private readonly onExecute: () => void;

  constructor(
    db: Database,
    query: string,
    bindings: SQLQueryBindings[] = [],
    onExecute: () => void = () => {},
  ) {
    this.db = db;
    this.query = query;
    this.bindings = bindings;
    this.onExecute = onExecute;
  }

  bind(...values: unknown[]): D1PreparedStatementLike {
    return new SqliteD1PreparedStatement(
      this.db,
      this.query,
      values as SQLQueryBindings[],
      this.onExecute,
    );
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    this.onExecute();
    const row = this.db.query<Record<string, unknown>, SQLQueryBindings[]>(this.query).get(...this.bindings);
    if (!row) {
      return null;
    }
    if (colName !== undefined) {
      return (row[colName] as T | undefined) ?? null;
    }
    return row as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    this.onExecute();
    const results = this.db
      .query<T, SQLQueryBindings[]>(this.query)
      .all(...this.bindings);
    return {
      results,
      success: true,
    };
  }

  async run(): Promise<D1ResultLike<Record<string, unknown>>> {
    this.onExecute();
    this.db.query<unknown, SQLQueryBindings[]>(this.query).run(...this.bindings);
    return {
      results: [],
      success: true,
    };
  }
}

/** In-memory `bun:sqlite` adapter implementing `D1DatabaseLike` for Worker unit tests. */
export class SqliteD1Adapter implements D1DatabaseLike {
  readonly db: Database;
  queryCount = 0;

  constructor(db?: Database) {
    this.db = db ?? new Database(":memory:");
    this.db.exec("PRAGMA foreign_keys = ON;");
  }

  prepare(query: string): D1PreparedStatementLike {
    return new SqliteD1PreparedStatement(this.db, query, [], () => {
      this.queryCount += 1;
    });
  }

  async batch<T = Record<string, unknown>>(
    statements: readonly D1PreparedStatementLike[],
  ): Promise<Array<D1ResultLike<T>>> {
    this.queryCount += 1;
    const tx = this.db.transaction(() => {
      const results: Array<D1ResultLike<T>> = [];
      for (const stmt of statements) {
        if (!(stmt instanceof SqliteD1PreparedStatement)) {
          throw new Error("Expected SqliteD1PreparedStatement in batch()");
        }
        const trimmed = stmt.query.trim().toUpperCase();
        if (trimmed.startsWith("SELECT") || trimmed.startsWith("WITH")) {
          const rows = this.db
            .query<T, SQLQueryBindings[]>(stmt.query)
            .all(...stmt.bindings);
          results.push({ results: rows, success: true });
        } else {
          this.db.query<unknown, SQLQueryBindings[]>(stmt.query).run(...stmt.bindings);
          results.push({ results: [], success: true });
        }
      }
      return results;
    });
    return tx();
  }

  close(): void {
    this.db.close();
  }
}

/** Applies a specific SQL migration file from `packages/worker/migrations/` to a test adapter. */
export function applyMigrationFile(adapter: SqliteD1Adapter, filename: string): void {
  const sql = readFileSync(join(MIGRATIONS_DIR, filename), "utf8");
  adapter.db.exec(sql);
}

/** Creates an in-memory `SqliteD1Adapter` with all sorted `migrations/*.sql` files applied sequentially. */
export function createMigratedTestDb(): SqliteD1Adapter {
  const adapter = new SqliteD1Adapter();
  const migrationFiles = readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));
  for (const file of migrationFiles) {
    applyMigrationFile(adapter, file);
  }
  return adapter;
}
