import { NormalizationError } from "@sf6-stats/shared";
import { evaluateCors, verifyBearerAuth } from "./auth";
import { resolveWorkerConfig, type ExecutionContextLike, type WorkerEnv } from "./env";
import { IngestValidationError, ingestIntoD1, readJsonBodyWithLimit } from "./ingest";
import { loadPhases } from "./phases";
import {
  QueryParamError,
  handleExportJsonl,
  handleHealth,
  handleHistory,
  handleKnownReplays,
  handlePlayStats,
  handleTrajectory,
} from "./queries";

const AUTH_API_PATHS = new Set(["/api/known-replays", "/api/ingest", "/api/export.jsonl"]);
const PUBLIC_BROWSER_CACHE_CONTROL = "public, max-age=0, must-revalidate";
const PUBLIC_CDN_CACHE_CONTROL = "public, max-age=3600";
const READ_CACHE_TAG = "sf6-read";

type IngestPurgeMode = "auto" | "skip" | "force";

function publicReadHeaders(
  endpointTag: string,
  corsHeaders: Record<string, string>,
): Record<string, string> {
  return {
    ...corsHeaders,
    "Cache-Control": PUBLIC_BROWSER_CACHE_CONTROL,
    "CDN-Cache-Control": PUBLIC_CDN_CACHE_CONTROL,
    "Cache-Tag": `${READ_CACHE_TAG}, ${endpointTag}`,
    Vary: "Origin",
  };
}

function parseIngestPurgeMode(url: URL): IngestPurgeMode {
  const raw = url.searchParams.get("purge");
  if (raw === null || raw.trim().length === 0) {
    return "auto";
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true") {
    return "auto";
  }
  if (normalized === "false") {
    return "skip";
  }
  if (normalized === "force") {
    return "force";
  }
  throw new QueryParamError("Query parameter 'purge' must be 'true', 'false', or 'force'");
}

function logEvent(
  level: "info" | "warn" | "error",
  event: string,
  fields: Record<string, unknown>,
): void {
  const payload = JSON.stringify({ event, ...fields });
  if (level === "error") {
    console.error(payload);
  } else if (level === "warn") {
    console.warn(payload);
  } else {
    console.log(payload);
  }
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
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function methodNotAllowed(allowed: string, corsHeaders: Record<string, string>): Response {
  return jsonResponse({ error: "Method not allowed" }, 405, {
    ...corsHeaders,
    Allow: allowed,
  });
}

/** Main Cloudflare Worker HTTP request handler (API routes + Static Assets fallback). */
export async function handleWorkerRequest(
  request: Request,
  env: WorkerEnv,
  ctx?: ExecutionContextLike,
): Promise<Response> {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const method = request.method.toUpperCase();

  if (!pathname.startsWith("/api/")) {
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return jsonResponse({ error: "Not found" }, 404);
  }

  const startedAt = Date.now();
  const isAuthEndpoint = AUTH_API_PATHS.has(pathname);
  const cors = evaluateCors(request, env, isAuthEndpoint);
  if (!cors.allowed) {
    logEvent("warn", "api.cors_rejected", { method, path: pathname, status: 403 });
    return jsonResponse({ error: "Origin not allowed" }, 403);
  }

  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...cors.headers,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    });
  }

  const config = resolveWorkerConfig(env);

  try {
    if (pathname === "/api/health") {
      if (method !== "GET") {
        return methodNotAllowed("GET, OPTIONS", cors.headers);
      }
      const health = await handleHealth(env.DB, config);
      return jsonResponse(health, 200, publicReadHeaders("sf6-health", cors.headers));
    }

    if (pathname === "/api/trajectory") {
      if (method !== "GET") {
        return methodNotAllowed("GET, OPTIONS", cors.headers);
      }
      const trajectory = await handleTrajectory(env.DB, url, config);
      return jsonResponse(trajectory, 200, publicReadHeaders("sf6-trajectory", cors.headers));
    }

    if (pathname === "/api/history") {
      if (method !== "GET") {
        return methodNotAllowed("GET, OPTIONS", cors.headers);
      }
      const history = await handleHistory(env.DB, url, config);
      return jsonResponse(history, 200, publicReadHeaders("sf6-history", cors.headers));
    }

    if (pathname === "/api/play-stats") {
      if (method !== "GET") {
        return methodNotAllowed("GET, OPTIONS", cors.headers);
      }
      const playStats = await handlePlayStats(env.DB, url, config);
      return jsonResponse(playStats, 200, publicReadHeaders("sf6-play-stats", cors.headers));
    }

    if (pathname === "/api/known-replays") {
      if (method !== "GET") {
        return methodNotAllowed("GET, OPTIONS", cors.headers);
      }
      const auth = verifyBearerAuth(request, env);
      if (!auth.ok) {
        logEvent("warn", "api.auth_failed", {
          method,
          path: pathname,
          status: auth.status,
          reason: auth.error,
        });
        return jsonResponse({ error: auth.error }, auth.status, cors.headers);
      }
      const known = await handleKnownReplays(env.DB, url);
      return jsonResponse(known, 200, cors.headers);
    }

    if (pathname === "/api/ingest") {
      if (method !== "POST") {
        return methodNotAllowed("POST, OPTIONS", cors.headers);
      }
      const auth = verifyBearerAuth(request, env);
      if (!auth.ok) {
        logEvent("warn", "api.auth_failed", {
          method,
          path: pathname,
          status: auth.status,
          reason: auth.error,
        });
        return jsonResponse({ error: auth.error }, auth.status, cors.headers);
      }

      const purgeMode = parseIngestPurgeMode(url);

      const bodyResult = await readJsonBodyWithLimit(request);
      if (!bodyResult.ok) {
        logEvent("warn", "api.client_error", {
          method,
          path: pathname,
          status: bodyResult.status,
          durationMs: Date.now() - startedAt,
          errorType: "BodyValidationError",
        });
        return jsonResponse({ error: bodyResult.error }, bodyResult.status, cors.headers);
      }

      const phases = await loadPhases(env.DB);
      const result = await ingestIntoD1(env.DB, bodyResult.value, {
        phases,
        trackedCfnId: config.trackedCfnId,
        primaryCharId: config.primaryCharId,
      });

      const hasMutations =
        result.insertedCount > 0 ||
        result.snapshotsInserted > 0 ||
        result.battleStatsSnapshotsInserted > 0;
      const shouldPurge = purgeMode === "force" || (purgeMode === "auto" && hasMutations);
      let cachePurged = false;
      if (shouldPurge && ctx?.cache) {
        try {
          const purgeResult = await ctx.cache.purge({ tags: [READ_CACHE_TAG] });
          if (purgeResult.success) {
            cachePurged = true;
          } else {
            logEvent("warn", "api.cache_purge_failed", {
              method,
              path: pathname,
              tags: [READ_CACHE_TAG],
              errors: purgeResult.errors,
            });
          }
        } catch (purgeError) {
          logEvent("warn", "api.cache_purge_failed", {
            method,
            path: pathname,
            tags: [READ_CACHE_TAG],
            errorName: purgeError instanceof Error ? purgeError.name : "UnknownError",
            errorMessage: purgeError instanceof Error ? purgeError.message : String(purgeError),
          });
        }
      }

      logEvent("info", "api.ingest", {
        method,
        path: pathname,
        status: 200,
        durationMs: Date.now() - startedAt,
        receivedCount: result.receivedCount,
        insertedCount: result.insertedCount,
        duplicateCount: result.duplicateCount,
        snapshotsReceived: result.snapshotsReceived,
        snapshotsInserted: result.snapshotsInserted,
        battleStatsSnapshotsReceived: result.battleStatsSnapshotsReceived,
        battleStatsSnapshotsInserted: result.battleStatsSnapshotsInserted,
        tailSettlementsCount: result.tailSettlements.length,
        cachePurged,
      });
      return jsonResponse(result, 200, cors.headers);
    }

    if (pathname === "/api/export.jsonl") {
      if (method !== "GET") {
        return methodNotAllowed("GET, OPTIONS", cors.headers);
      }
      const auth = verifyBearerAuth(request, env);
      if (!auth.ok) {
        logEvent("warn", "api.auth_failed", {
          method,
          path: pathname,
          status: auth.status,
          reason: auth.error,
        });
        return jsonResponse({ error: auth.error }, auth.status, cors.headers);
      }
      const stream = handleExportJsonl(env.DB, url);
      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
          ...cors.headers,
        },
      });
    }

    return jsonResponse({ error: "Not found" }, 404, cors.headers);
  } catch (error) {
    if (error instanceof QueryParamError) {
      logEvent("warn", "api.client_error", {
        method,
        path: pathname,
        status: 400,
        durationMs: Date.now() - startedAt,
        errorType: error.name,
      });
      return jsonResponse({ error: error.message }, 400, cors.headers);
    }
    if (error instanceof IngestValidationError) {
      logEvent("warn", "api.client_error", {
        method,
        path: pathname,
        status: 400,
        durationMs: Date.now() - startedAt,
        errorType: error.name,
      });
      return jsonResponse({ error: error.message, details: error.details }, 400, cors.headers);
    }
    if (error instanceof NormalizationError) {
      logEvent("warn", "api.client_error", {
        method,
        path: pathname,
        status: 400,
        durationMs: Date.now() - startedAt,
        errorType: error.name,
      });
      return jsonResponse({ error: error.message, code: error.code }, 400, cors.headers);
    }
    logEvent("error", "api.unhandled_error", {
      method,
      path: pathname,
      status: 500,
      durationMs: Date.now() - startedAt,
      errorName: error instanceof Error ? error.name : "UnknownError",
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return jsonResponse({ error: "Internal server error" }, 500, cors.headers);
  }
}

export default {
  fetch: handleWorkerRequest,
};
