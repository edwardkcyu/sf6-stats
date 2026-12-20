import { localDayEpochBounds } from "@sf6-stats/shared/daily";
import type {
  DashboardFilters,
  GameHistoryQueryOptions,
  HealthResponse,
  HistoryResponse,
  PlayStatsResponse,
  TrajectoryResponse,
} from "../types";

/** Filter parameters accepted by Worker query builders (`phaseId: null` lets the Worker auto-resolve). */
export interface ApiFilterQuery extends Omit<DashboardFilters, "phaseId"> {
  phaseId: number | "all" | null;
}

/** Profile-wide filter parameters accepted by `GET /api/play-stats` (ignores `char` and `control`). */
export type PlayStatsFilterQuery = Pick<ApiFilterQuery, "phaseId" | "dateFrom" | "dateTo">;

export interface ApiRequestOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  timeZone?: string;
}

export interface ResolvedEpochBounds {
  fromTs: number | null;
  toTs: number | null;
  isEmptyIntersection: boolean;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function tryLocalDayBounds(
  rawDate: string | null | undefined,
  timeZone?: string,
): { fromTs: number; toTs: number } | null {
  if (!rawDate) {
    return null;
  }
  const trimmed = rawDate.trim();
  if (!ISO_DATE_RE.test(trimmed)) {
    return null;
  }
  try {
    const bounds = localDayEpochBounds(trimmed, timeZone);
    return {
      fromTs: Math.max(0, bounds.fromTs),
      toTs: Math.max(0, bounds.toTs),
    };
  } catch {
    return null;
  }
}

/**
 * Converts local `FilterBar` dates (`dateFrom`, `dateTo`) and an optional pinned local day
 * (`selectedDay`) into non-negative Unix epoch second bounds `[fromTs, toTs]`, intersecting
 * gracefully when both are active.
 */
export function resolveEpochDateBounds(
  dateFrom: string,
  dateTo: string,
  selectedDay?: string | null,
  timeZone?: string,
): ResolvedEpochBounds {
  const fromBounds = tryLocalDayBounds(dateFrom, timeZone);
  const toBounds = tryLocalDayBounds(dateTo, timeZone);
  const dayBounds = tryLocalDayBounds(selectedDay, timeZone);

  let fromTs: number | null = fromBounds ? fromBounds.fromTs : null;
  let toTs: number | null = toBounds ? toBounds.toTs : null;

  if (dayBounds) {
    fromTs = fromTs !== null ? Math.max(fromTs, dayBounds.fromTs) : dayBounds.fromTs;
    toTs = toTs !== null ? Math.min(toTs, dayBounds.toTs) : dayBounds.toTs;
  }

  if (fromTs !== null && toTs !== null && fromTs > toTs) {
    return {
      fromTs: 0,
      toTs: 0,
      isEmptyIntersection: true,
    };
  }

  return {
    fromTs,
    toTs,
    isEmptyIntersection: false,
  };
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

function appendCommonFilterParams(
  params: URLSearchParams,
  filters: ApiFilterQuery,
  selectedDay: string | null = null,
  timeZone?: string,
): void {
  if (filters.charId.trim().length > 0) {
    params.set("char", filters.charId.trim());
  }
  if (filters.phaseId !== null) {
    params.set("phase", String(filters.phaseId));
  }
  if (filters.oppControlType !== "all") {
    params.set("control", filters.oppControlType);
  }
  const { fromTs, toTs } = resolveEpochDateBounds(
    filters.dateFrom,
    filters.dateTo,
    selectedDay,
    timeZone,
  );
  if (fromTs !== null) {
    params.set("fromTs", String(fromTs));
  }
  if (toTs !== null) {
    params.set("toTs", String(toTs));
  }
}

/** Builds the `GET /api/trajectory` URL with common dashboard filters. */
export function buildTrajectoryUrl(
  filters: ApiFilterQuery,
  baseUrl?: string,
  timeZone?: string,
): string {
  const params = new URLSearchParams();
  appendCommonFilterParams(params, filters, null, timeZone);
  const qs = params.toString();
  const base = resolveApiBaseUrl(baseUrl);
  return `${base}/api/trajectory${qs.length > 0 ? `?${qs}` : ""}`;
}

/** Builds the `GET /api/history` URL with common filters, search, sort, and pagination. */
export function buildHistoryUrl(
  filters: ApiFilterQuery,
  options: GameHistoryQueryOptions,
  baseUrl?: string,
  timeZone?: string,
): string {
  const params = new URLSearchParams();
  appendCommonFilterParams(params, filters, options.selectedDay, timeZone);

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
  return fetchJson<TrajectoryResponse>(
    buildTrajectoryUrl(filters, options.baseUrl, options.timeZone),
    options,
  );
}

/** Builds the `GET /api/play-stats` URL with only `phase`, `fromTs`, and `toTs`. */
export function buildPlayStatsUrl(
  filters: PlayStatsFilterQuery,
  baseUrl?: string,
  timeZone?: string,
): string {
  const params = new URLSearchParams();
  if (filters.phaseId !== null) {
    params.set("phase", String(filters.phaseId));
  }
  const { fromTs, toTs } = resolveEpochDateBounds(filters.dateFrom, filters.dateTo, null, timeZone);
  if (fromTs !== null) {
    params.set("fromTs", String(fromTs));
  }
  if (toTs !== null) {
    params.set("toTs", String(toTs));
  }
  const qs = params.toString();
  const base = resolveApiBaseUrl(baseUrl);
  return `${base}/api/play-stats${qs.length > 0 ? `?${qs}` : ""}`;
}

/** Fetches paginated match history and rival summary from `GET /api/history`. */
export function fetchHistory(
  filters: ApiFilterQuery,
  query: GameHistoryQueryOptions,
  options: ApiRequestOptions = {},
): Promise<HistoryResponse> {
  return fetchJson<HistoryResponse>(
    buildHistoryUrl(filters, query, options.baseUrl, options.timeZone),
    options,
  );
}

/** Fetches profile-wide rolling 100-match Corner Pressure snapshots from `GET /api/play-stats`. */
export function fetchPlayStats(
  filters: PlayStatsFilterQuery,
  options: ApiRequestOptions = {},
): Promise<PlayStatsResponse> {
  return fetchJson<PlayStatsResponse>(
    buildPlayStatsUrl(filters, options.baseUrl, options.timeZone),
    options,
  );
}
