export const ACTIVE_TABS = [
  "history",
  "overview",
  "trajectory",
  "matchups",
  "adaptation",
  "sides",
  "finishes",
  "stamina",
  "rivals",
] as const;

export type ActiveTab = (typeof ACTIVE_TABS)[number];

export interface DashboardUrlState {
  tab: ActiveTab;
  rivalCfnId: number | null;
}

const ACTIVE_TAB_SET = new Set<string>(ACTIVE_TABS);
const POSITIVE_INT_RE = /^[1-9]\d*$/;

/** Type guard for valid dashboard tab identifiers. */
export function isActiveTab(value: string | null): value is ActiveTab {
  return value !== null && ACTIVE_TAB_SET.has(value);
}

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

/** Parses `tab` and `rival` query parameters from `window.location.search`. */
export function parseDashboardUrlState(search: string): DashboardUrlState {
  const params = new URLSearchParams(search);
  const rawTab = params.get("tab");
  const tab: ActiveTab = isActiveTab(rawTab) ? rawTab : "history";
  const rivalCfnId = parsePositiveCfnId(params.get("rival"));
  return { tab, rivalCfnId };
}

/**
 * Serializes `tab` and `rival` into a relative URL while preserving unrelated query params
 * and hash fragments. Emits `?tab=history&rival=<cfnId>` when a rival is pinned.
 */
export function buildDashboardUrl(
  pathname: string,
  currentSearch: string,
  hash: string,
  state: DashboardUrlState,
): string {
  const params = new URLSearchParams(currentSearch);
  const validRival =
    state.rivalCfnId !== null && Number.isSafeInteger(state.rivalCfnId) && state.rivalCfnId > 0
      ? state.rivalCfnId
      : null;

  if (state.tab !== "history" || validRival !== null) {
    params.set("tab", state.tab);
  } else {
    params.delete("tab");
  }

  if (validRival !== null) {
    params.set("rival", String(validRival));
  } else {
    params.delete("rival");
  }

  const qs = params.toString();
  return `${pathname}${qs.length > 0 ? `?${qs}` : ""}${hash}`;
}
