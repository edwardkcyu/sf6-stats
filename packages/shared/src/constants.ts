/** Default Capcom Fighters Network (CFN) short ID for the tracked profile. */
export const DEFAULT_CFN_ID = 1155748759 as const;

/** Base URL for Street Fighter 6 Buckler's Boot Camp. */
export const BUCKLER_BASE_URL = "https://www.streetfighter.com/6/buckler" as const;

const BUCKLER_LOCALE_RE = /^[a-z]{2}(?:-[a-z]{2})?$/i;

/** Builds a Buckler's Boot Camp player profile URL for a positive safe integer CFN ID. */
export function buildBucklerProfileUrl(cfnId: number, locale = "en"): string | null {
  if (!Number.isSafeInteger(cfnId) || cfnId <= 0) {
    return null;
  }
  const trimmedLocale = locale.trim();
  const safeLocale = BUCKLER_LOCALE_RE.test(trimmedLocale) ? trimmedLocale.toLowerCase() : "en";
  return `${BUCKLER_BASE_URL}/${safeLocale}/profile/${cfnId}`;
}

/** Default primary character slug and Buckler numeric ID. */
export const DEFAULT_MAIN_CHAR = "ryu" as const;
export const DEFAULT_MAIN_CHAR_ID = 1 as const;

/** Session inactivity boundary in seconds (45 minutes). */
export const SESSION_GAP_SECONDS = 2700 as const;

/** Maximum gap in seconds between consecutive games in the same FT2 set (10 minutes). */
export const SET_MAX_GAP_SECONDS = 600 as const;

/** All SF6 control schemes recognized across Buckler battlelogs. */
export const CONTROL_TYPES = ["classic", "modern", "dynamic"] as const;
export type ControlType = (typeof CONTROL_TYPES)[number];

/** Control schemes eligible for Ranked matches. */
export const RANKED_CONTROL_TYPES = ["classic", "modern"] as const;
export type RankedControlType = (typeof RANKED_CONTROL_TYPES)[number];

/** Maps Buckler `battle_input_type` integer codes to canonical control slugs. */
export const BUCKLER_INPUT_TYPE_TO_CONTROL = {
  0: "classic",
  1: "modern",
  2: "dynamic",
} as const satisfies Record<number, ControlType>;

/** Inverse map from canonical control slug to Buckler `battle_input_type`. */
export const CONTROL_TO_BUCKLER_INPUT_TYPE = {
  classic: 0,
  modern: 1,
  dynamic: 2,
} as const satisfies Record<ControlType, 0 | 1 | 2>;

/** Converts a Buckler `battle_input_type` numeric code to a ControlType, or null if unknown. */
export function controlTypeFromBucklerInput(inputType: number): ControlType | null {
  if (inputType === 0 || inputType === 1 || inputType === 2) {
    return BUCKLER_INPUT_TYPE_TO_CONTROL[inputType];
  }
  return null;
}

/**
 * Canonical mapping from Buckler `character_id` integers to lowercase slugs.
 * Year 2/3/4 IDs (25..34) verified against live Buckler `1155748759` capture
 * (`resolveCharacterSlug` still prefers `character_tool_name` when present).
 */
export const CHARACTER_ID_TO_SLUG = {
  1: "ryu",
  2: "luke",
  3: "kimberly",
  4: "chunli",
  5: "manon",
  6: "zangief",
  7: "jp",
  8: "dhalsim",
  9: "cammy",
  10: "ken",
  11: "deejay",
  12: "lily",
  13: "aki",
  14: "rashid",
  15: "blanka",
  16: "juri",
  17: "marisa",
  18: "guile",
  19: "ed",
  20: "honda",
  21: "jamie",
  22: "akuma",
  25: "sagat",
  26: "bison",
  27: "terry",
  28: "mai",
  29: "elena",
  30: "cviper",
  31: "alex",
  32: "ingrid",
  33: "yasmine",
  34: "arjun",
} as const;

export type CharacterId = keyof typeof CHARACTER_ID_TO_SLUG;
export type CharacterSlug = (typeof CHARACTER_ID_TO_SLUG)[CharacterId];

/** All canonical SF6 character slugs. */
export const CHARACTER_SLUGS: readonly CharacterSlug[] = Object.values(CHARACTER_ID_TO_SLUG);

/** Reverse lookup from canonical character slug to Buckler numeric `character_id`. */
export const SLUG_TO_CHARACTER_ID: Readonly<Record<CharacterSlug, CharacterId>> = {
  ryu: 1,
  luke: 2,
  kimberly: 3,
  chunli: 4,
  manon: 5,
  zangief: 6,
  jp: 7,
  dhalsim: 8,
  cammy: 9,
  ken: 10,
  deejay: 11,
  lily: 12,
  aki: 13,
  rashid: 14,
  blanka: 15,
  juri: 16,
  marisa: 17,
  guile: 18,
  ed: 19,
  honda: 20,
  jamie: 21,
  akuma: 22,
  bison: 26,
  terry: 27,
  mai: 28,
  elena: 29,
  sagat: 25,
  cviper: 30,
  alex: 31,
  ingrid: 32,
  yasmine: 33,
  arjun: 34,
};

/** Human-readable display labels keyed by canonical character slug. */
export const CHARACTER_DISPLAY_NAMES: Readonly<Record<CharacterSlug, string>> = {
  ryu: "Ryu",
  luke: "Luke",
  kimberly: "Kimberly",
  chunli: "Chun-Li",
  manon: "Manon",
  zangief: "Zangief",
  jp: "JP",
  dhalsim: "Dhalsim",
  cammy: "Cammy",
  ken: "Ken",
  deejay: "Dee Jay",
  lily: "Lily",
  aki: "A.K.I.",
  rashid: "Rashid",
  blanka: "Blanka",
  juri: "Juri",
  marisa: "Marisa",
  guile: "Guile",
  ed: "Ed",
  honda: "E. Honda",
  jamie: "Jamie",
  akuma: "Akuma",
  bison: "M. Bison",
  terry: "Terry",
  mai: "Mai",
  elena: "Elena",
  sagat: "Sagat",
  cviper: "C. Viper",
  alex: "Alex",
  ingrid: "Ingrid",
  yasmine: "Yasmine",
  arjun: "Arjun",
};

/** Historical Japanese internal tags and punctuation variants normalized to canonical slugs. */
export const CHARACTER_SLUG_ALIASES: Readonly<Record<string, CharacterSlug>> = {
  gouki: "akuma",
  vega: "bison",
  m_bison: "bison",
  mbison: "bison",
  "chun-li": "chunli",
  chun_li: "chunli",
  e_honda: "honda",
  ehonda: "honda",
  dee_jay: "deejay",
  c_viper: "cviper",
  crimson_viper: "cviper",
  "a.k.i.": "aki",
};

/** Normalizes a raw character slug or alias into a canonical `CharacterSlug`, or null if unknown. */
export function normalizeCharacterSlug(raw: string): CharacterSlug | null {
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0) {
    return null;
  }
  if (Object.hasOwn(SLUG_TO_CHARACTER_ID, normalized)) {
    return normalized as CharacterSlug;
  }
  if (Object.hasOwn(CHARACTER_SLUG_ALIASES, normalized)) {
    return CHARACTER_SLUG_ALIASES[normalized] ?? null;
  }
  return null;
}

/** Looks up a canonical character slug from a Buckler numeric `character_id`. */
export function getCharacterSlugById(characterId: number): CharacterSlug | null {
  if (!Number.isInteger(characterId)) {
    return null;
  }
  if (Object.hasOwn(CHARACTER_ID_TO_SLUG, characterId)) {
    return CHARACTER_ID_TO_SLUG[characterId as CharacterId];
  }
  return null;
}

/** Looks up a Buckler numeric `character_id` from a canonical slug or known alias. */
export function getCharacterIdBySlug(slug: string): CharacterId | null {
  const canonical = normalizeCharacterSlug(slug);
  if (canonical === null) {
    return null;
  }
  return SLUG_TO_CHARACTER_ID[canonical];
}

/**
 * Resolves a Buckler match character entry into a stable slug, preferring an
 * explicit `character_tool_name` (including aliases) before falling back to
 * `CHARACTER_ID_TO_SLUG`, a sanitized tool slug, or `unknown_<id>`.
 */
export function resolveCharacterSlug(characterId: number, toolName?: string | null): string {
  if (toolName) {
    const canonical = normalizeCharacterSlug(toolName);
    if (canonical !== null) {
      return canonical;
    }
  }

  const mapped = getCharacterSlugById(characterId);
  if (mapped !== null) {
    return mapped;
  }

  if (toolName) {
    const sanitized = toolName.trim().toLowerCase();
    if (/^[a-z0-9_-]+$/.test(sanitized)) {
      return sanitized;
    }
  }

  return `unknown_${characterId}`;
}

/** Numeric SF6 Ranked league tiers from Unranked (0) through Legend (40). */
export const RANK_CODE = {
  UNRANKED: 0,
  ROOKIE_1: 1,
  ROOKIE_2: 2,
  ROOKIE_3: 3,
  ROOKIE_4: 4,
  ROOKIE_5: 5,
  IRON_1: 6,
  IRON_2: 7,
  IRON_3: 8,
  IRON_4: 9,
  IRON_5: 10,
  BRONZE_1: 11,
  BRONZE_2: 12,
  BRONZE_3: 13,
  BRONZE_4: 14,
  BRONZE_5: 15,
  SILVER_1: 16,
  SILVER_2: 17,
  SILVER_3: 18,
  SILVER_4: 19,
  SILVER_5: 20,
  GOLD_1: 21,
  GOLD_2: 22,
  GOLD_3: 23,
  GOLD_4: 24,
  GOLD_5: 25,
  PLATINUM_1: 26,
  PLATINUM_2: 27,
  PLATINUM_3: 28,
  PLATINUM_4: 29,
  PLATINUM_5: 30,
  DIAMOND_1: 31,
  DIAMOND_2: 32,
  DIAMOND_3: 33,
  DIAMOND_4: 34,
  DIAMOND_5: 35,
  MASTER: 36,
  HIGH_MASTER: 37,
  GRAND_MASTER: 38,
  ULTIMATE_MASTER: 39,
  LEGEND: 40,
} as const;

export type RankCode = (typeof RANK_CODE)[keyof typeof RANK_CODE];

export const MIN_RANK_CODE = 0 as const;
export const MAX_RANK_CODE = 40 as const;
export const MASTER_RANK_CODE = 36 as const;

/** Human-readable rank tier labels for every numeric `RankCode`. */
export const RANK_CODE_LABELS: Readonly<Record<RankCode, string>> = {
  0: "Unranked",
  1: "Rookie 1",
  2: "Rookie 2",
  3: "Rookie 3",
  4: "Rookie 4",
  5: "Rookie 5",
  6: "Iron 1",
  7: "Iron 2",
  8: "Iron 3",
  9: "Iron 4",
  10: "Iron 5",
  11: "Bronze 1",
  12: "Bronze 2",
  13: "Bronze 3",
  14: "Bronze 4",
  15: "Bronze 5",
  16: "Silver 1",
  17: "Silver 2",
  18: "Silver 3",
  19: "Silver 4",
  20: "Silver 5",
  21: "Gold 1",
  22: "Gold 2",
  23: "Gold 3",
  24: "Gold 4",
  25: "Gold 5",
  26: "Platinum 1",
  27: "Platinum 2",
  28: "Platinum 3",
  29: "Platinum 4",
  30: "Platinum 5",
  31: "Diamond 1",
  32: "Diamond 2",
  33: "Diamond 3",
  34: "Diamond 4",
  35: "Diamond 5",
  36: "Master",
  37: "High Master",
  38: "Grand Master",
  39: "Ultimate Master",
  40: "Legend",
};

/** MR thresholds separating Master League milestone bands. */
export const MASTER_MR_BANDS = {
  MASTER: 1500,
  HIGH_MASTER: 1600,
  GRAND_MASTER: 1700,
  ULTIMATE_MASTER: 1800,
} as const;

/** Returns true when `rankCode` corresponds to Master League or above (`36..40`). */
export function isMasterRankCode(rankCode: number): boolean {
  return Number.isInteger(rankCode) && rankCode >= MASTER_RANK_CODE && rankCode <= MAX_RANK_CODE;
}

/** Formats a numeric `rankCode` into a human-readable tier label. */
export function getRankLabel(rankCode: number): string {
  if (!Number.isInteger(rankCode) || !Object.hasOwn(RANK_CODE_LABELS, rankCode)) {
    return "Unknown";
  }
  return RANK_CODE_LABELS[rankCode as RankCode];
}

/** Resolves a Master League MR value (and optional Legend status) to its numeric `RankCode`. */
export function resolveMasterRankCode(mr: number, isLegend = false): RankCode {
  if (!Number.isFinite(mr)) {
    throw new RangeError(`mr must be a finite number, received ${mr}`);
  }
  if (isLegend) {
    return RANK_CODE.LEGEND;
  }
  if (mr >= MASTER_MR_BANDS.ULTIMATE_MASTER) {
    return RANK_CODE.ULTIMATE_MASTER;
  }
  if (mr >= MASTER_MR_BANDS.GRAND_MASTER) {
    return RANK_CODE.GRAND_MASTER;
  }
  if (mr >= MASTER_MR_BANDS.HIGH_MASTER) {
    return RANK_CODE.HIGH_MASTER;
  }
  return RANK_CODE.MASTER;
}

/** Rating regime recorded for a match (`MR` in Master League, `LP` below Master). */
export const RATING_TYPES = ["MR", "LP"] as const;
export type RatingType = (typeof RATING_TYPES)[number];

/** Numeric match outcomes stored in SQLite and JSONL archives. */
export const MATCH_RESULT = {
  LOSS: 0,
  WIN: 1,
  DRAW: 2,
} as const;
export type MatchResult = (typeof MATCH_RESULT)[keyof typeof MATCH_RESULT];

/** Player screen side (`1` = Left / 1P, `2` = Right / 2P). */
export const PLAYER_SIDES = [1, 2] as const;
export type PlayerSide = (typeof PLAYER_SIDES)[number];

/** FT2 set outcome categories separating full sets from one-and-dones and draws. */
export const SET_OUTCOMES = [
  "WIN",
  "LOSS",
  "ONE_AND_DONE_WIN",
  "ONE_AND_DONE_LOSS",
  "DRAW",
] as const;
export type SetOutcome = (typeof SET_OUTCOMES)[number];

/** Supported match ingestion sources. */
export const RAW_SOURCES = ["buckler-ext", "manual-cli", "csv-import"] as const;
export type RawSource = (typeof RAW_SOURCES)[number];

/** Supported rating snapshot ingestion sources. */
export const RATING_SNAPSHOT_SOURCES = ["buckler-play"] as const;
export type RatingSnapshotSource = (typeof RATING_SNAPSHOT_SOURCES)[number];

/** Global Master Rate leaderboard rank cutoff for Legend tier (Top 500). */
export const LEGEND_MAX_RANKING = 500 as const;

/** Buckler sentinel `league_rank` emitted for unranked characters (`league_point: -1`). */
export const BUCKLER_UNRANKED_LEAGUE_RANK = 39 as const;

/** Returns true for Buckler synthetic roster entries (`253` = "Any", `254` = "Random"). */
export function isSyntheticBucklerCharacterId(characterId: number): boolean {
  return characterId === 253 || characterId === 254;
}

/** Canonical round-finish condition tags recorded in `round_finishes`. */
export const ROUND_FINISH_TAGS = [
  "KO",
  "OD",
  "SA1",
  "SA2",
  "SA3",
  "CA",
  "P",
  "TO",
  "CHIP",
  "DRAW",
] as const;
export type RoundFinishTag = (typeof ROUND_FINISH_TAGS)[number];

/** Format pattern for normalized per-round finish tokens (e.g. `"W:SA3"`, `"L:KO"`). */
export const ROUND_FINISH_REGEX = /^[WLD]:(KO|OD|SA1|SA2|SA3|CA|P|TO|CHIP|DRAW)$/;
