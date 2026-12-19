import { DEFAULT_CFN_ID, DEFAULT_MAIN_CHAR } from "@sf6-stats/shared";

/** Result returned by Cloudflare D1 `all()` / `run()` queries. */
export interface D1ResultLike<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta?: Record<string, unknown>;
}

/** Prepared statement handle compatible with Cloudflare D1. */
export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
  run(): Promise<D1ResultLike<Record<string, unknown>>>;
}

/** Minimal Cloudflare D1 database interface (implemented by Wrangler D1 and test adapters). */
export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = Record<string, unknown>>(
    statements: readonly D1PreparedStatementLike[],
  ): Promise<Array<D1ResultLike<T>>>;
}

/** Cloudflare Workers Static Assets binding interface. */
export interface AssetsFetcherLike {
  fetch(request: Request): Promise<Response>;
}

/** Options accepted by Cloudflare Workers Caching `ctx.cache.purge(...)`. */
export type WorkerCachePurgeOptions =
  | {
      tags?: string[];
      pathPrefixes?: string[];
      purgeEverything?: never;
    }
  | {
      purgeEverything: true;
      tags?: never;
      pathPrefixes?: never;
    };

/** Structured error entry returned when `ctx.cache.purge(...)` fails. */
export interface WorkerCachePurgeError {
  code: number;
  message: string;
}

/** Result returned by Cloudflare Workers Caching `ctx.cache.purge(...)`. */
export interface WorkerCachePurgeResult {
  success: boolean;
  errors: WorkerCachePurgeError[];
}

/** Cloudflare Workers Caching purge interface exposed on `ExecutionContext.cache`. */
export interface WorkerCacheLike {
  purge(options: WorkerCachePurgeOptions): Promise<WorkerCachePurgeResult>;
}

/** Cloudflare Workers execution context interface. */
export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
  cache?: WorkerCacheLike;
}

/** Cloudflare Worker environment bindings and variables. */
export interface WorkerEnv {
  DB: D1DatabaseLike;
  ASSETS?: AssetsFetcherLike;
  INGEST_TOKEN?: string;
  TRACKED_CFN_ID?: string;
  PRIMARY_CHAR_ID?: string;
  ALLOWED_EXTENSION_IDS?: string;
}

/** Resolved runtime player identity configuration for the Worker. */
export interface WorkerConfig {
  trackedCfnId: number;
  primaryCharId: string;
}

/** Resolves `trackedCfnId` and `primaryCharId` from `WorkerEnv` with safe defaults. */
export function resolveWorkerConfig(env: WorkerEnv): WorkerConfig {
  const rawCfn = env.TRACKED_CFN_ID?.trim();
  let trackedCfnId: number = DEFAULT_CFN_ID;
  if (rawCfn && rawCfn.length > 0) {
    const parsed = Number(rawCfn);
    if (Number.isInteger(parsed) && parsed > 0) {
      trackedCfnId = parsed;
    }
  }

  const rawChar = env.PRIMARY_CHAR_ID?.trim().toLowerCase();
  const primaryCharId = rawChar && rawChar.length > 0 ? rawChar : DEFAULT_MAIN_CHAR;

  return {
    trackedCfnId,
    primaryCharId,
  };
}
