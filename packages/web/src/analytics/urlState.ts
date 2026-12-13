export interface DashboardUrlState {
  rivalCfnId: number | null;
  selectedDay: string | null;
}

const POSITIVE_INT_RE = /^[1-9]\d*$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Parses a positive safe integer CFN ID from a raw query string value. */
export function parsePositiveCfnId(raw: string | null): number | null {
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (!POSITIVE_INT_RE.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Parses and validates a strict `YYYY-MM-DD` calendar date from a raw query string value. */
export function parseIsoCalendarDate(raw: string | null): string | null {
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  const match = ISO_DATE_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) {
    return null;
  }
  return trimmed;
}

/** Parses `rival` and `day` query parameters from `window.location.search`. */
export function parseDashboardUrlState(search: string): DashboardUrlState {
  const params = new URLSearchParams(search);
  const rivalCfnId = parsePositiveCfnId(params.get("rival"));
  const selectedDay = parseIsoCalendarDate(params.get("day"));
  return { rivalCfnId, selectedDay };
}

/**
 * Serializes `rival` and `day` into a relative URL while preserving unrelated query params
 * and hash fragments, and removing any legacy `tab` query parameter.
 */
export function buildDashboardUrl(
  pathname: string,
  currentSearch: string,
  hash: string,
  state: DashboardUrlState,
): string {
  const params = new URLSearchParams(currentSearch);
  params.delete("tab");

  const validRival =
    state.rivalCfnId !== null && Number.isSafeInteger(state.rivalCfnId) && state.rivalCfnId > 0
      ? state.rivalCfnId
      : null;

  if (validRival !== null) {
    params.set("rival", String(validRival));
  } else {
    params.delete("rival");
  }

  const validDay = parseIsoCalendarDate(state.selectedDay);
  if (validDay !== null) {
    params.set("day", validDay);
  } else {
    params.delete("day");
  }

  const qs = params.toString();
  return `${pathname}${qs.length > 0 ? `?${qs}` : ""}${hash}`;
}
