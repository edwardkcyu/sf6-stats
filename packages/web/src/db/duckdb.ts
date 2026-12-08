import * as duckdb from "@duckdb/duckdb-wasm";
import duckdbMvpWasm from "@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm?url";
import duckdbMvpWorker from "@duckdb/duckdb-wasm/dist/duckdb-browser-mvp.worker.js?url";
import duckdbEhWasm from "@duckdb/duckdb-wasm/dist/duckdb-eh.wasm?url";
import duckdbEhWorker from "@duckdb/duckdb-wasm/dist/duckdb-browser-eh.worker.js?url";
import type {
  DashboardFilters,
  FilterOptions,
  Ft2AdaptationData,
  GameHistoryFilterOptions,
  GameHistoryPage,
  GameHistoryQueryOptions,
  GameHistorySummary,
  MatchupRow,
  MrTrajectoryPoint,
  OverviewKpis,
  RivalRow,
  RoundFinishesData,
  SessionStaminaData,
  SideAuditData,
  SummaryJson,
} from "../types";
import {
  buildFilterOptionsQueries,
  buildFt2AdaptationQuery,
  buildGameHistoryPageQuery,
  buildGameHistorySummaryQuery,
  buildMatchupMatrixQuery,
  buildMrTrajectoryQuery,
  buildOverviewKpisQuery,
  buildRivalsQuery,
  buildRoundFinishesQuery,
  buildSessionStaminaQuery,
  buildSideAuditQuery,
  mapFilterOptionsRows,
  mapFt2AdaptationRow,
  mapGameHistoryPageRows,
  mapGameHistorySummaryRow,
  mapMatchupRows,
  mapMrTrajectoryRows,
  mapOverviewKpisRow,
  mapRivalRows,
  mapRoundFinishesRow,
  mapSessionStaminaRows,
  mapSideAuditRows,
} from "./queries";

const LOCAL_DUCKDB_BUNDLES: duckdb.DuckDBBundles = {
  mvp: {
    mainModule: duckdbMvpWasm,
    mainWorker: duckdbMvpWorker,
  },
  eh: {
    mainModule: duckdbEhWasm,
    mainWorker: duckdbEhWorker,
  },
};

export interface DashboardDb {
  queryFilterOptions: () => Promise<FilterOptions>;
  queryOverviewKpis: (filters: DashboardFilters) => Promise<OverviewKpis>;
  queryMrTrajectory: (filters: DashboardFilters) => Promise<MrTrajectoryPoint[]>;
  queryMatchupMatrix: (filters: DashboardFilters) => Promise<MatchupRow[]>;
  queryFt2Adaptation: (filters: DashboardFilters) => Promise<Ft2AdaptationData>;
  querySideAudit: (filters: DashboardFilters) => Promise<SideAuditData>;
  queryRoundFinishes: (filters: DashboardFilters) => Promise<RoundFinishesData>;
  querySessionStamina: (filters: DashboardFilters) => Promise<SessionStaminaData>;
  queryRivals: (
    filters: DashboardFilters,
    limit?: number,
    searchQuery?: string,
  ) => Promise<RivalRow[]>;
  queryGameHistorySummary: (
    filters: DashboardFilters,
    options: GameHistoryFilterOptions,
  ) => Promise<GameHistorySummary>;
  queryGameHistoryPage: (
    filters: DashboardFilters,
    options: GameHistoryQueryOptions,
  ) => Promise<GameHistoryPage>;
  close: () => Promise<void>;
}

/** Resolves a static asset path relative to Vite's configured `BASE_URL`. */
export function resolveAssetUrl(relativePath: string): string {
  const base = import.meta.env.BASE_URL || "./";
  const normalizedBase = base.endsWith("/") ? base : `${base}/`;
  const normalizedRel = relativePath.replace(/^\/+/, "");
  return `${normalizedBase}${normalizedRel}`;
}

/** Fetches pre-aggregated `summary.json` for instant initial page paint; returns `null` on 404. */
export async function fetchSummaryJson(url = resolveAssetUrl("data/summary.json")): Promise<SummaryJson | null> {
  const response = await fetch(url, { cache: "no-store" });
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Failed to fetch summary.json (${response.status})`);
  }
  return (await response.json()) as SummaryJson;
}

async function queryRows(
  conn: duckdb.AsyncDuckDBConnection,
  sql: string,
  params: ReadonlyArray<string | number> = [],
): Promise<Array<Record<string, unknown>>> {
  const stmt = await conn.prepare(sql);
  try {
    const table = await stmt.query(...params);
    return table.toArray().map((row) => row.toJSON() as Record<string, unknown>);
  } finally {
    await stmt.close();
  }
}

/**
 * Initializes an in-browser DuckDB-WASM instance from local Vite-bundled assets
 * and registers `matches.parquet` as a virtual `matches` view.
 */
export async function createDashboardDb(
  parquetUrl = resolveAssetUrl("data/matches.parquet"),
): Promise<DashboardDb> {
  const parquetRes = await fetch(parquetUrl, { cache: "no-store" });
  if (parquetRes.status === 404) {
    throw new Error("MISSING_PARQUET");
  }
  if (!parquetRes.ok) {
    throw new Error(`Failed to fetch matches.parquet (${parquetRes.status})`);
  }

  const parquetBytes = new Uint8Array(await parquetRes.arrayBuffer());
  const bundle = await duckdb.selectBundle(LOCAL_DUCKDB_BUNDLES);
  if (!bundle.mainWorker) {
    throw new Error("DuckDB-WASM worker bundle is unavailable");
  }

  // DuckDB-WASM's prebuilt browser worker is a classic script, not an ES module worker.
  const workerUrl = new URL(bundle.mainWorker, window.location.href).href;
  const worker = new Worker(workerUrl);
  const logger = new duckdb.VoidLogger();
  const db = new duckdb.AsyncDuckDB(logger, worker);

  try {
    await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
    await db.registerFileBuffer("matches.parquet", parquetBytes);

    const conn = await db.connect();
    await conn.query(
      "CREATE OR REPLACE TABLE matches AS SELECT * FROM read_parquet('matches.parquet')",
    );

    return {
      async queryFilterOptions() {
        const queries = buildFilterOptionsQueries();
        const [phaseRows, characterRows, boundsRows] = await Promise.all([
          queryRows(conn, queries.phasesSql),
          queryRows(conn, queries.charactersSql),
          queryRows(conn, queries.boundsSql),
        ]);
        return mapFilterOptionsRows({
          phaseRows,
          characterRows,
          boundsRow: boundsRows[0],
        });
      },

      async queryOverviewKpis(filters) {
        const { sql, params } = buildOverviewKpisQuery(filters);
        const rows = await queryRows(conn, sql, params);
        return mapOverviewKpisRow(rows[0]);
      },

      async queryMrTrajectory(filters) {
        const { sql, params } = buildMrTrajectoryQuery(filters);
        const rows = await queryRows(conn, sql, params);
        return mapMrTrajectoryRows(rows);
      },

      async queryMatchupMatrix(filters) {
        const { sql, params } = buildMatchupMatrixQuery(filters);
        const rows = await queryRows(conn, sql, params);
        return mapMatchupRows(rows);
      },

      async queryFt2Adaptation(filters) {
        const { sql, params } = buildFt2AdaptationQuery(filters);
        const rows = await queryRows(conn, sql, params);
        return mapFt2AdaptationRow(rows[0]);
      },

      async querySideAudit(filters) {
        const { sql, params } = buildSideAuditQuery(filters);
        const rows = await queryRows(conn, sql, params);
        return mapSideAuditRows(rows);
      },

      async queryRoundFinishes(filters) {
        const { sql, params } = buildRoundFinishesQuery(filters);
        const rows = await queryRows(conn, sql, params);
        return mapRoundFinishesRow(rows[0]);
      },

      async querySessionStamina(filters) {
        const { sql, params } = buildSessionStaminaQuery(filters);
        const rows = await queryRows(conn, sql, params);
        return mapSessionStaminaRows(rows);
      },

      async queryRivals(filters, limit = 250, searchQuery = "") {
        const { sql, params } = buildRivalsQuery(filters, limit, searchQuery);
        const rows = await queryRows(conn, sql, params);
        return mapRivalRows(rows);
      },

      async queryGameHistorySummary(filters, options) {
        const { sql, params } = buildGameHistorySummaryQuery(filters, options);
        const rows = await queryRows(conn, sql, params);
        return mapGameHistorySummaryRow(rows[0]);
      },

      async queryGameHistoryPage(filters, options) {
        const { sql, params } = buildGameHistoryPageQuery(filters, options);
        const rows = await queryRows(conn, sql, params);
        return mapGameHistoryPageRows(rows);
      },

      async close() {
        await conn.close();
        await db.terminate();
        worker.terminate();
      },
    };
  } catch (err) {
    await db.terminate().catch(() => {});
    worker.terminate();
    throw err;
  }
}
