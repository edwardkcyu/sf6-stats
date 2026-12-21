import { describe, expect, test } from "bun:test";
import {
  ArchiveMatchSchema,
  BATTLE_STATS_EXTRA_KEYS,
  BUCKLER_BASE_URL,
  BattleStatsSnapshotSchema,
  BucklerRawMatchSchema,
  CHARACTER_DISPLAY_NAMES,
  CHARACTER_ID_TO_SLUG,
  CHARACTER_SLUGS,
  DEFAULT_CFN_ID,
  DEFAULT_MAIN_CHAR,
  DEFAULT_MAIN_CHAR_ID,
  MATCH_RESULT,
  PlaySnapshotPayloadSchema,
  PrivateNotesSchema,
  RANK_CODE,
  RANK_CODE_LABELS,
  RatingSnapshotSchema,
  SLUG_TO_CHARACTER_ID,
  buildBucklerProfileUrl,
  controlTypeFromBucklerInput,
  getCharacterIdBySlug,
  getCharacterSlugById,
  getRankLabel,
  isMasterRankCode,
  normalizeBucklerMatch,
  normalizeCharacterSlug,
  normalizePlaySnapshot,
  resolveCharacterSlug,
  resolveMasterRankCode,
} from "../src";
import phasesJson from "../../../config/phases.json";

describe("SF6 constants & domain helpers", () => {
  test("character ID <-> slug maps are bijective and cover display names", () => {
    expect(DEFAULT_CFN_ID).toBe(1155748759);
    expect(DEFAULT_MAIN_CHAR).toBe("ryu");
    expect(DEFAULT_MAIN_CHAR_ID).toBe(1);
    expect(CHARACTER_ID_TO_SLUG[1]).toBe("ryu");
    expect(SLUG_TO_CHARACTER_ID.ryu).toBe(1);
    expect(CHARACTER_ID_TO_SLUG[25]).toBe("sagat");
    expect(CHARACTER_ID_TO_SLUG[26]).toBe("bison");
    expect(CHARACTER_ID_TO_SLUG[27]).toBe("terry");
    expect(CHARACTER_ID_TO_SLUG[28]).toBe("mai");
    expect(CHARACTER_ID_TO_SLUG[29]).toBe("elena");
    expect(CHARACTER_ID_TO_SLUG[31]).toBe("alex");
    expect(CHARACTER_ID_TO_SLUG[33]).toBe("yasmine");
    expect(CHARACTER_ID_TO_SLUG[34]).toBe("arjun");
    expect(CHARACTER_DISPLAY_NAMES.yasmine).toBe("Yasmine");
    expect(CHARACTER_DISPLAY_NAMES.arjun).toBe("Arjun");

    const idEntries = Object.entries(CHARACTER_ID_TO_SLUG);
    expect(CHARACTER_SLUGS).toHaveLength(idEntries.length);

    for (const [rawId, slug] of idEntries) {
      const numericId = Number(rawId);
      expect<number>(SLUG_TO_CHARACTER_ID[slug]).toBe(numericId);
      expect(getCharacterSlugById(numericId)).toBe(slug);
      expect<number | null>(getCharacterIdBySlug(slug)).toBe(numericId);
      expect(CHARACTER_DISPLAY_NAMES[slug]).toBeDefined();
      expect(CHARACTER_DISPLAY_NAMES[slug].length).toBeGreaterThan(0);
    }

    expect(getCharacterSlugById(999)).toBeNull();
    expect(getCharacterSlugById(1.5)).toBeNull();
    expect(getCharacterIdBySlug("unknown_char")).toBeNull();
  });

  test("normalizeCharacterSlug and resolveCharacterSlug handle aliases and fallbacks", () => {
    expect(normalizeCharacterSlug("gouki")).toBe("akuma");
    expect(normalizeCharacterSlug("vega")).toBe("bison");
    expect(normalizeCharacterSlug("Chun-Li")).toBe("chunli");
    expect(normalizeCharacterSlug("  A.K.I. ")).toBe("aki");
    expect(normalizeCharacterSlug("toString")).toBeNull();
    expect(normalizeCharacterSlug("")).toBeNull();

    expect(resolveCharacterSlug(22, "gouki")).toBe("akuma");
    expect(resolveCharacterSlug(1)).toBe("ryu");
    expect(resolveCharacterSlug(99, "new_dlc_fighter")).toBe("new_dlc_fighter");
    expect(resolveCharacterSlug(999, null)).toBe("unknown_999");
    expect(resolveCharacterSlug(999, "bad slug!")).toBe("unknown_999");
  });

  test("rank codes, labels, Master bands, and Buckler control types behave accurately", () => {
    expect(RANK_CODE.UNRANKED).toBe(0);
    expect(RANK_CODE.ROOKIE_1).toBe(1);
    expect(RANK_CODE.DIAMOND_5).toBe(35);
    expect(RANK_CODE.MASTER).toBe(36);
    expect(RANK_CODE.HIGH_MASTER).toBe(37);
    expect(RANK_CODE.GRAND_MASTER).toBe(38);
    expect(RANK_CODE.ULTIMATE_MASTER).toBe(39);
    expect(RANK_CODE.LEGEND).toBe(40);
    expect(Object.keys(RANK_CODE_LABELS)).toHaveLength(41);

    expect(getRankLabel(RANK_CODE.UNRANKED)).toBe("Unranked");
    expect(getRankLabel(RANK_CODE.ROOKIE_1)).toBe("Rookie 1");
    expect(getRankLabel(RANK_CODE.DIAMOND_5)).toBe("Diamond 5");
    expect(getRankLabel(RANK_CODE.MASTER)).toBe("Master");
    expect(getRankLabel(RANK_CODE.LEGEND)).toBe("Legend");
    expect(getRankLabel(99)).toBe("Unknown");
    expect(getRankLabel(-1)).toBe("Unknown");

    expect(isMasterRankCode(RANK_CODE.DIAMOND_5)).toBe(false);
    expect(isMasterRankCode(RANK_CODE.MASTER)).toBe(true);
    expect(isMasterRankCode(RANK_CODE.LEGEND)).toBe(true);
    expect(isMasterRankCode(41)).toBe(false);

    expect(resolveMasterRankCode(1490)).toBe(RANK_CODE.MASTER);
    expect(resolveMasterRankCode(1599)).toBe(RANK_CODE.MASTER);
    expect(resolveMasterRankCode(1600)).toBe(RANK_CODE.HIGH_MASTER);
    expect(resolveMasterRankCode(1700)).toBe(RANK_CODE.GRAND_MASTER);
    expect(resolveMasterRankCode(1800)).toBe(RANK_CODE.ULTIMATE_MASTER);
    expect(resolveMasterRankCode(2150, true)).toBe(RANK_CODE.LEGEND);
    expect(() => resolveMasterRankCode(Number.NaN)).toThrow(RangeError);
    expect(() => resolveMasterRankCode(Number.POSITIVE_INFINITY)).toThrow(RangeError);

    expect(controlTypeFromBucklerInput(0)).toBe("classic");
    expect(controlTypeFromBucklerInput(1)).toBe("modern");
    expect(controlTypeFromBucklerInput(2)).toBe("dynamic");
    expect(controlTypeFromBucklerInput(9)).toBeNull();
  });
});

describe("ArchiveMatchSchema", () => {
  const canonicalMrMatch = {
    v: 1 as const,
    replay_id: "3N8K9P2QX",
    played_at: 1795730400,
    phase_id: 14,
    my_cfn_id: 1155748759,
    my_char_id: "ryu",
    my_control_type: "classic" as const,
    my_side: 1 as const,
    result: 1 as const,
    rounds_won: 2,
    rounds_lost: 1,
    round_finishes: ["W:KO", "L:OD", "W:CA"],
    rating_type: "MR" as const,
    my_mr_reported: 1684,
    my_lp_reported: null,
    my_rank_code: 37,
    opp_cfn_id: 2948103741,
    opp_name: "KenMainJP",
    opp_char_id: "ken",
    opp_control_type: "classic" as const,
    opp_mr: 1702,
    opp_lp: null,
    opp_rank_code: 38,
    raw_source: "buckler-ext" as const,
    ingested_at: 1795731200,
  };

  test("parses canonical MR archive record and valid LP match", () => {
    expect(ArchiveMatchSchema.parse(canonicalMrMatch)).toEqual(canonicalMrMatch);

    const lpMatch = {
      ...canonicalMrMatch,
      replay_id: "7K2LP99AA",
      my_side: null,
      result: MATCH_RESULT.LOSS,
      rounds_won: 1,
      rounds_lost: 2,
      round_finishes: null,
      rating_type: "LP" as const,
      my_mr_reported: null,
      my_lp_reported: 24500,
      my_rank_code: RANK_CODE.DIAMOND_5,
      opp_mr: null,
      opp_lp: 24800,
      opp_rank_code: RANK_CODE.DIAMOND_5,
    };

    expect(ArchiveMatchSchema.parse(lpMatch)).toEqual(lpMatch);
  });

  test("rejects personal notes or unknown keys in public archive records", () => {
    const withNotes = { ...canonicalMrMatch, notes: "salty rival note" };
    expect(ArchiveMatchSchema.safeParse(withNotes).success).toBe(false);

    const withExtra = { ...canonicalMrMatch, session_id: "sess_123" };
    expect(ArchiveMatchSchema.safeParse(withExtra).success).toBe(false);
  });

  test("enforces MR vs LP separation, round consistency, and distinct opponents", () => {
    // MR match with missing or zero MR
    expect(
      ArchiveMatchSchema.safeParse({ ...canonicalMrMatch, my_mr_reported: null }).success,
    ).toBe(false);
    expect(ArchiveMatchSchema.safeParse({ ...canonicalMrMatch, my_mr_reported: 0 }).success).toBe(
      false,
    );

    // LP match missing LP or conflating MR + LP
    expect(
      ArchiveMatchSchema.safeParse({
        ...canonicalMrMatch,
        rating_type: "LP",
        my_mr_reported: null,
        my_lp_reported: null,
      }).success,
    ).toBe(false);
    expect(
      ArchiveMatchSchema.safeParse({
        ...canonicalMrMatch,
        rating_type: "LP",
        my_mr_reported: 1500,
        my_lp_reported: 24500,
      }).success,
    ).toBe(false);

    // Contradictory result vs round counts
    expect(
      ArchiveMatchSchema.safeParse({
        ...canonicalMrMatch,
        result: MATCH_RESULT.WIN,
        rounds_won: 0,
        rounds_lost: 2,
      }).success,
    ).toBe(false);
    expect(
      ArchiveMatchSchema.safeParse({
        ...canonicalMrMatch,
        result: MATCH_RESULT.LOSS,
        rounds_won: 2,
        rounds_lost: 0,
      }).success,
    ).toBe(false);

    // Same CFN ID for self and opponent
    expect(
      ArchiveMatchSchema.safeParse({ ...canonicalMrMatch, opp_cfn_id: canonicalMrMatch.my_cfn_id })
        .success,
    ).toBe(false);

    // Malformed round finish token
    expect(
      ArchiveMatchSchema.safeParse({
        ...canonicalMrMatch,
        round_finishes: ["X:KO"],
      }).success,
    ).toBe(false);
    expect(
      ArchiveMatchSchema.safeParse({
        ...canonicalMrMatch,
        round_finishes: ["W:INVALID"],
      }).success,
    ).toBe(false);
  });
});

describe("BucklerRawMatchSchema", () => {
  const validRawMatch = {
    replay_id: "3N8K9P2QX",
    replay_battle_type: 1,
    uploaded_at: 1795730400,
    extra_top_field: "ignored",
    player1_info: {
      allow_cross_play: true,
      player: {
        short_id: 1155748759,
        fighter_id: "EdRyuMain",
        platform_name: "Steam",
      },
      character_id: 1,
      character_name: "Ryu",
      character_tool_name: "ryu",
      battle_input_type: 0 as const,
      master_rating: 1684,
      master_rating_ranking: 0,
      league_point: 38210,
      league_rank: 37,
      round_results: [1, 0, 5],
    },
    player2_info: {
      allow_cross_play: true,
      player: {
        short_id: 2948103741,
        fighter_id: "KenMainJP",
      },
      character_id: 10,
      character_tool_name: "ken",
      battle_input_type: 0 as const,
      master_rating: 1702,
      league_point: 41200,
      league_rank: 38,
      round_results: [0, 3, 0],
    },
  };

  test("parses Buckler battlelog match and strips cosmetic extra fields", () => {
    const parsed = BucklerRawMatchSchema.parse(validRawMatch);
    expect(parsed.replay_id).toBe("3N8K9P2QX");
    expect(parsed.player1_info.player.short_id).toBe(1155748759);
    expect("extra_top_field" in parsed).toBe(false);
    expect("allow_cross_play" in parsed.player1_info).toBe(false);

    const nullableFieldsMatch = {
      ...validRawMatch,
      player2_info: {
        ...validRawMatch.player2_info,
        character_name: null,
        character_tool_name: null,
        master_rating_ranking: null,
        league_rank: null,
      },
    };
    const parsedNullable = BucklerRawMatchSchema.parse(nullableFieldsMatch);
    expect(parsedNullable.player2_info.character_tool_name).toBeNull();
    expect(parsedNullable.player2_info.league_rank).toBeNull();
  });

  test("rejects missing replay_id, invalid battle_input_type, or identical players", () => {
    expect(BucklerRawMatchSchema.safeParse({ ...validRawMatch, replay_id: "" }).success).toBe(
      false,
    );
    expect(
      BucklerRawMatchSchema.safeParse({
        ...validRawMatch,
        player1_info: { ...validRawMatch.player1_info, battle_input_type: 9 },
      }).success,
    ).toBe(false);
    expect(
      BucklerRawMatchSchema.safeParse({
        ...validRawMatch,
        player2_info: {
          ...validRawMatch.player2_info,
          player: { short_id: 1155748759, fighter_id: "Clone" },
        },
      }).success,
    ).toBe(false);
  });
});

describe("PrivateNotesSchema", () => {
  test("parses empty object with defaults and full overlay object", () => {
    expect(PrivateNotesSchema.parse({})).toEqual({
      v: 1,
      players: {},
      sessions: {},
      matches: {},
    });

    const fullOverlay = {
      v: 1 as const,
      players: {
        "2948103741": {
          is_rival: true,
          notes: "Always wakes up OD DP after throw tech",
        },
      },
      sessions: {
        sess_20261202_1100_abcd: {
          focus_goal: "Crosscut DP vs Ken jump-ins",
          notes: "Tired after game 22",
        },
      },
      matches: {
        "3N8K9P2QX": {
          tags: ["anti-air-drop", "burnout-win"],
          notes: "Missed SA3 confirm in round 2",
        },
      },
    };

    expect(PrivateNotesSchema.parse(fullOverlay)).toEqual(fullOverlay);
  });

  test("rejects non-numeric CFN ID keys and unknown fields", () => {
    expect(
      PrivateNotesSchema.safeParse({
        players: {
          "not-a-cfn": { is_rival: true },
        },
      }).success,
    ).toBe(false);

    expect(
      PrivateNotesSchema.safeParse({
        players: {
          "0": { is_rival: true },
        },
      }).success,
    ).toBe(false);

    expect(
      PrivateNotesSchema.safeParse({
        players: {
          "012345": { is_rival: true },
        },
      }).success,
    ).toBe(false);

    expect(
      PrivateNotesSchema.safeParse({
        unknown_top_key: {},
      }).success,
    ).toBe(false);

    expect(
      PrivateNotesSchema.safeParse({
        players: {
          "2948103741": { is_rival: true, unexpected: 123 },
        },
      }).success,
    ).toBe(false);
  });
});

describe("RatingSnapshotSchema & PlaySnapshotPayloadSchema", () => {
  test("accepts valid live Ryu snapshot and rejects private keys or unranked sentinels", () => {
    const valid = {
      v: 1,
      captured_at: 1796597000,
      phase_id: 14,
      my_cfn_id: 1155748759,
      my_char_id: "ryu",
      master_rating: 1253,
      master_rating_ranking: 531524,
      league_point: 35172,
      league_rank: 36,
      season_id: 4,
      raw_source: "buckler-play",
    } as const;
    expect(RatingSnapshotSchema.parse(valid)).toEqual(valid);
    expect(RatingSnapshotSchema.safeParse({ ...valid, notes: "private" }).success).toBe(false);
    expect(
      RatingSnapshotSchema.safeParse({
        ...valid,
        master_rating: 0,
        master_rating_ranking: 0,
        league_point: null,
        league_rank: 0,
      }).success,
    ).toBe(false);
  });

  test("PlaySnapshotPayloadSchema strips extra Capcom cosmetic fields", () => {
    const parsed = PlaySnapshotPayloadSchema.parse({
      capturedAt: "2026-12-07T00:00:00Z",
      cfnId: 1155748759,
      seasonId: 4,
      characters: [
        {
          character_id: 1,
          character_tool_name: "ryu",
          character_name: "Ryu",
          character_alpha: "RYU",
          character_sort: 12,
          is_played: true,
          league_info: {
            league_point: 35172,
            league_rank: 36,
            master_league: 36,
            master_rating: 1253,
            master_rating_ranking: 531524,
          },
        },
      ],
    });
    expect(parsed.characters).toHaveLength(1);
    expect(parsed.characters[0]?.league_info.master_rating).toBe(1253);
  });
});

describe("buildBucklerProfileUrl", () => {
  test("builds Buckler profile URLs for valid CFN IDs and locales", () => {
    expect(BUCKLER_BASE_URL).toBe("https://www.streetfighter.com/6/buckler");
    expect(buildBucklerProfileUrl(1155748759)).toBe(
      "https://www.streetfighter.com/6/buckler/en/profile/1155748759",
    );
    expect(buildBucklerProfileUrl(2948103741, "JA")).toBe(
      "https://www.streetfighter.com/6/buckler/ja/profile/2948103741",
    );
    expect(buildBucklerProfileUrl(2948103741, "pt-BR")).toBe(
      "https://www.streetfighter.com/6/buckler/pt-br/profile/2948103741",
    );
    expect(buildBucklerProfileUrl(2948103741, "invalid/locale")).toBe(
      "https://www.streetfighter.com/6/buckler/en/profile/2948103741",
    );
  });

  test("returns null for non-positive, non-integer, or unsafe CFN IDs", () => {
    for (const invalid of [
      0,
      -1,
      12.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(buildBucklerProfileUrl(invalid)).toBeNull();
    }
  });
});

describe("normalizeBucklerMatch & normalizePlaySnapshot hot-path validator parity", () => {
  const validMatch = () => ({
    replay_id: "  ABC123  ",
    replay_battle_type: 1,
    uploaded_at: 1796000000,
    player1_info: {
      player: { short_id: DEFAULT_CFN_ID, fighter_id: "edwardkcyu" },
      character_id: 1,
      character_tool_name: "ryu",
      battle_input_type: 0,
      master_rating: 1500,
      master_rating_ranking: 0,
      league_point: 35000,
      league_rank: 36,
      round_results: [1, 1],
    },
    player2_info: {
      player: { short_id: 2000001, fighter_id: "Opponent" },
      character_id: 10,
      character_tool_name: "ken",
      battle_input_type: 0,
      master_rating: 1500,
      master_rating_ranking: 0,
      league_point: 35000,
      league_rank: 36,
      round_results: [0, 0],
    },
  });

  const makeExtra = (val = 1.5): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const k of BATTLE_STATS_EXTRA_KEYS) out[k] = val;
    return out;
  };

  const validPlay = () => ({
    capturedAt: 1796001000,
    cfnId: DEFAULT_CFN_ID,
    seasonId: 14,
    characters: [
      {
        character_id: 1,
        character_tool_name: "ryu",
        league_info: {
          league_point: 35000,
          league_rank: 36,
          master_rating: 1510,
          master_rating_ranking: 0,
        },
      },
    ],
    battleStats: {
      corner_time_sec: 120.5,
      cornered_time_sec: 95.2,
      rank_match_play_count: 500,
      casual_match_play_count: 10,
      battle_hub_match_play_count: 5,
      custom_room_match_play_count: 2,
      extra: makeExtra(),
    },
  });

  test("trims replay_id and passes ArchiveMatchSchema validation", () => {
    const normalized = normalizeBucklerMatch(validMatch(), {
      phases: phasesJson,
      ingestedAt: 1796000010,
    });
    expect(normalized.replay_id).toBe("ABC123");
    expect(ArchiveMatchSchema.parse(normalized)).toEqual(normalized);
  });

  test("rejects opp_name > 64, rounds_won > 5, and null on optional fields", () => {
    const longOpp = validMatch();
    longOpp.player2_info.player.fighter_id = "x".repeat(65);
    expect(() => normalizeBucklerMatch(longOpp, { phases: phasesJson })).toThrow(/opp_name/);

    const tooManyRounds = validMatch();
    tooManyRounds.player1_info.round_results = [1, 1, 1, 1, 1, 1];
    tooManyRounds.player2_info.round_results = [0, 0, 0, 0, 0, 0];
    expect(() => normalizeBucklerMatch(tooManyRounds, { phases: phasesJson })).toThrow(/rounds/);

    const nullBattleType = { ...validMatch(), replay_battle_type: null };
    expect(() => normalizeBucklerMatch(nullBattleType, { phases: phasesJson })).toThrow(
      /replay_battle_type/,
    );
  });

  test("enforces strict battleStats and extra keys and optional vs nullish parity", () => {
    const ok = normalizePlaySnapshot(validPlay(), { phases: phasesJson });
    expect(ok.snapshots).toHaveLength(1);
    expect(RatingSnapshotSchema.parse(ok.snapshots[0])).toEqual(ok.snapshots[0]!);
    expect(ok.battleStatsSnapshot).not.toBeNull();
    expect(BattleStatsSnapshotSchema.parse(ok.battleStatsSnapshot)).toEqual(
      ok.battleStatsSnapshot!,
    );

    const extraTopKey = validPlay();
    (extraTopKey.battleStats as Record<string, unknown>).unexpected = 1;
    expect(() => normalizePlaySnapshot(extraTopKey, { phases: phasesJson })).toThrow(
      /Invalid playSnapshot/,
    );

    const extraNestedKey = validPlay();
    extraNestedKey.battleStats.extra.unexpected = 1;
    expect(() => normalizePlaySnapshot(extraNestedKey, { phases: phasesJson })).toThrow(
      /Invalid playSnapshot/,
    );

    const missingNestedKey = validPlay();
    delete missingNestedKey.battleStats.extra.stun;
    expect(() => normalizePlaySnapshot(missingNestedKey, { phases: phasesJson })).toThrow(
      /Invalid playSnapshot/,
    );

    const badNum = validPlay();
    badNum.battleStats.corner_time_sec = Number.POSITIVE_INFINITY;
    expect(() => normalizePlaySnapshot(badNum, { phases: phasesJson })).toThrow(/corner_time_sec/);

    const nullCfnId = { ...validPlay(), cfnId: null };
    expect(() => normalizePlaySnapshot(nullCfnId, { phases: phasesJson })).toThrow(/cfnId/);

    const nullSeasonId = { ...validPlay(), seasonId: null };
    expect(normalizePlaySnapshot(nullSeasonId, { phases: phasesJson }).snapshots).toHaveLength(1);
  });
});
