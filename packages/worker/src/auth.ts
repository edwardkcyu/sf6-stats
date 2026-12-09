import type { WorkerEnv } from "./env";

const CHROME_EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/([a-p]{32})$/;
const BEARER_PREFIX = "Bearer ";

/** Constant-time UTF-8 string comparison using Web Standard `TextEncoder`. */
export function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;

  for (let i = 0; i < maxLen; i += 1) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

export type BearerAuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 503; error: string };

/** Verifies `Authorization: Bearer <INGEST_TOKEN>` on protected Worker endpoints. */
export function verifyBearerAuth(request: Request, env: WorkerEnv): BearerAuthResult {
  const expectedToken = env.INGEST_TOKEN?.trim();
  if (!expectedToken) {
    return {
      ok: false,
      status: 503,
      error: "INGEST_TOKEN is not configured on this Worker",
    };
  }

  const authHeader = request.headers.get("authorization");
  if (!authHeader || !authHeader.startsWith(BEARER_PREFIX)) {
    return {
      ok: false,
      status: 401,
      error: "Missing or malformed Authorization Bearer token",
    };
  }

  const providedToken = authHeader.slice(BEARER_PREFIX.length).trim();
  if (providedToken.length === 0 || !timingSafeEqual(providedToken, expectedToken)) {
    return {
      ok: false,
      status: 401,
      error: "Invalid Bearer token",
    };
  }

  return { ok: true };
}

/** Checks whether `origin` is a valid Chrome MV3 extension origin (and in `allowedExtensionIds` if set). */
export function isAllowedExtensionOrigin(origin: string, allowedExtensionIds?: string): boolean {
  const match = CHROME_EXTENSION_ORIGIN_RE.exec(origin);
  if (!match || !match[1]) {
    return false;
  }

  const rawAllowlist = allowedExtensionIds?.trim();
  if (!rawAllowlist) {
    return true;
  }

  const allowedSet = new Set(
    rawAllowlist
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0),
  );

  if (allowedSet.size === 0) {
    return true;
  }

  return allowedSet.has(match[1]);
}

export type CorsEvaluation =
  | { allowed: true; headers: Record<string, string> }
  | { allowed: false; headers: Record<string, string> };

/**
 * Evaluates CORS for Worker API routes:
 * - Same-origin requests are always allowed.
 * - Authenticated endpoints (`/api/known-replays`, `/api/ingest`, `/api/export.jsonl`) and
 *   `OPTIONS` preflights reject untrusted `Origin` headers with `403`.
 * - Allowed `chrome-extension://<id>` origins receive explicit CORS headers.
 */
export function evaluateCors(
  request: Request,
  env: WorkerEnv,
  isAuthEndpoint: boolean,
): CorsEvaluation {
  const origin = request.headers.get("origin");
  if (origin === null) {
    return { allowed: true, headers: {} };
  }

  const requestUrl = new URL(request.url);
  if (origin === requestUrl.origin) {
    return { allowed: true, headers: {} };
  }

  if (isAllowedExtensionOrigin(origin, env.ALLOWED_EXTENSION_IDS)) {
    return {
      allowed: true,
      headers: {
        "Access-Control-Allow-Origin": origin,
        Vary: "Origin",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
      },
    };
  }

  if (isAuthEndpoint || request.method.toUpperCase() === "OPTIONS") {
    return { allowed: false, headers: {} };
  }

  return { allowed: true, headers: {} };
}
