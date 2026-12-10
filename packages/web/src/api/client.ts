import type {
  DashboardFilters,
  GameHistoryQueryOptions,
  HealthResponse,
  HistoryResponse,
  TrajectoryResponse,
} from "../types";

/** Filter parameters accepted by Worker query builders (`phaseId: null` lets the Worker auto-resolve). */
export interface ApiFilterQuery extends Omit<DashboardFilters, "phaseId"> {
  phaseId: number | "all" | null;
}

export interface ApiRequestOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
}

/** Error thrown when a Worker `/api/*` request fails with a non-2xx HTTP status. */
export class ApiRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
  }
}

/** Resolves the API base URL, defaulting to same-origin (`""`). */
export function resolveApiBaseUrl(override?: string): string {
  const raw =
    override ??
    (typeof import.meta !== "undefined" ? import.meta.env?.VITE_API_BASE_URL : undefined) ??
    "";
  return raw.trim().replace(/\/+$/, "");
}

function appendCommonFilterParams(params: URLSearchParams, filters: ApiFilterQuery): void {
  if (filters.charId.trim().length > 0) {
    params.set("char", filters.charId.trim());
  }
  if (filters.phaseId !== null) {
    params.set("phase", String(filters.phaseId));
  }
  if (filters.patchVersion !== "all" && filters.patchVersion.trim().length > 0) {
    params.set("patch", filters.patchVersion.trim());
  }
  if (filters.oppControlType !== "all") {
    params.set("control", filters.oppControlType);
  }
  if (filters.dateFrom.trim().length > 0) {
    params.set("from", filters.dateFrom.trim());
  }
  if (filters.dateTo.trim().length > 0) {
    params.set("to", filters.dateTo.trim());
  }
}

/** Builds the `GET /api/trajectory` URL with common dashboard filters. */
export function buildTrajectoryUrl(filters: ApiFilterQuery, baseUrl?: string): string {
  const params = new URLSearchParams();
  appendCommonFilterParams(params, filters);
  const qs = params.toString();
  const base = resolveApiBaseUrl(baseUrl);
  return `${base}/api/trajectory${qs.length > 0 ? `?${qs}` : ""}`;
}

/** Builds the `GET /api/history` URL with common filters, search, sort, and pagination. */
export function buildHistoryUrl(
  filters: ApiFilterQuery,
  options: GameHistoryQueryOptions,
  baseUrl?: string,
): string {
  const params = new URLSearchParams();
  appendCommonFilterParams(params, filters);

  if (options.resultFilter !== "all") {
    params.set("result", options.resultFilter);
  }
  if (options.rivalCfnId !== null) {
    params.set("rival", String(options.rivalCfnId));
  }
  if (options.recurringOnly) {
    params.set("recurring", "true");
  }
  const trimmedSearch = options.searchQuery.trim();
  if (trimmedSearch.length > 0) {
    params.set("q", trimmedSearch);
  }

  params.set("sort", options.sortKey);
  params.set("dir", options.sortDirection);
  params.set("page", String(options.page));
  params.set("pageSize", String(options.pageSize));

  const qs = params.toString();
  const base = resolveApiBaseUrl(baseUrl);
  return `${base}/api/history?${qs}`;
}

async function fetchJson<T>(url: string, options: ApiRequestOptions = {}): Promise<T> {
  const fetchFn = options.fetchImpl ?? fetch;
  const response = await fetchFn(url, {
    method: "GET",
    headers: {
      Accept: "application/json",
    },
    signal: options.signal,
  });

  if (!response.ok) {
    let errorMessage = `Request failed (${response.status})`;
    try {
      const parsed = (await response.json()) as { error?: unknown };
      if (typeof parsed.error === "string" && parsed.error.trim().length > 0) {
        errorMessage = parsed.error;
      }
    } catch {
      // Non-JSON error response; keep status-based message
    }
    throw new ApiRequestError(errorMessage, response.status);
  }

  return (await response.json()) as T;
}

/** Fetches Worker health and latest sync metadata from `GET /api/health`. */
export function fetchHealth(options: ApiRequestOptions = {}): Promise<HealthResponse> {
  const base = resolveApiBaseUrl(options.baseUrl);
  return fetchJson<HealthResponse>(`${base}/api/health`, options);
}

/** Fetches KPIs, profile MR snapshot, and MR/LP points from `GET /api/trajectory`. */
export function fetchTrajectory(
  filters: ApiFilterQuery,
  options: ApiRequestOptions = {},
): Promise<TrajectoryResponse> {
  return fetchJson<TrajectoryResponse>(buildTrajectoryUrl(filters, options.baseUrl), options);
}

/** Fetches paginated match history and rival summary from `GET /api/history`. */
export function fetchHistory(
  filters: ApiFilterQuery,
  query: GameHistoryQueryOptions,
  options: ApiRequestOptions = {},
): Promise<HistoryResponse> {
  return fetchJson<HistoryResponse>(buildHistoryUrl(filters, query, options.baseUrl), options);
}
