import { describe, expect, test } from "bun:test";
import {
  BATTLE_STATS_EXTRA_KEYS,
  type BattleStatsExtra,
  type PhaseDefinition,
  BattleStatsExtraSchema,
  BattleStatsPayloadSchema,
  BattleStatsSnapshotSchema,
  PlaySnapshotPayloadSchema,
  canonicalizeBattleStatsExtra,
  computeCornerMetrics,
  computeSnapshotModeDeltas,
  extractPlaySnapshotFromPayload,
  normalizePlaySnapshot,
  parseRawBucklerBattleStats,
} from "../src";

/** Live CFN 1155748759 `pageProps.play.battle_stats` calibration fixture. */
const LIVE_BATTLE_STATS_FIXTURE = {
  battle_hub_match_play_count: 111,
  casual_match_play_count: 3294,
  corner_time: 4.8,
  cornered_time: 12.5,
  custom_room_match_play_count: 46,
  drive_impact: 0.2,
  drive_impact_to_drive_impact: 0.1,
  drive_parry: 1.2,
  drive_reversal: 0,
  gauge_rate_ca: 0.25,
  gauge_rate_drive_arts: 0.1512,
  gauge_rate_drive_guard: 0.1555,
  gauge_rate_drive_impact: 0.0105,
  gauge_rate_drive_other: 0.3059,
  gauge_rate_drive_reversal: 0.0016,
  gauge_rate_drive_rush_from_cancel: 0.2747,
  gauge_rate_drive_rush_from_parry: 0.1003,
  gauge_rate_sa_lv1: 0.375,
  gauge_rate_sa_lv2: 0,
  gauge_rate_sa_lv3: 0.375,
  just_parry: 0.1,
  punish_counter: 0.1,
  rank_match_play_count: 3358,
  received_drive_impact: 0.4,
  received_drive_impact_to_drive_impact: 0,
  received_punish_counter: 0.2,
  received_stun: 0.1,
  received_throw_count: 3,
  received_throw_drive_parry: 0.2,
  rival_ai_achieved_challenge_count: 8,
  rival_ai_highest_league_rank: 36,
  stun: 0,
  target_clear_count: 115,
  throw_count: 2.4,
  throw_drive_parry: 0.3,
  throw_tech: 0.4,
  total_all_character_play_point: 244164,
  rival_ai_highest_league_rank_txt: "Master",
};

const TEST_PHASES: readonly PhaseDefinition[] = [
  {
    phaseId: 14,
    season: 4,
    name: "Phase 14",
    patchVersion: "4.02",
    startsAt: 1793491200,
    endsAt: null,
    startsAtIso: "2026-11-01T00:00:00Z",
    endsAtIso: null,
  },
];

describe("playStats helpers & battle_stats schemas", () => {
  test("BATTLE_STATS_EXTRA_KEYS contains exactly 27 sorted keys", () => {
    expect(BATTLE_STATS_EXTRA_KEYS).toHaveLength(27);
    const sorted = [...BATTLE_STATS_EXTRA_KEYS].sort();
    expect([...BATTLE_STATS_EXTRA_KEYS]).toEqual(sorted);
  });

  test("computeCornerMetrics handles live calibration, parity, zero-sum, -0, and invalid inputs", () => {
    expect(computeCornerMetrics(4.8, 12.5)).toEqual({
      cornerDiffSec: -7.7,
      cornerSharePct: 27.7,
    });
    expect(computeCornerMetrics(10, 10)).toEqual({
      cornerDiffSec: 0,
      cornerSharePct: 50,
    });
    expect(computeCornerMetrics(0, 0)).toEqual({
      cornerDiffSec: 0,
      cornerSharePct: null,
    });
    const zeroNeg = computeCornerMetrics(-0, -0);
    expect(Object.is(zeroNeg.cornerDiffSec, 0)).toBe(true);
    expect(zeroNeg.cornerSharePct).toBeNull();

    expect(() => computeCornerMetrics(-1, 5)).toThrow(RangeError);
    expect(() => computeCornerMetrics(5, Number.NaN)).toThrow(RangeError);
    expect(() => computeCornerMetrics(Number.POSITIVE_INFINITY, 5)).toThrow(RangeError);
  });

  test("computeSnapshotModeDeltas handles first snapshot, normal growth, and negative clamps", () => {
    const base = {
      corner_time_sec: 4.8,
      cornered_time_sec: 12.5,
      rank_match_play_count: 3358,
      casual_match_play_count: 3294,
      battle_hub_match_play_count: 111,
      custom_room_match_play_count: 46,
    };

    expect(computeSnapshotModeDeltas(base, null)).toEqual({
      totalDelta: null,
      rankDelta: null,
      casualDelta: null,
      battleHubDelta: null,
      customRoomDelta: null,
      cornerTimeDelta: null,
      corneredTimeDelta: null,
      cornerDiffDelta: null,
    });

    const next = {
      corner_time_sec: 5.4,
      cornered_time_sec: 11.9,
      rank_match_play_count: 3364,
      casual_match_play_count: 3299,
      battle_hub_match_play_count: 112,
      custom_room_match_play_count: 46,
    };
    expect(computeSnapshotModeDeltas(next, base)).toEqual({
      totalDelta: 12,
      rankDelta: 6,
      casualDelta: 5,
      battleHubDelta: 1,
      customRoomDelta: 0,
      cornerTimeDelta: 0.6,
      corneredTimeDelta: -0.6,
      cornerDiffDelta: 1.2,
    });

    const resetLike = {
      ...next,
      casual_match_play_count: 3290,
    };
    const clamped = computeSnapshotModeDeltas(resetLike, base);
    expect(clamped.casualDelta).toBeNull();
    expect(clamped.totalDelta).toBeNull();
    expect(clamped.rankDelta).toBe(6);
  });

  test("canonicalizeBattleStatsExtra is key-order independent and normalizes -0", () => {
    const parsed = parseRawBucklerBattleStats(LIVE_BATTLE_STATS_FIXTURE);
    expect(parsed).not.toBeNull();

    const reversedEntries = Object.entries(parsed!.extra).reverse();
    const reversed = Object.fromEntries(reversedEntries) as BattleStatsExtra;
    reversed.stun = -0;

    const a = canonicalizeBattleStatsExtra(parsed!.extra);
    const b = canonicalizeBattleStatsExtra(reversed);
    expect(a).toBe(b);
    expect(a).not.toContain("-0");
  });

  test("parseRawBucklerBattleStats strips cosmetic/AI/text fields and rejects invalid shapes", () => {
    const parsed = parseRawBucklerBattleStats(LIVE_BATTLE_STATS_FIXTURE);
    expect(parsed).not.toBeNull();
    expect(parsed!.corner_time_sec).toBe(4.8);
    expect(parsed!.cornered_time_sec).toBe(12.5);
    expect(parsed!.rank_match_play_count).toBe(3358);
    expect(parsed!.casual_match_play_count).toBe(3294);
    expect(parsed!.battle_hub_match_play_count).toBe(111);
    expect(parsed!.custom_room_match_play_count).toBe(46);
    expect(Object.keys(parsed!.extra).sort()).toEqual([...BATTLE_STATS_EXTRA_KEYS]);
    expect("rival_ai_highest_league_rank_txt" in parsed!.extra).toBe(false);
    expect("target_clear_count" in parsed!.extra).toBe(false);
    expect("total_all_character_play_point" in parsed!.extra).toBe(false);

    expect(parseRawBucklerBattleStats(null)).toBeNull();
    expect(parseRawBucklerBattleStats([])).toBeNull();
    expect(parseRawBucklerBattleStats({ ...LIVE_BATTLE_STATS_FIXTURE, corner_time: -0.1 })).toBe(
      null,
    );
    expect(
      parseRawBucklerBattleStats({
        ...LIVE_BATTLE_STATS_FIXTURE,
        rank_match_play_count: 12.5,
      }),
    ).toBeNull();
    expect(parseRawBucklerBattleStats({ ...LIVE_BATTLE_STATS_FIXTURE, stun: "0" })).toBeNull();
    const missingExtra = { ...LIVE_BATTLE_STATS_FIXTURE } as Record<string, unknown>;
    delete missingExtra.throw_tech;
    expect(parseRawBucklerBattleStats(missingExtra)).toBeNull();
  });

  test("Zod schemas enforce strict validation and integrate with normalizePlaySnapshot", () => {
    const battleStats = parseRawBucklerBattleStats(LIVE_BATTLE_STATS_FIXTURE)!;

    expect(() => BattleStatsExtraSchema.parse(battleStats.extra)).not.toThrow();
    expect(() =>
      BattleStatsExtraSchema.parse({ ...battleStats.extra, extra_unknown: 1 }),
    ).toThrow();
    expect(() => BattleStatsPayloadSchema.parse(battleStats)).not.toThrow();
    expect(() =>
      BattleStatsPayloadSchema.parse({ ...battleStats, target_clear_count: 115 }),
    ).toThrow();

    const rawPlayPage = {
      capturedAt: "2026-12-20T08:00:00.000Z",
      pageProps: {
        sid: "1155748759",
        play: {
          current_season_id: 14,
          battle_stats: LIVE_BATTLE_STATS_FIXTURE,
          character_league_infos: [
            {
              character_id: 1,
              character_tool_name: "ryu",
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
        },
      },
    };

    const extracted = extractPlaySnapshotFromPayload(rawPlayPage);
    expect(() => PlaySnapshotPayloadSchema.parse(extracted)).not.toThrow();

    const normalized = normalizePlaySnapshot(extracted, {
      phases: TEST_PHASES,
      trackedCfnId: 1155748759,
    });
    expect(normalized.snapshots).toHaveLength(1);
    expect(normalized.battleStatsSnapshot).not.toBeNull();
    expect(() => BattleStatsSnapshotSchema.parse(normalized.battleStatsSnapshot)).not.toThrow();
    expect(normalized.battleStatsSnapshot!.corner_time_sec).toBe(4.8);
    expect(normalized.battleStatsSnapshot!.cornered_time_sec).toBe(12.5);
    expect(normalized.battleStatsSnapshot!.season_id).toBe(14);
    expect(normalized.battleStatsSnapshot!.raw_source).toBe("buckler-play");

    const withoutBattleStats = normalizePlaySnapshot(
      {
        capturedAt: "2026-12-20T08:00:00.000Z",
        cfnId: 1155748759,
        characters: [],
      },
      { phases: TEST_PHASES, trackedCfnId: 1155748759 },
    );
    expect(withoutBattleStats.battleStatsSnapshot).toBeNull();
  });
});
