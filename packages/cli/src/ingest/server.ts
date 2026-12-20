import type { Database } from "bun:sqlite";
import {
  DEFAULT_CFN_ID,
  DEFAULT_MAIN_CHAR,
  SF6_STATS_VERSION,
  type PhaseDefinition,
  type PlayerConfig,
} from "@sf6-stats/shared";
import {
  DEFAULT_ARCHIVE_DIR,
  DEFAULT_DB_PATH,
  DEFAULT_PHASES_CONFIG_PATH,
  DEFAULT_PRIVATE_NOTES_PATH,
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
import { reconstructDatabase } from "../engine";
import { NormalizationError } from "./normalize";
import {
  DEFAULT_OVERLAY_POLL_MS,
  MAX_OVERLAY_POLL_MS,
  MIN_OVERLAY_POLL_MS,
  getOverlaySnapshot,
  renderOverlayHtml,
  type OverlayTheme,
} from "./overlay";
import { IngestBatchError, ingestBucklerPayload } from "./pipeline";

/** Default loopback host for the local extension ingest server. */
export const DEFAULT_INGEST_HOST = "127.0.0.1" as const;

/** Default port for the local extension ingest server (`http://127.0.0.1:47654`). */
export const DEFAULT_INGEST_PORT = 47654 as const;

/** Maximum accepted HTTP request body size (5 MiB). */
export const MAX_INGEST_BODY_BYTES = 5 * 1024 * 1024;

const DEFAULT_PLAYER_CONFIG_PATH = Bun.fileURLToPath(
  new URL("../../../../config/player.json", import.meta.url),
);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const CHROME_EXTENSION_ORIGIN_PATTERN = /^chrome-extension:\/\/[a-p]{32}$/;

/** Returns true only when `host` is a local loopback address. */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/** Validates an HTTP `Origin` header against Buckler, Chrome MV3 extensions, and explicit overrides. */
export function isAllowedOrigin(origin: string, extraAllowedOrigins?: readonly string[]): boolean {
  if (origin === "https://www.streetfighter.com") {
    return true;
  }
  if (CHROME_EXTENSION_ORIGIN_PATTERN.test(origin)) {
    return true;
  }
  if (extraAllowedOrigins !== undefined && extraAllowedOrigins.includes(origin)) {
    return true;
  }
  return false;
}

function buildCorsHeaders(origin: string | null): Record<string, string> {
  if (origin === null) {
    return {};
  }
  return {
    "Access-Control-Allow-Origin": origin,
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Private-Network": "true",
  };
}

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

/** Options configuring `startIngestServer`. */
export interface IngestServerOptions {
  host?: string;
  port?: number;
  dbPath?: string;
  archiveDir?: string;
  phasesConfigPath?: string;
  phases?: readonly PhaseDefinition[];
  notesPath?: string;
  playerConfigPath?: string;
  trackedCfnId?: number;
  primaryCharId?: string;
  extraAllowedOrigins?: readonly string[];
}

/** In-process HTTP handler handle (usable without binding a TCP socket). */
export interface IngestHandlerHandle {
  host: string;
  port: number;
  url: string;
  fetch: (req: Request) => Promise<Response>;
  close: () => Promise<void>;
}

/** Running `Bun.serve()` ingest server handle. */
export interface IngestServerHandle {
  server: ReturnType<typeof Bun.serve>;
  host: string;
  port: number;
  url: string;
  stop: () => Promise<void>;
}

async function resolvePlayerIdentity(options: IngestServerOptions): Promise<{
  trackedCfnId: number;
  primaryCharId: string;
}> {
  if (options.trackedCfnId !== undefined && options.primaryCharId !== undefined) {
    return {
      trackedCfnId: options.trackedCfnId,
      primaryCharId: options.primaryCharId,
    };
  }

  const configPath = options.playerConfigPath ?? DEFAULT_PLAYER_CONFIG_PATH;
  const file = Bun.file(configPath);
  if (await file.exists()) {
    const parsed = (await file.json()) as Partial<PlayerConfig>;
    return {
      trackedCfnId: options.trackedCfnId ?? parsed.cfnId ?? DEFAULT_CFN_ID,
      primaryCharId: options.primaryCharId ?? parsed.mainChar ?? DEFAULT_MAIN_CHAR,
    };
  }

  return {
    trackedCfnId: options.trackedCfnId ?? DEFAULT_CFN_ID,
    primaryCharId: options.primaryCharId ?? DEFAULT_MAIN_CHAR,
  };
}

async function readJsonBodyWithLimit(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return {
      ok: false,
      status: 415,
      error: "Content-Type must be application/json",
    };
  }

  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return {
        ok: false,
        status: 413,
        error: `Request body exceeds maximum size of ${maxBytes} bytes`,
      };
    }
  }

  const buffer = await req.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    return {
      ok: false,
      status: 413,
      error: `Request body exceeds maximum size of ${maxBytes} bytes`,
    };
  }

  const text = new TextDecoder("utf-8").decode(buffer);
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return {
      ok: false,
      status: 400,
      error: "Malformed JSON request body",
    };
  }
}

async function initIngestHandler(options: IngestServerOptions = {}): Promise<{
  host: string;
  formattedHost: string;
  port: number;
  setPort: (nextPort: number) => void;
  fetch: (req: Request) => Promise<Response>;
  close: () => Promise<void>;
}> {
  const host = options.host ?? DEFAULT_INGEST_HOST;
  const port = options.port ?? DEFAULT_INGEST_PORT;

  if (!isLoopbackHost(host)) {
    throw new Error(
      `Refusing to bind ingest server to non-loopback host "${host}". Use 127.0.0.1, ::1, or localhost.`,
    );
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`Invalid port: ${port}`);
  }

  const dbPath = options.dbPath ?? DEFAULT_DB_PATH;
  const archiveDir = options.archiveDir ?? DEFAULT_ARCHIVE_DIR;
  const notesPath = options.notesPath ?? DEFAULT_PRIVATE_NOTES_PATH;
  const phasesConfigPath = options.phasesConfigPath ?? DEFAULT_PHASES_CONFIG_PATH;

  const [{ trackedCfnId, primaryCharId }, phases] = await Promise.all([
    resolvePlayerIdentity(options),
    options.phases ? Promise.resolve(options.phases) : loadPhaseDefinitions(phasesConfigPath),
  ]);

  const db: Database = openDatabase({ path: dbPath });
  let pendingWrite: Promise<void> = Promise.resolve();
  let closed = false;

  const enqueueWrite = <T>(task: () => Promise<T>): Promise<T> => {
    const run = pendingWrite.then(task);
    pendingWrite = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  let knownArchiveIds = new Set<string>();
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    seedPhases(db, phases);

    const archiveFiles = await listArchiveFiles(archiveDir);
    for (const filePath of archiveFiles) {
      for (const id of await readArchiveReplayIds(filePath)) {
        knownArchiveIds.add(id);
      }
    }

    // Hydrate cold DB once on startup if archive/*.jsonl or rating_snapshots.jsonl exists.
    if (getKnownReplayIds(db).size === 0) {
      const hasSnapshotArchive = await Bun.file(getRatingSnapshotsPath(archiveDir)).exists();
      if (archiveFiles.length > 0 || hasSnapshotArchive) {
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
          });
          applyPrivateNotesToDatabase(db, privateNotes);
        }
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }

  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  let serverPort = port;

  const parseOverlayQuery = (
    url: URL,
    includeRenderOptions: boolean,
  ):
    | {
        ok: true;
        charId: string;
        phaseId?: number;
        pollMs: number;
        theme: OverlayTheme;
      }
    | { ok: false; error: string } => {
    const rawChar = url.searchParams.get("char");
    const charId = rawChar !== null && rawChar.trim().length > 0 ? rawChar.trim() : primaryCharId;

    const rawPhase = url.searchParams.get("phase");
    let phaseId: number | undefined;
    if (rawPhase !== null) {
      if (rawPhase.trim().length === 0) {
        return { ok: false, error: "Query parameter 'phase' must be a non-negative integer" };
      }
      const parsedPhase = Number(rawPhase);
      if (!Number.isInteger(parsedPhase) || parsedPhase < 0) {
        return { ok: false, error: "Query parameter 'phase' must be a non-negative integer" };
      }
      phaseId = parsedPhase;
    }

    let pollMs = DEFAULT_OVERLAY_POLL_MS;
    let theme: OverlayTheme = "dark";
    if (includeRenderOptions) {
      const rawPoll = url.searchParams.get("poll");
      if (rawPoll !== null) {
        if (rawPoll.trim().length === 0) {
          return {
            ok: false,
            error: `Query parameter 'poll' must be an integer between ${MIN_OVERLAY_POLL_MS} and ${MAX_OVERLAY_POLL_MS}`,
          };
        }
        const parsedPoll = Number(rawPoll);
        if (
          !Number.isInteger(parsedPoll) ||
          parsedPoll < MIN_OVERLAY_POLL_MS ||
          parsedPoll > MAX_OVERLAY_POLL_MS
        ) {
          return {
            ok: false,
            error: `Query parameter 'poll' must be an integer between ${MIN_OVERLAY_POLL_MS} and ${MAX_OVERLAY_POLL_MS}`,
          };
        }
        pollMs = parsedPoll;
      }

      const rawTheme = url.searchParams.get("theme");
      if (rawTheme !== null) {
        const normalizedTheme = rawTheme.trim().toLowerCase();
        if (normalizedTheme !== "dark" && normalizedTheme !== "transparent") {
          return { ok: false, error: "Query parameter 'theme' must be 'dark' or 'transparent'" };
        }
        theme = normalizedTheme;
      }
    }

    return { ok: true, charId, phaseId, pollMs, theme };
  };

  const fetchHandler = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const method = req.method.toUpperCase();
    const isOverlayRoute = pathname === "/overlay" || pathname === "/overlay/data";
    const selfOrigin = `http://${formattedHost}:${serverPort}`;

    const origin = req.headers.get("origin");
    if (origin !== null) {
      const allowed =
        isAllowedOrigin(origin, options.extraAllowedOrigins) ||
        (isOverlayRoute && origin === selfOrigin);
      if (!allowed) {
        return jsonResponse({ error: "Origin not allowed" }, 403);
      }
    }

    const corsHeaders = buildCorsHeaders(origin);

    if (
      pathname !== "/health" &&
      pathname !== "/known-replays" &&
      pathname !== "/ingest" &&
      !isOverlayRoute
    ) {
      return jsonResponse({ error: "Not found" }, 404, corsHeaders);
    }

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (pathname === "/overlay") {
      if (method !== "GET") {
        return jsonResponse({ error: "Method not allowed" }, 405, {
          ...corsHeaders,
          Allow: "GET, OPTIONS",
        });
      }

      const parsedQuery = parseOverlayQuery(url, true);
      if (!parsedQuery.ok) {
        return jsonResponse({ error: parsedQuery.error }, 400, corsHeaders);
      }

      const dataParams = new URLSearchParams();
      dataParams.set("char", parsedQuery.charId);
      if (parsedQuery.phaseId !== undefined) {
        dataParams.set("phase", String(parsedQuery.phaseId));
      }

      const snapshot = getOverlaySnapshot(db, {
        charId: parsedQuery.charId,
        phaseId: parsedQuery.phaseId,
      });
      const rendered = renderOverlayHtml(snapshot, {
        pollMs: parsedQuery.pollMs,
        theme: parsedQuery.theme,
        dataEndpoint: `/overlay/data?${dataParams.toString()}`,
      });

      return new Response(rendered.html, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": rendered.csp,
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
          "Referrer-Policy": "no-referrer",
          "Cross-Origin-Resource-Policy": "same-origin",
          "Cache-Control": "no-store",
          ...corsHeaders,
        },
      });
    }

    if (pathname === "/overlay/data") {
      if (method !== "GET") {
        return jsonResponse({ error: "Method not allowed" }, 405, {
          ...corsHeaders,
          Allow: "GET, OPTIONS",
        });
      }

      const parsedQuery = parseOverlayQuery(url, false);
      if (!parsedQuery.ok) {
        return jsonResponse({ error: parsedQuery.error }, 400, corsHeaders);
      }

      const snapshot = getOverlaySnapshot(db, {
        charId: parsedQuery.charId,
        phaseId: parsedQuery.phaseId,
      });
      return jsonResponse(snapshot, 200, {
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Cache-Control": "no-store",
        ...corsHeaders,
      });
    }

    if (pathname === "/health") {
      if (method !== "GET") {
        return jsonResponse({ error: "Method not allowed" }, 405, {
          ...corsHeaders,
          Allow: "GET, OPTIONS",
        });
      }

      const row = db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM matches").get();
      return jsonResponse(
        {
          status: "ok",
          service: "sf6-stats-ingest",
          version: SF6_STATS_VERSION,
          cfnId: trackedCfnId,
          mainChar: primaryCharId,
          knownMatchesCount: row?.c ?? 0,
        },
        200,
        corsHeaders,
      );
    }

    if (pathname === "/known-replays") {
      if (method !== "GET") {
        return jsonResponse({ error: "Method not allowed" }, 405, {
          ...corsHeaders,
          Allow: "GET, OPTIONS",
        });
      }

      const rawLimit = url.searchParams.get("limit");
      let limit: number | null = null;
      if (rawLimit !== null) {
        const parsedLimit = Number(rawLimit);
        if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
          return jsonResponse(
            { error: "Query parameter 'limit' must be a positive integer" },
            400,
            corsHeaders,
          );
        }
        limit = parsedLimit;
      }

      const totalCount =
        db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM matches").get()?.c ?? 0;
      const rows =
        limit !== null
          ? db
              .query<{ replay_id: string }, [number]>(
                "SELECT replay_id FROM matches ORDER BY played_at DESC, replay_id DESC LIMIT ?1",
              )
              .all(limit)
          : db
              .query<{ replay_id: string }, []>(
                "SELECT replay_id FROM matches ORDER BY played_at DESC, replay_id DESC",
              )
              .all();

      return jsonResponse(
        {
          count: totalCount,
          replayIds: rows.map((row) => row.replay_id),
        },
        200,
        corsHeaders,
      );
    }

    // pathname === "/ingest"
    if (method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405, {
        ...corsHeaders,
        Allow: "POST, OPTIONS",
      });
    }

    const bodyResult = await readJsonBodyWithLimit(req, MAX_INGEST_BODY_BYTES);
    if (!bodyResult.ok) {
      return jsonResponse({ error: bodyResult.error }, bodyResult.status, corsHeaders);
    }

    try {
      const result = await enqueueWrite(async () => {
        try {
          return await ingestBucklerPayload(bodyResult.value, {
            db,
            phases,
            archiveDir,
            notesPath,
            trackedCfnId,
            primaryCharId,
            rawSource: "buckler-ext",
            knownArchiveIds,
          });
        } catch (ingestError) {
          // Rebuild archive cache on failure in case of partial phase write.
          const refreshed = new Set<string>();
          for (const filePath of await listArchiveFiles(archiveDir)) {
            for (const id of await readArchiveReplayIds(filePath)) {
              refreshed.add(id);
            }
          }
          knownArchiveIds = refreshed;
          throw ingestError;
        }
      });
      return jsonResponse({ status: "ok", ...result }, 200, corsHeaders);
    } catch (error) {
      if (error instanceof IngestBatchError) {
        return jsonResponse({ error: error.message, details: error.errors }, 400, corsHeaders);
      }
      if (error instanceof NormalizationError) {
        return jsonResponse({ error: error.message, code: error.code }, 400, corsHeaders);
      }
      return jsonResponse(
        { error: error instanceof Error ? error.message : String(error) },
        500,
        corsHeaders,
      );
    }
  };

  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    await pendingWrite;
    db.close();
  };

  return {
    host,
    formattedHost,
    port,
    setPort: (nextPort: number) => {
      serverPort = nextPort;
    },
    fetch: fetchHandler,
    close,
  };
}

/**
 * Creates an in-process HTTP handler for the local ingest & overlay endpoints without
 * binding a TCP socket (ideal for sandbox-safe unit tests).
 */
export async function createIngestHandler(
  options: IngestServerOptions = {},
): Promise<IngestHandlerHandle> {
  const { host, formattedHost, port, fetch, close } = await initIngestHandler(options);
  return {
    host,
    port,
    url: `http://${formattedHost}:${port}`,
    fetch,
    close,
  };
}

/**
 * Starts the local loopback `Bun.serve()` ingestion server exposing:
 * - `GET /health`
 * - `GET /known-replays`
 * - `POST /ingest`
 * - `GET /overlay` & `GET /overlay/data`
 */
export async function startIngestServer(
  options: IngestServerOptions = {},
): Promise<IngestServerHandle> {
  const { host, formattedHost, port, setPort, fetch, close } = await initIngestHandler(options);

  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      hostname: host,
      port,
      fetch,
    });
  } catch (error) {
    await close();
    throw error;
  }

  const boundPort = server.port ?? port;
  setPort(boundPort);
  const serverUrl = `http://${formattedHost}:${boundPort}`;
  let stopped = false;

  const stop = async (): Promise<void> => {
    if (stopped) {
      return;
    }
    stopped = true;
    await server.stop(true);
    await close();
  };

  return {
    server,
    host,
    port: boundPort,
    url: serverUrl,
    stop,
  };
}

/**
 * CLI handler for `bun run sf6 listen [--port <n>] [--host <loopback>] [--db <path>]
 * [--archive <dir>] [--phases <path>] [--notes <path>]`.
 */
export async function runListenCommand(args: readonly string[]): Promise<number> {
  const options: IngestServerOptions = {};

  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const value = args[i + 1];
    switch (flag) {
      case "--port": {
        if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
          console.error("Missing or invalid value for --port");
          return 1;
        }
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          console.error(`Invalid port: ${value}`);
          return 1;
        }
        options.port = parsed;
        i += 1;
        break;
      }
      case "--host":
        if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
          console.error("Missing or invalid value for --host");
          return 1;
        }
        options.host = value;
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
      default:
        console.error(`Unknown flag for listen: ${flag}`);
        return 1;
    }
  }

  try {
    const handle = await startIngestServer(options);
    console.log(`Listening on ${handle.url}`);
    console.log(
      `Endpoints: GET /health | GET /known-replays | POST /ingest | GET /overlay | GET /overlay/data`,
    );

    await new Promise<void>((resolve) => {
      const shutdown = (): void => {
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        void handle.stop().finally(resolve);
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    });
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
