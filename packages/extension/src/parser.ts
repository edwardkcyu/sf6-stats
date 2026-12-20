import {
  DEFAULT_CFN_ID,
  LEGEND_MAX_RANKING,
  MAX_RANK_CODE,
  MIN_RANK_CODE,
  isSyntheticBucklerCharacterId,
  resolveCharacterSlug,
  resolveMasterRankCode,
} from "@sf6-stats/shared/constants";
import { estimatedMrDelta } from "@sf6-stats/shared/elo";
import { parseRawBucklerBattleStats, type BattleStatsPayload } from "@sf6-stats/shared/playStats";

export const BUCKLER_ORIGIN = "https://www.streetfighter.com" as const;
export const BUCKLER_BASE_PATH = "/6/buckler" as const;
export const DEFAULT_LOCALE = "en" as const;
export const DEFAULT_SERVER_URL = "http://127.0.0.1:47654" as const;
export const DEFAULT_MAX_PAGES = 10 as const;
export const DEFAULT_DELAY_MS = 2500 as const;
export const DEFAULT_JITTER_MS = 500 as const;
export const DEFAULT_KNOWN_REPLAYS_LIMIT = 200 as const;

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** Minimal Buckler raw match shape inspected by the extension without pulling Zod into the browser bundle. */
export interface BucklerRawMatchLike {
  replay_id: string;
  uploaded_at?: number;
  replay_battle_type?: number;
  player1_info?: {
    player?: { short_id?: number; fighter_id?: string };
    character_id?: number;
    character_tool_name?: string | null;
    master_rating?: number;
    league_point?: number;
    round_results?: number[];
  };
  player2_info?: {
    player?: { short_id?: number; fighter_id?: string };
    character_id?: number;
    character_tool_name?: string | null;
    master_rating?: number;
    league_point?: number;
    round_results?: number[];
  };
  [key: string]: unknown;
}

/** Parsed Buckler profile/battlelog URL metadata. */
export interface ParsedBucklerUrl {
  locale: string;
  cfnId: number;
  isBattlelogRank: boolean;
  isPlayPage: boolean;
  page: number | null;
}

/** Minimal `league_info` shape inside Buckler `/play.json` `character_league_infos`. */
export interface PlayLeagueInfoLike {
  league_point: number;
  league_rank: number;
  master_league?: number;
  master_rating: number;
  master_rating_ranking?: number;
}

/** Minimal character entry inside Buckler `/play.json` `character_league_infos`. */
export interface PlayCharacterLeagueLike {
  character_id: number;
  character_tool_name?: string | null;
  character_name?: string | null;
  is_played?: boolean;
  league_info: PlayLeagueInfoLike;
}

/** Normalized `playSnapshot` payload matching `@sf6-stats/shared` `PlaySnapshotPayloadSchema`. */
export interface PlaySnapshotPayloadLike {
  capturedAt: string;
  cfnId?: number;
  seasonId?: number | null;
  characters: PlayCharacterLeagueLike[];
  battleStats?: BattleStatsPayload;
}

/** Parsed Buckler `/play.json` response with normalized snapshot and filter counts. */
export interface ParsedPlayPage {
  snapshot: PlaySnapshotPayloadLike;
  favoriteMr: number | null;
  skippedUnranked: number;
  skippedSynthetic: number;
}

/** Extracted `__NEXT_DATA__` metadata from an active Buckler battlelog tab. */
export interface BucklerNextDataContext {
  buildId: string;
  locale: string | null;
  cfnId: number | null;
  currentPage: number | null;
  totalPages: number | null;
  profileCurrentMr: number | null;
  initialReplayList: BucklerRawMatchLike[] | null;
}

/** Parsed battlelog page response returned by `_next/data/.../battlelog/rank.json`. */
export interface ParsedBattlelogPage {
  matches: BucklerRawMatchLike[];
  currentPage: number | null;
  totalPages: number | null;
}

/** Heuristic MR calibration report comparing captured snapshots against profile header MR and win/loss direction. */
export interface MrCalibrationReport {
  inferredTiming: "post-match" | "pre-match" | "inconclusive";
  newestReplayId: string | null;
  newestMatchMr: number | null;
  profileCurrentMr: number | null;
  headerMatchesNewest: boolean | null;
  transitionsChecked: number;
  postMatchConsistent: number;
  preMatchConsistent: number;
  notes: string[];
}

/** Returns true when `url` is a `https://www.streetfighter.com/6/buckler/...` page. */
export function isBucklerUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.origin === BUCKLER_ORIGIN &&
      (parsed.pathname === BUCKLER_BASE_PATH || parsed.pathname.startsWith(`${BUCKLER_BASE_PATH}/`))
    );
  } catch {
    return false;
  }
}

/**
 * Validates that `url` points specifically to Buckler's Next.js `_next/data` JSON route
 * on `https://www.streetfighter.com/6/buckler/_next/data/...` before content-script `fetch()`.
 */
export function isBucklerDataUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.origin === BUCKLER_ORIGIN &&
      parsed.pathname.startsWith(`${BUCKLER_BASE_PATH}/_next/data/`) &&
      parsed.pathname.endsWith(".json")
    );
  } catch {
    return false;
  }
}

/** Validates that `serverUrl` targets local loopback HTTP (`127.0.0.1`, `localhost`, or `[::1]`). */
export function isLoopbackServerUrl(serverUrl: string): boolean {
  try {
    const parsed = new URL(serverUrl);
    if (parsed.protocol !== "http:") {
      return false;
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return false;
    }
    return LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Validates that `serverUrl` is a remote HTTPS origin without embedded credentials, query, or hash. */
export function isRemoteHttpsServerUrl(serverUrl: string): boolean {
  try {
    const parsed = new URL(serverUrl);
    if (parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.hostname.trim().length === 0) {
      return false;
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Validates that `serverUrl` is either a local loopback HTTP URL or a remote HTTPS URL. */
export function isAllowedServerUrl(serverUrl: string): boolean {
  return isLoopbackServerUrl(serverUrl) || isRemoteHttpsServerUrl(serverUrl);
}

/** Normalizes an allowed ingest server URL by stripping trailing slashes. */
export function normalizeServerUrl(serverUrl: string): string {
  const trimmed = serverUrl.trim();
  if (!isAllowedServerUrl(trimmed)) {
    throw new Error(
      `Ingest server URL must be https://... or local loopback http://127.0.0.1 / localhost: ${serverUrl}`,
    );
  }
  return trimmed.replace(/\/+$/, "");
}

/**
 * Resolves the API base URL for `/health`, `/known-replays`, and `/ingest`.
 * Remote HTTPS Worker URLs automatically target `/api` unless already suffixed,
 * while local loopback `sf6 listen` URLs (`http://127.0.0.1:47654`) stay at root.
 */
export function resolveIngestApiBaseUrl(serverUrl: string): string {
  const normalized = normalizeServerUrl(serverUrl);
  const parsed = new URL(normalized);
  if (parsed.protocol === "https:") {
    if (parsed.pathname === "" || parsed.pathname === "/") {
      return `${parsed.origin}/api`;
    }
    if (parsed.pathname.endsWith("/api")) {
      return normalized;
    }
    return `${normalized}/api`;
  }
  return normalized;
}

/** Returns true when a Buckler response URL indicates a Capcom ID login redirect or auth gate. */
export function isBucklerLoginRedirectUrl(url: string): boolean {
  if (!isBucklerUrl(url)) {
    return true;
  }
  const parsed = new URL(url);
  return /^\/6\/buckler(?:\/[a-z]{2}(?:-[a-z0-9]+)?)?\/(?:auth|login|gate)(?:\/|$)/i.test(
    parsed.pathname,
  );
}

/** Extracts `locale`, `cfnId`, and battlelog/play status from a Buckler profile URL. */
export function parseBucklerProfileUrl(url: string): ParsedBucklerUrl | null {
  if (!isBucklerUrl(url)) {
    return null;
  }
  const parsed = new URL(url);
  const match =
    /^\/6\/buckler\/([a-z]{2}(?:-[a-z0-9]+)?)\/profile\/([1-9]\d*)(?:\/(battlelog\/rank|play))?\/?$/i.exec(
      parsed.pathname,
    );
  if (!match) {
    return null;
  }
  const locale = match[1]!.toLowerCase();
  const cfnId = Number(match[2]);
  if (!Number.isSafeInteger(cfnId) || cfnId <= 0) {
    return null;
  }
  const subPath = match[3]?.toLowerCase() ?? null;
  const rawPage = parsed.searchParams.get("page");
  const parsedPage = rawPage !== null ? Number(rawPage) : null;
  return {
    locale,
    cfnId,
    isBattlelogRank: subPath === "battlelog/rank",
    isPlayPage: subPath === "play",
    page: parsedPage !== null && Number.isInteger(parsedPage) && parsedPage > 0 ? parsedPage : null,
  };
}

/** Builds the human-facing Buckler Ranked Battlelog URL for `cfnId`. */
export function buildBattlelogPageUrl(
  cfnId: number = DEFAULT_CFN_ID,
  locale: string = DEFAULT_LOCALE,
): string {
  const safeLocale = encodeURIComponent(locale.trim() || DEFAULT_LOCALE);
  return `${BUCKLER_ORIGIN}${BUCKLER_BASE_PATH}/${safeLocale}/profile/${cfnId}/battlelog/rank`;
}

/** Builds Buckler's internal Next.js `_next/data` JSON route for paginated ranked matches. */
export function buildBattlelogDataUrl(params: {
  buildId: string;
  locale?: string;
  cfnId?: number;
  page: number;
}): string {
  const buildId = params.buildId.trim();
  if (buildId.length === 0 || buildId.includes("/") || buildId.includes("..")) {
    throw new Error(`Invalid Buckler Next.js buildId: "${params.buildId}"`);
  }
  const cfnId = params.cfnId ?? DEFAULT_CFN_ID;
  if (!Number.isInteger(cfnId) || cfnId <= 0) {
    throw new RangeError(`cfnId must be a positive integer, received ${cfnId}`);
  }
  const page = params.page;
  if (!Number.isInteger(page) || page < 1 || page > 10) {
    throw new RangeError(`page must be an integer between 1 and 10, received ${page}`);
  }
  const locale = encodeURIComponent((params.locale ?? DEFAULT_LOCALE).trim() || DEFAULT_LOCALE);
  const url = new URL(
    `${BUCKLER_ORIGIN}${BUCKLER_BASE_PATH}/_next/data/${encodeURIComponent(buildId)}/${locale}/profile/${cfnId}/battlelog/rank.json`,
  );
  url.searchParams.set("sid", String(cfnId));
  url.searchParams.set("page", String(page));
  return url.toString();
}

/** Builds Buckler's internal Next.js `_next/data` JSON route for per-character `/play` ratings. */
export function buildPlayDataUrl(params: {
  buildId: string;
  locale?: string;
  cfnId?: number;
}): string {
  const buildId = params.buildId.trim();
  if (buildId.length === 0 || buildId.includes("/") || buildId.includes("..")) {
    throw new Error(`Invalid Buckler Next.js buildId: "${params.buildId}"`);
  }
  const cfnId = params.cfnId ?? DEFAULT_CFN_ID;
  if (!Number.isInteger(cfnId) || cfnId <= 0) {
    throw new RangeError(`cfnId must be a positive integer, received ${cfnId}`);
  }
  const locale = encodeURIComponent((params.locale ?? DEFAULT_LOCALE).trim() || DEFAULT_LOCALE);
  const url = new URL(
    `${BUCKLER_ORIGIN}${BUCKLER_BASE_PATH}/_next/data/${encodeURIComponent(buildId)}/${locale}/profile/${cfnId}/play.json`,
  );
  url.searchParams.set("sid", String(cfnId));
  return url.toString();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readOptionalPositiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function extractValidReplayList(value: unknown): BucklerRawMatchLike[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const matches: BucklerRawMatchLike[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (
      record !== null &&
      typeof record.replay_id === "string" &&
      record.replay_id.trim().length > 0
    ) {
      matches.push(record as BucklerRawMatchLike);
    }
  }
  return matches;
}

function extractProfileCurrentMr(pageProps: Record<string, unknown>): number | null {
  const directCandidates = [
    pageProps.master_rating,
    pageProps.current_mr,
    asRecord(pageProps.fighter_banner_info)?.master_rating,
    asRecord(asRecord(pageProps.fighter_banner_info)?.favorite_character_league_info)
      ?.master_rating,
    asRecord(pageProps.profile)?.master_rating,
    asRecord(pageProps.player)?.master_rating,
  ];
  for (const candidate of directCandidates) {
    const parsed = readOptionalPositiveInt(candidate);
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}

/**
 * Parses Buckler's `__NEXT_DATA__` object into a normalized context containing `buildId`,
 * pagination metadata, optional header MR, and any embedded `replay_list`.
 */
export function extractNextDataContext(raw: unknown): BucklerNextDataContext {
  const root = asRecord(raw);
  if (root === null) {
    throw new Error("Buckler __NEXT_DATA__ payload must be a JSON object");
  }

  const buildId = typeof root.buildId === "string" ? root.buildId.trim() : "";
  if (buildId.length === 0) {
    throw new Error("Buckler __NEXT_DATA__ is missing buildId");
  }

  const locale =
    typeof root.locale === "string" && root.locale.trim().length > 0 ? root.locale.trim() : null;
  const query = asRecord(root.query);
  const props = asRecord(root.props);
  const pageProps = asRecord(props?.pageProps);

  const rawSid = query?.sid ?? query?.short_id ?? pageProps?.sid;
  const numericSid = typeof rawSid === "string" ? Number(rawSid) : rawSid;
  const cfnId = readOptionalPositiveInt(numericSid);

  const rawPage = query?.page ?? pageProps?.current_page;
  const numericPage = typeof rawPage === "string" ? Number(rawPage) : rawPage;
  const currentPage = readOptionalPositiveInt(numericPage);

  const totalPages = readOptionalPositiveInt(pageProps?.total_page ?? pageProps?.total_pages);
  const profileCurrentMr = pageProps !== null ? extractProfileCurrentMr(pageProps) : null;
  const initialReplayList =
    pageProps !== null ? extractValidReplayList(pageProps.replay_list) : null;

  return {
    buildId,
    locale,
    cfnId,
    currentPage,
    totalPages,
    profileCurrentMr,
    initialReplayList,
  };
}

/** Extracts raw JSON text from `<script id="__NEXT_DATA__">...</script>` in an HTML document. */
export function extractNextDataScriptText(html: string): string | null {
  const match =
    /<script\b[^>]*\bid=(?:"__NEXT_DATA__"|'__NEXT_DATA__'|__NEXT_DATA__)(?:\s[^>]*)?>([\s\S]*?)<\/script>/i.exec(
      html,
    );
  const raw = match?.[1]?.trim() ?? "";
  return raw.length > 0 ? raw : null;
}

/** Extracts and parses `#__NEXT_DATA__` from a Buckler HTML document. */
export function extractNextDataFromHtmlDocument(html: string): BucklerNextDataContext {
  const scriptText = extractNextDataScriptText(html);
  if (scriptText === null) {
    throw new Error(
      "Could not find #__NEXT_DATA__ in Buckler HTML (Capcom ID login session may have expired).",
    );
  }
  return extractNextDataFromHtmlText(scriptText);
}

/** Parses raw JSON text read from `<script id="__NEXT_DATA__">`. */
export function extractNextDataFromHtmlText(rawJsonText: string): BucklerNextDataContext {
  if (rawJsonText.trim().length === 0) {
    throw new Error("Empty __NEXT_DATA__ script content on Buckler page");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse Buckler __NEXT_DATA__ JSON: ${message}`, { cause: error });
  }
  return extractNextDataContext(parsed);
}

/** Parses a Next.js `_next/data/.../battlelog/rank.json` or `__NEXT_DATA__` response payload. */
export function parseBattlelogPagePayload(payload: unknown): ParsedBattlelogPage {
  const root = asRecord(payload);
  if (root === null) {
    throw new Error("Buckler battlelog response must be a JSON object");
  }

  const pageProps = asRecord(root.pageProps) ?? asRecord(asRecord(root.props)?.pageProps);
  if (pageProps === null) {
    throw new Error("Buckler battlelog response is missing pageProps (session may have expired)");
  }

  const matches = extractValidReplayList(pageProps.replay_list);
  if (matches === null) {
    throw new Error("Buckler battlelog pageProps is missing replay_list array");
  }

  return {
    matches,
    currentPage: readOptionalPositiveInt(pageProps.current_page),
    totalPages: readOptionalPositiveInt(pageProps.total_page ?? pageProps.total_pages),
  };
}

/**
 * Parses a Next.js `_next/data/.../profile/<cfnId>/play.json` response into a sanitized
 * `PlaySnapshotPayloadLike`, filtering synthetic roster IDs (`253`/`254`) and unranked
 * sentinels (`master_rating <= 0 && league_point < 0`).
 */
export function parsePlayPagePayload(
  payload: unknown,
  options: { cfnId?: number; now?: Date } = {},
): ParsedPlayPage {
  const root = asRecord(payload);
  if (root === null) {
    throw new Error("Buckler play response must be a JSON object");
  }

  const pageProps = asRecord(root.pageProps) ?? asRecord(asRecord(root.props)?.pageProps);
  if (pageProps === null) {
    throw new Error("Buckler play response is missing pageProps (session may have expired)");
  }

  const play = asRecord(pageProps.play);
  if (play === null || !Array.isArray(play.character_league_infos)) {
    throw new Error("Buckler play pageProps is missing play.character_league_infos array");
  }

  const characters: PlayCharacterLeagueLike[] = [];
  let skippedUnranked = 0;
  let skippedSynthetic = 0;

  for (const rawItem of play.character_league_infos) {
    const item = asRecord(rawItem);
    if (item === null) {
      continue;
    }

    const characterId = item.character_id;
    if (typeof characterId !== "number" || !Number.isInteger(characterId) || characterId <= 0) {
      continue;
    }

    if (isSyntheticBucklerCharacterId(characterId)) {
      skippedSynthetic += 1;
      continue;
    }

    const leagueInfo = asRecord(item.league_info);
    if (leagueInfo === null) {
      continue;
    }

    const leaguePoint = leagueInfo.league_point;
    const masterRating = leagueInfo.master_rating;
    if (
      typeof leaguePoint !== "number" ||
      !Number.isInteger(leaguePoint) ||
      typeof masterRating !== "number" ||
      !Number.isInteger(masterRating) ||
      masterRating < 0
    ) {
      continue;
    }

    if (masterRating <= 0 && leaguePoint < 0) {
      skippedUnranked += 1;
      continue;
    }

    const rawRanking = leagueInfo.master_rating_ranking;
    const ranking =
      typeof rawRanking === "number" && Number.isInteger(rawRanking) && rawRanking >= 0
        ? rawRanking
        : undefined;

    const rawMasterLeague = leagueInfo.master_league;
    const masterLeague =
      typeof rawMasterLeague === "number" &&
      Number.isInteger(rawMasterLeague) &&
      rawMasterLeague >= MIN_RANK_CODE &&
      rawMasterLeague <= MAX_RANK_CODE
        ? rawMasterLeague
        : undefined;

    const rawLeagueRank = leagueInfo.league_rank;
    const isValidLeagueRank =
      typeof rawLeagueRank === "number" &&
      Number.isInteger(rawLeagueRank) &&
      rawLeagueRank >= MIN_RANK_CODE &&
      rawLeagueRank <= MAX_RANK_CODE;

    let leagueRank: number;
    if (masterRating > 0) {
      if (isValidLeagueRank) {
        leagueRank = rawLeagueRank;
      } else {
        const isLegend =
          (ranking !== undefined && ranking > 0 && ranking <= LEGEND_MAX_RANKING) ||
          masterLeague === 40;
        leagueRank = resolveMasterRankCode(masterRating, isLegend);
      }
    } else if (isValidLeagueRank) {
      leagueRank = rawLeagueRank;
    } else {
      continue;
    }

    const rawToolName =
      typeof item.character_tool_name === "string" ? item.character_tool_name : null;
    const canonicalSlug = resolveCharacterSlug(characterId, rawToolName);

    const cleanLeagueInfo: PlayLeagueInfoLike = {
      league_point: leaguePoint,
      league_rank: leagueRank,
      master_rating: masterRating,
      ...(masterLeague !== undefined ? { master_league: masterLeague } : {}),
      ...(ranking !== undefined ? { master_rating_ranking: ranking } : {}),
    };

    characters.push({
      character_id: characterId,
      character_tool_name: canonicalSlug,
      ...(typeof item.character_name === "string" ? { character_name: item.character_name } : {}),
      ...(typeof item.is_played === "boolean" ? { is_played: item.is_played } : {}),
      league_info: cleanLeagueInfo,
    });
  }

  const rawSid = pageProps.sid;
  const parsedSid = readOptionalPositiveInt(typeof rawSid === "string" ? Number(rawSid) : rawSid);
  const cfnId = options.cfnId ?? parsedSid ?? undefined;

  const rawSeasonId = play.current_season_id;
  const seasonId =
    typeof rawSeasonId === "number" && Number.isInteger(rawSeasonId) && rawSeasonId >= 0
      ? rawSeasonId
      : undefined;

  const battleStats = parseRawBucklerBattleStats(play.battle_stats);

  return {
    snapshot: {
      capturedAt: (options.now ?? new Date()).toISOString(),
      ...(cfnId !== undefined ? { cfnId } : {}),
      ...(seasonId !== undefined ? { seasonId } : {}),
      characters,
      ...(battleStats !== null ? { battleStats } : {}),
    },
    favoriteMr: extractProfileCurrentMr(pageProps),
    skippedUnranked,
    skippedSynthetic,
  };
}

/** Formats a deterministic UTC filename for fallback `data/inbox/` batch downloads. */
export function formatBatchFilename(now: Date = new Date()): string {
  const iso = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return `buckler_batch_${iso}.json`;
}

function resolveTrackedPlayerFromRaw(
  raw: BucklerRawMatchLike,
  trackedCfnId: number,
): {
  myMr: number;
  oppMr: number;
  myCharId: number;
  result: 0 | 1 | 2;
} | null {
  const p1 = raw.player1_info;
  const p2 = raw.player2_info;
  if (!p1?.player || !p2?.player) {
    return null;
  }

  const isP1 = p1.player.short_id === trackedCfnId;
  const isP2 = p2.player.short_id === trackedCfnId;
  if (!isP1 && !isP2) {
    return null;
  }

  const mine = isP1 ? p1 : p2;
  const opp = isP1 ? p2 : p1;
  const myMr = typeof mine.master_rating === "number" ? mine.master_rating : 0;
  const oppMr = typeof opp.master_rating === "number" ? opp.master_rating : 0;
  const myCharId = typeof mine.character_id === "number" ? mine.character_id : 0;

  if (myMr <= 0 || myCharId <= 0) {
    return null;
  }

  const myRounds = Array.isArray(mine.round_results) ? mine.round_results : [];
  const oppRounds = Array.isArray(opp.round_results) ? opp.round_results : [];
  let myWins = 0;
  let oppWins = 0;
  const total = Math.max(myRounds.length, oppRounds.length);
  for (let i = 0; i < total; i += 1) {
    const m = myRounds[i] ?? 0;
    const o = oppRounds[i] ?? 0;
    if (m === 4 || o === 4 || (m === 0 && o === 0)) {
      continue;
    }
    if (m > 0 && o === 0) {
      myWins += 1;
    } else if (o > 0 && m === 0) {
      oppWins += 1;
    }
  }

  const result: 0 | 1 | 2 = myWins > oppWins ? 1 : oppWins > myWins ? 0 : 2;
  return { myMr, oppMr, myCharId, result };
}

/**
 * Inspects captured Buckler matches to diagnose whether `master_rating` reflects `post-match`
 * or `pre-match` MR for the tracked profile (`1155748759`), supporting live calibration.
 */
export function inspectMrCalibration(
  matches: readonly BucklerRawMatchLike[],
  options: { trackedCfnId?: number; profileCurrentMr?: number | null } = {},
): MrCalibrationReport {
  const trackedCfnId = options.trackedCfnId ?? DEFAULT_CFN_ID;
  const profileCurrentMr = options.profileCurrentMr ?? null;

  const chrono = matches
    .filter((m) => m.replay_battle_type === undefined || m.replay_battle_type === 1)
    .map((raw) => ({
      replayId: raw.replay_id,
      uploadedAt: typeof raw.uploaded_at === "number" ? raw.uploaded_at : 0,
      info: resolveTrackedPlayerFromRaw(raw, trackedCfnId),
    }))
    .filter(
      (
        item,
      ): item is {
        replayId: string;
        uploadedAt: number;
        info: NonNullable<ReturnType<typeof resolveTrackedPlayerFromRaw>>;
      } => item.info !== null,
    )
    .sort((a, b) => a.uploadedAt - b.uploadedAt);

  if (chrono.length === 0) {
    return {
      inferredTiming: "inconclusive",
      newestReplayId: null,
      newestMatchMr: null,
      profileCurrentMr,
      headerMatchesNewest: null,
      transitionsChecked: 0,
      postMatchConsistent: 0,
      preMatchConsistent: 0,
      notes: ["No Master-rate ranked matches in batch to calibrate."],
    };
  }

  const newest = chrono[chrono.length - 1]!;
  const headerMatchesNewest =
    profileCurrentMr !== null ? newest.info.myMr === profileCurrentMr : null;

  let transitionsChecked = 0;
  let postMatchConsistent = 0;
  let preMatchConsistent = 0;

  for (let i = 1; i < chrono.length; i += 1) {
    const prev = chrono[i - 1]!;
    const curr = chrono[i]!;
    if (prev.info.myCharId !== curr.info.myCharId) {
      continue;
    }

    const diff = curr.info.myMr - prev.info.myMr;
    if (Math.abs(diff) > 64) {
      // Likely a phase boundary or gap; skip transition calibration check.
      continue;
    }

    transitionsChecked += 1;

    // Under post-match snapshots, `curr.myMr - prev.myMr` reflects `curr`'s outcome.
    const expectedPost =
      curr.info.oppMr > 0
        ? estimatedMrDelta(prev.info.myMr, curr.info.oppMr, curr.info.result)
        : null;
    const postDirectionOk =
      (curr.info.result === 1 && diff >= 0) ||
      (curr.info.result === 0 && diff <= 0) ||
      (curr.info.result === 2 && Math.abs(diff) <= 4);
    const postEloOk = expectedPost === null || Math.abs(diff - expectedPost) <= 4;
    if (postDirectionOk && postEloOk) {
      postMatchConsistent += 1;
    }

    // Under pre-match snapshots, `curr.myMr - prev.myMr` reflects `prev`'s outcome.
    const expectedPre =
      prev.info.oppMr > 0
        ? estimatedMrDelta(prev.info.myMr, prev.info.oppMr, prev.info.result)
        : null;
    const preDirectionOk =
      (prev.info.result === 1 && diff >= 0) ||
      (prev.info.result === 0 && diff <= 0) ||
      (prev.info.result === 2 && Math.abs(diff) <= 4);
    const preEloOk = expectedPre === null || Math.abs(diff - expectedPre) <= 4;
    if (preDirectionOk && preEloOk) {
      preMatchConsistent += 1;
    }
  }

  const notes: string[] = [];
  if (headerMatchesNewest === true) {
    notes.push(
      `Newest match MR (${newest.info.myMr}) matches profile header MR (${profileCurrentMr}).`,
    );
  } else if (headerMatchesNewest === false) {
    notes.push(
      `Newest match MR (${newest.info.myMr}) differs from profile header MR (${profileCurrentMr}); verify if newer matches have not rolled in or snapshot is pre-match.`,
    );
  }

  let inferredTiming: "post-match" | "pre-match" | "inconclusive" = "inconclusive";
  if (transitionsChecked > 0) {
    notes.push(
      `Transitions checked=${transitionsChecked}: post-match=${postMatchConsistent}, pre-match=${preMatchConsistent}.`,
    );
    if (
      postMatchConsistent > preMatchConsistent &&
      (headerMatchesNewest !== false || postMatchConsistent >= 2)
    ) {
      inferredTiming = "post-match";
    } else if (preMatchConsistent > postMatchConsistent) {
      inferredTiming = "pre-match";
    }
  } else if (headerMatchesNewest === true) {
    inferredTiming = "post-match";
  }

  return {
    inferredTiming,
    newestReplayId: newest.replayId,
    newestMatchMr: newest.info.myMr,
    profileCurrentMr,
    headerMatchesNewest,
    transitionsChecked,
    postMatchConsistent,
    preMatchConsistent,
    notes,
  };
}
