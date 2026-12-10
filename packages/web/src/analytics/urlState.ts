export interface DashboardUrlState {
  rivalCfnId: number | null;
}

const POSITIVE_INT_RE = /^[1-9]\d*$/;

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

/** Parses `rival` query parameter from `window.location.search`. */
export function parseDashboardUrlState(search: string): DashboardUrlState {
  const params = new URLSearchParams(search);
  const rivalCfnId = parsePositiveCfnId(params.get("rival"));
  return { rivalCfnId };
}

/**
 * Serializes `rival` into a relative URL while preserving unrelated query params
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

  const qs = params.toString();
  return `${pathname}${qs.length > 0 ? `?${qs}` : ""}${hash}`;
}
