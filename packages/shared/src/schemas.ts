import { z } from "zod";
import {
  CONTROL_TYPES,
  MATCH_RESULT,
  MAX_RANK_CODE,
  MIN_RANK_CODE,
  RANKED_CONTROL_TYPES,
  RATING_SNAPSHOT_SOURCES,
  RATING_TYPES,
  RAW_SOURCES,
  ROUND_FINISH_REGEX,
} from "./constants";

/** Validates an individual round-finish token such as `"W:SA3"` or `"L:KO"`. */
export const RoundFinishSchema = z.string().regex(ROUND_FINISH_REGEX, "Invalid round finish token");

/**
 * Strict schema for canonical match rows persisted in public `data/archive/phase_XX.jsonl`.
 * Uses `.strict()` so personal `notes`, `tags`, or unmodeled properties can never leak
 * into committed public archive files.
 */
export const ArchiveMatchSchema = z
  .object({
    v: z.literal(1),
    replay_id: z.string().trim().min(1).max(64),
    played_at: z.number().int().nonnegative(),
    phase_id: z.number().int().nonnegative(),
    my_cfn_id: z.number().int().positive(),
    my_char_id: z
      .string()
      .min(1)
      .regex(/^[a-z0-9_-]+$/),
    my_control_type: z.enum(RANKED_CONTROL_TYPES),
    my_side: z.union([z.literal(1), z.literal(2)]).nullable(),
    result: z.union([z.literal(0), z.literal(1), z.literal(2)]),
    rounds_won: z.number().int().min(0).max(5),
    rounds_lost: z.number().int().min(0).max(5),
    round_finishes: z.array(RoundFinishSchema).max(7).nullable(),
    rating_type: z.enum(RATING_TYPES),
    my_mr_reported: z.number().int().min(0).nullable(),
    // Master players may retain a cumulative LP snapshot or null when rating_type is MR; LP matches require my_mr_reported === null.
    my_lp_reported: z.number().int().min(0).nullable(),
    my_rank_code: z.number().int().min(MIN_RANK_CODE).max(MAX_RANK_CODE),
    opp_cfn_id: z.number().int().positive(),
    opp_name: z.string().min(1).max(64),
    opp_char_id: z
      .string()
      .min(1)
      .regex(/^[a-z0-9_-]+$/),
    opp_control_type: z.enum(CONTROL_TYPES),
    opp_mr: z.number().int().min(0).nullable(),
    opp_lp: z.number().int().min(0).nullable(),
    opp_rank_code: z.number().int().min(MIN_RANK_CODE).max(MAX_RANK_CODE).nullable(),
    raw_source: z.enum(RAW_SOURCES),
    ingested_at: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((match, ctx) => {
    if (match.rating_type === "MR") {
      if (match.my_mr_reported === null || match.my_mr_reported <= 0) {
        ctx.addIssue({
          code: "custom",
          path: ["my_mr_reported"],
          message: "my_mr_reported must be a positive integer when rating_type is MR",
        });
      }
    } else {
      if (match.my_lp_reported === null) {
        ctx.addIssue({
          code: "custom",
          path: ["my_lp_reported"],
          message: "my_lp_reported must be non-null when rating_type is LP",
        });
      }
      if (match.my_mr_reported !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["my_mr_reported"],
          message: "my_mr_reported must be null when rating_type is LP",
        });
      }
    }

    if (match.result === MATCH_RESULT.WIN && match.rounds_won < match.rounds_lost) {
      ctx.addIssue({
        code: "custom",
        path: ["rounds_won"],
        message: "rounds_won cannot be less than rounds_lost on a WIN",
      });
    }

    if (match.result === MATCH_RESULT.LOSS && match.rounds_lost < match.rounds_won) {
      ctx.addIssue({
        code: "custom",
        path: ["rounds_lost"],
        message: "rounds_lost cannot be less than rounds_won on a LOSS",
      });
    }

    if (match.my_cfn_id === match.opp_cfn_id) {
      ctx.addIssue({
        code: "custom",
        path: ["opp_cfn_id"],
        message: "opp_cfn_id must differ from my_cfn_id",
      });
    }
  });

/** Schema for a player identity block inside a Buckler battlelog entry. */
export const BucklerPlayerIdentitySchema = z.object({
  short_id: z.number().int().positive(),
  fighter_id: z.string().min(1),
});

/**
 * Schema for `player1_info` / `player2_info` inside Buckler's Next.js battlelog payloads.
 * Extra Capcom cosmetic fields are stripped cleanly by default `z.object()`.
 */
export const BucklerPlayerInfoSchema = z.object({
  player: BucklerPlayerIdentitySchema,
  character_id: z.number().int().positive(),
  character_name: z.string().nullish(),
  character_tool_name: z.string().min(1).nullish(),
  battle_input_type: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  master_rating: z.number().int().min(0),
  master_rating_ranking: z.number().int().min(0).nullish(),
  league_point: z.number().int().min(0),
  league_rank: z.number().int().min(MIN_RANK_CODE).max(MAX_RANK_CODE).nullish(),
  round_results: z.array(z.number().int().min(0)),
});

/** Schema for an individual raw match object captured from Buckler's Boot Camp battlelog. */
export const BucklerRawMatchSchema = z
  .object({
    replay_id: z.string().trim().min(1).max(64),
    replay_battle_type: z.number().int().optional(),
    uploaded_at: z.number().int().positive(),
    player1_info: BucklerPlayerInfoSchema,
    player2_info: BucklerPlayerInfoSchema,
  })
  .superRefine((raw, ctx) => {
    if (raw.player1_info.player.short_id === raw.player2_info.player.short_id) {
      ctx.addIssue({
        code: "custom",
        path: ["player2_info", "player", "short_id"],
        message: "player1_info and player2_info must have distinct short_id values",
      });
    }
  });

/** Private per-player rival flag and notes stored in git-ignored `data/private/notes.json`. */
export const PlayerNoteEntrySchema = z
  .object({
    is_rival: z.boolean().optional(),
    notes: z.string().max(2000).optional(),
  })
  .strict();

/** Private per-session focus goal and notes stored in git-ignored `data/private/notes.json`. */
export const SessionNoteEntrySchema = z
  .object({
    focus_goal: z.string().max(500).optional(),
    notes: z.string().max(2000).optional(),
  })
  .strict();

/** Private per-match tags and notes stored in git-ignored `data/private/notes.json`. */
export const MatchNoteEntrySchema = z
  .object({
    tags: z.array(z.string().trim().min(1).max(48)).max(20).optional(),
    notes: z.string().max(2000).optional(),
  })
  .strict();

/** Strict schema for local-only `data/private/notes.json` overlay merged during `sf6 rebuild`. */
export const PrivateNotesSchema = z
  .object({
    v: z.literal(1).default(1),
    players: z.record(z.string().regex(/^[1-9]\d*$/), PlayerNoteEntrySchema).default({}),
    sessions: z.record(z.string().min(1), SessionNoteEntrySchema).default({}),
    matches: z.record(z.string().min(1), MatchNoteEntrySchema).default({}),
  })
  .strict();

/**
 * Strict schema for canonical per-character rating snapshots persisted in
 * public `data/archive/rating_snapshots.jsonl`.
 */
export const RatingSnapshotSchema = z
  .object({
    v: z.literal(1),
    captured_at: z.number().int().nonnegative(),
    phase_id: z.number().int().nonnegative(),
    my_cfn_id: z.number().int().positive(),
    my_char_id: z
      .string()
      .min(1)
      .regex(/^[a-z0-9_-]+$/),
    master_rating: z.number().int().min(0),
    master_rating_ranking: z.number().int().min(0),
    league_point: z.number().int().min(0).nullable(),
    league_rank: z.number().int().min(MIN_RANK_CODE).max(MAX_RANK_CODE),
    season_id: z.number().int().nonnegative().nullable().optional(),
    raw_source: z.enum(RATING_SNAPSHOT_SOURCES),
  })
  .strict()
  .superRefine((snapshot, ctx) => {
    if (snapshot.master_rating === 0 && snapshot.league_point === null) {
      ctx.addIssue({
        code: "custom",
        path: ["master_rating"],
        message: "Unranked snapshot (master_rating === 0 and league_point === null) is not allowed",
      });
    }
  });

/** Schema for `league_info` inside Buckler `/play.json` `character_league_infos` entries. */
export const PlayLeagueInfoSchema = z.object({
  league_point: z.number().int(),
  league_rank: z.number().int().min(MIN_RANK_CODE).max(MAX_RANK_CODE),
  master_league: z.number().int().min(0).max(MAX_RANK_CODE).optional(),
  master_rating: z.number().int().min(0),
  master_rating_ranking: z.number().int().min(0).optional(),
});

/** Schema for an individual character entry in Buckler `/play.json` `character_league_infos`. */
export const PlayCharacterLeagueSchema = z.object({
  character_id: z.number().int().positive(),
  character_tool_name: z.string().min(1).nullish(),
  character_name: z.string().nullish(),
  is_played: z.boolean().optional(),
  league_info: PlayLeagueInfoSchema,
});

const nonNegativeFiniteNumber = z.number().finite().min(0);

/** Strict schema for the 27 numeric sibling telemetry fields in Buckler `battle_stats`. */
export const BattleStatsExtraSchema = z
  .object({
    drive_impact: nonNegativeFiniteNumber,
    drive_impact_to_drive_impact: nonNegativeFiniteNumber,
    drive_parry: nonNegativeFiniteNumber,
    drive_reversal: nonNegativeFiniteNumber,
    gauge_rate_ca: nonNegativeFiniteNumber,
    gauge_rate_drive_arts: nonNegativeFiniteNumber,
    gauge_rate_drive_guard: nonNegativeFiniteNumber,
    gauge_rate_drive_impact: nonNegativeFiniteNumber,
    gauge_rate_drive_other: nonNegativeFiniteNumber,
    gauge_rate_drive_reversal: nonNegativeFiniteNumber,
    gauge_rate_drive_rush_from_cancel: nonNegativeFiniteNumber,
    gauge_rate_drive_rush_from_parry: nonNegativeFiniteNumber,
    gauge_rate_sa_lv1: nonNegativeFiniteNumber,
    gauge_rate_sa_lv2: nonNegativeFiniteNumber,
    gauge_rate_sa_lv3: nonNegativeFiniteNumber,
    just_parry: nonNegativeFiniteNumber,
    punish_counter: nonNegativeFiniteNumber,
    received_drive_impact: nonNegativeFiniteNumber,
    received_drive_impact_to_drive_impact: nonNegativeFiniteNumber,
    received_punish_counter: nonNegativeFiniteNumber,
    received_stun: nonNegativeFiniteNumber,
    received_throw_count: nonNegativeFiniteNumber,
    received_throw_drive_parry: nonNegativeFiniteNumber,
    stun: nonNegativeFiniteNumber,
    throw_count: nonNegativeFiniteNumber,
    throw_drive_parry: nonNegativeFiniteNumber,
    throw_tech: nonNegativeFiniteNumber,
  })
  .strict();

/** Strict schema for normalized Buckler `battle_stats` attached to `playSnapshot`. */
export const BattleStatsPayloadSchema = z
  .object({
    corner_time_sec: nonNegativeFiniteNumber,
    cornered_time_sec: nonNegativeFiniteNumber,
    rank_match_play_count: z.number().int().min(0),
    casual_match_play_count: z.number().int().min(0),
    battle_hub_match_play_count: z.number().int().min(0),
    custom_room_match_play_count: z.number().int().min(0),
    extra: BattleStatsExtraSchema,
  })
  .strict();

/** Strict schema for canonical `battle_stats_snapshots` records exported or stored per capture. */
export const BattleStatsSnapshotSchema = z
  .object({
    v: z.literal(1),
    captured_at: z.number().int().nonnegative(),
    phase_id: z.number().int().nonnegative(),
    my_cfn_id: z.number().int().positive(),
    season_id: z.number().int().nonnegative().nullable().optional(),
    corner_time_sec: nonNegativeFiniteNumber,
    cornered_time_sec: nonNegativeFiniteNumber,
    rank_match_play_count: z.number().int().min(0),
    casual_match_play_count: z.number().int().min(0),
    battle_hub_match_play_count: z.number().int().min(0),
    custom_room_match_play_count: z.number().int().min(0),
    extra: BattleStatsExtraSchema,
    raw_source: z.enum(RATING_SNAPSHOT_SOURCES),
  })
  .strict();

/** Schema for the normalized `playSnapshot` object attached to capture batches or standalone payloads. */
export const PlaySnapshotPayloadSchema = z.object({
  capturedAt: z.union([z.number().int().nonnegative(), z.string().min(1)]),
  cfnId: z.number().int().positive().optional(),
  seasonId: z.number().int().nonnegative().nullish(),
  characters: z.array(PlayCharacterLeagueSchema),
  battleStats: BattleStatsPayloadSchema.optional(),
});

export type ArchiveMatch = z.infer<typeof ArchiveMatchSchema>;
export type BucklerPlayerInfo = z.infer<typeof BucklerPlayerInfoSchema>;
export type BucklerRawMatch = z.infer<typeof BucklerRawMatchSchema>;
export type RatingSnapshot = z.infer<typeof RatingSnapshotSchema>;
export type BattleStatsSnapshot = z.infer<typeof BattleStatsSnapshotSchema>;
export type PlayLeagueInfo = z.infer<typeof PlayLeagueInfoSchema>;
export type PlayCharacterLeague = z.infer<typeof PlayCharacterLeagueSchema>;
export type PlaySnapshotPayload = z.infer<typeof PlaySnapshotPayloadSchema>;
export type PlayerNoteEntry = z.infer<typeof PlayerNoteEntrySchema>;
export type SessionNoteEntry = z.infer<typeof SessionNoteEntrySchema>;
export type MatchNoteEntry = z.infer<typeof MatchNoteEntrySchema>;
export type PrivateNotes = z.infer<typeof PrivateNotesSchema>;
export type PrivateNotesInput = z.input<typeof PrivateNotesSchema>;
