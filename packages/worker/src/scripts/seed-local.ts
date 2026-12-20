import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ArchiveMatchSchema,
  BATTLE_STATS_EXTRA_KEYS,
  BattleStatsSnapshotSchema,
  DEFAULT_CFN_ID,
  DEFAULT_MAIN_CHAR,
  MATCH_RESULT,
  RANK_CODE,
  RatingSnapshotSchema,
  canonicalizeBattleStatsExtra,
  computeMatchRatings,
  estimatedMrDelta,
  formatLocalDateKey,
  localDayEpochBounds,
  sortMatchesChronologically,
  type ArchiveMatch,
  type BattleStatsExtra,
  type BattleStatsSnapshot,
  type ControlType,
  type MatchResult,
  type PhaseDefinition,
  type PlayerSide,
  type RatingSnapshot,
} from "@sf6-stats/shared";
import { DEFAULT_PHASES } from "../phases";

const WORKER_DIR = Bun.fileURLToPath(new URL("../..", import.meta.url));
const PHASE_14_STARTS_AT = 1793491200;
const MIN_EFFECTIVE_NOW_SEC = PHASE_14_STARTS_AT + 10 * 86400;
const DAY_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const OPPONENTS = {
  KEN_ALPHA: { cfnId: 900000001, name: "BOT_KEN_ALPHA", charId: "ken", control: "classic" },
  KEN_PRIME: { cfnId: 900000001, name: "BOT_KEN_PRIME", charId: "ken", control: "classic" },
  CAMMY_BETA: { cfnId: 900000002, name: "BOT_CAMMY_BETA", charId: "cammy", control: "modern" },
  JP_GAMMA: { cfnId: 900000003, name: "BOT_JP_GAMMA", charId: "jp", control: "classic" },
  LUKE_DELTA: { cfnId: 900000004, name: "BOT_LUKE_DELTA", charId: "luke", control: "modern" },
  GUILE_EPSILON: {
    cfnId: 900000005,
    name: "BOT_GUILE_EPSILON",
    charId: "guile",
    control: "classic",
  },
  AKUMA_ZETA: { cfnId: 900000006, name: "BOT_AKUMA_ZETA", charId: "akuma", control: "classic" },
  CHUN_ETA: { cfnId: 900000007, name: "BOT_CHUN_ETA", charId: "chunli", control: "classic" },
  MARISA_THETA: {
    cfnId: 900000008,
    name: "BOT_MARISA_THETA",
    charId: "marisa",
    control: "classic",
  },
} as const satisfies Record<
  string,
  { cfnId: number; name: string; charId: string; control: ControlType }
>;

type OpponentKey = keyof typeof OPPONENTS;

interface MrMatchSpec {
  replayId: string;
  playedAt: number;
  phaseId: number;
  result: MatchResult;
  roundsWon: number;
  roundsLost: number;
  roundFinishes: string[];
  mySide: PlayerSide;
  opp: OpponentKey;
  oppMr: number;
  oppLp: number;
}

export interface LocalSeedOptions {
  nowSec?: number;
  timeZone?: string;
  trackedCfnId?: number;
  primaryCharId?: string;
}

export interface LocalSeedDataset {
  phases: readonly PhaseDefinition[];
  matches: ArchiveMatch[];
  snapshots: RatingSnapshot[];
  battleStatsSnapshots: BattleStatsSnapshot[];
  todayDate: string;
}

function buildSyntheticBattleStatsExtra(step: number): BattleStatsExtra {
  const extra = {} as BattleStatsExtra;
  for (const key of BATTLE_STATS_EXTRA_KEYS) {
    if (key.startsWith("gauge_rate_")) {
      extra[key] = Math.round((4.0 + (step % 3) * 0.2) * 10) / 10;
    } else {
      extra[key] = 10 + step * 2;
    }
  }
  return extra;
}

function sqlLiteral(value: string | number | null | undefined): string {
  if (value === null || value === undefined) {
    return "NULL";
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new RangeError(`Non-finite SQL numeric literal: ${value}`);
    }
    return String(value);
  }
  return `'${value.replace(/'/g, "''")}'`;
}

function shiftCalendarDate(dateKey: string, deltaDays: number): string {
  const match = DAY_DATE_RE.exec(dateKey);
  if (!match) {
    throw new Error(`Invalid YYYY-MM-DD date key: ${dateKey}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  const y = String(shifted.getUTCFullYear()).padStart(4, "0");
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function dayMatchTimestamp(dayKey: string, index: number, timeZone?: string): number {
  const bounds = localDayEpochBounds(dayKey, timeZone);
  return bounds.fromTs + 300 + index * 300;
}

function rankCodeForMr(mr: number): number {
  if (mr >= 1800) return RANK_CODE.ULTIMATE_MASTER;
  if (mr >= 1700) return RANK_CODE.GRAND_MASTER;
  if (mr >= 1600) return RANK_CODE.HIGH_MASTER;
  return RANK_CODE.MASTER;
}

function buildMrSequence(
  specs: readonly MrMatchSpec[],
  startingMr: number,
  trackedCfnId: number,
  primaryCharId: string,
): { matches: ArchiveMatch[]; nextMr: number } {
  let currMr = startingMr;
  const matches: ArchiveMatch[] = [];

  for (const spec of specs) {
    const opp = OPPONENTS[spec.opp];
    const rankCode = rankCodeForMr(currMr);
    const match = ArchiveMatchSchema.parse({
      v: 1,
      replay_id: spec.replayId,
      played_at: spec.playedAt,
      phase_id: spec.phaseId,
      my_cfn_id: trackedCfnId,
      my_char_id: primaryCharId,
      my_control_type: "classic",
      my_side: spec.mySide,
      result: spec.result,
      rounds_won: spec.roundsWon,
      rounds_lost: spec.roundsLost,
      round_finishes: spec.roundFinishes,
      rating_type: "MR",
      my_mr_reported: currMr,
      my_lp_reported: 33000,
      my_rank_code: rankCode,
      opp_cfn_id: opp.cfnId,
      opp_name: opp.name,
      opp_char_id: opp.charId,
      opp_control_type: opp.control,
      opp_mr: spec.oppMr,
      opp_lp: spec.oppLp,
      opp_rank_code: rankCodeForMr(spec.oppMr),
      raw_source: "buckler-ext",
      ingested_at: spec.playedAt + 60,
    });
    matches.push(match);
    currMr += estimatedMrDelta(currMr, spec.oppMr, spec.result);
  }

  return { matches, nextMr: currMr };
}

/**
 * Generates a deterministic, zero-PII synthetic SF6 dataset covering:
 * - Phase 13 -> Phase 14 reset boundary (unsettled P13 tail match so `mr_delta` never leaks across phases)
 * - Mixed MR and LP matches across primary (`ryu`) and secondary (`ken`) characters
 * - Recurring rivals with alias snapshot history (`BOT_KEN_ALPHA` -> `BOT_KEN_PRIME`)
 * - 26 Phase 14 Ryu MR matches across 5 consecutive local calendar days ending on `todayDate` (pagination >= 2 pages)
 * - 1 tail `rating_snapshots` entry settling the newest Phase 14 Ryu MR match via the 6-part Elo gate
 */
export function buildLocalSeedDataset(options: LocalSeedOptions = {}): LocalSeedDataset {
  const trackedCfnId = options.trackedCfnId ?? DEFAULT_CFN_ID;
  const primaryCharId = options.primaryCharId ?? DEFAULT_MAIN_CHAR;
  const timeZone = options.timeZone;
  const rawNowSec = Math.floor(options.nowSec ?? Date.now() / 1000);
  const effectiveNowSec = Math.max(rawNowSec, MIN_EFFECTIVE_NOW_SEC);
  const todayDate = formatLocalDateKey(effectiveNowSec, timeZone);

  const dayMinus4 = shiftCalendarDate(todayDate, -4);
  const dayMinus3 = shiftCalendarDate(todayDate, -3);
  const dayMinus2 = shiftCalendarDate(todayDate, -2);
  const dayMinus1 = shiftCalendarDate(todayDate, -1);

  // 1. Phase 13 Ryu LP matches (2 matches) — mixed LP + MR scope on primary char when phase=all.
  const phase13LpMatches: ArchiveMatch[] = [
    ArchiveMatchSchema.parse({
      v: 1,
      replay_id: "SEED_P13_LP_01",
      played_at: 1793200000,
      phase_id: 13,
      my_cfn_id: trackedCfnId,
      my_char_id: primaryCharId,
      my_control_type: "classic",
      my_side: 1,
      result: MATCH_RESULT.WIN,
      rounds_won: 2,
      rounds_lost: 0,
      round_finishes: ["W:KO", "W:SA3"],
      rating_type: "LP",
      my_mr_reported: null,
      my_lp_reported: 24850,
      my_rank_code: RANK_CODE.DIAMOND_5,
      opp_cfn_id: OPPONENTS.CAMMY_BETA.cfnId,
      opp_name: OPPONENTS.CAMMY_BETA.name,
      opp_char_id: OPPONENTS.CAMMY_BETA.charId,
      opp_control_type: OPPONENTS.CAMMY_BETA.control,
      opp_mr: null,
      opp_lp: 24700,
      opp_rank_code: RANK_CODE.DIAMOND_5,
      raw_source: "buckler-ext",
      ingested_at: 1793200060,
    }),
    ArchiveMatchSchema.parse({
      v: 1,
      replay_id: "SEED_P13_LP_02",
      played_at: 1793200600,
      phase_id: 13,
      my_cfn_id: trackedCfnId,
      my_char_id: primaryCharId,
      my_control_type: "classic",
      my_side: 2,
      result: MATCH_RESULT.WIN,
      rounds_won: 2,
      rounds_lost: 1,
      round_finishes: ["L:KO", "W:OD", "W:CA"],
      rating_type: "LP",
      my_mr_reported: null,
      my_lp_reported: 24920,
      my_rank_code: RANK_CODE.DIAMOND_5,
      opp_cfn_id: OPPONENTS.JP_GAMMA.cfnId,
      opp_name: OPPONENTS.JP_GAMMA.name,
      opp_char_id: OPPONENTS.JP_GAMMA.charId,
      opp_control_type: OPPONENTS.JP_GAMMA.control,
      opp_mr: null,
      opp_lp: 24810,
      opp_rank_code: RANK_CODE.DIAMOND_5,
      raw_source: "buckler-ext",
      ingested_at: 1793200660,
    }),
  ];

  // 2. Phase 13 Ryu MR matches (4 matches) — tail SEED_P13_MR_04 intentionally unsettled (no P13 snapshot).
  const p13MrResult = buildMrSequence(
    [
      {
        replayId: "SEED_P13_MR_01",
        playedAt: 1793300000,
        phaseId: 13,
        result: MATCH_RESULT.WIN,
        roundsWon: 2,
        roundsLost: 0,
        roundFinishes: ["W:KO", "W:P"],
        mySide: 1,
        opp: "KEN_ALPHA",
        oppMr: 1575,
        oppLp: 36200,
      },
      {
        replayId: "SEED_P13_MR_02",
        playedAt: 1793300300,
        phaseId: 13,
        result: MATCH_RESULT.LOSS,
        roundsWon: 1,
        roundsLost: 2,
        roundFinishes: ["W:KO", "L:SA2", "L:KO"],
        mySide: 2,
        opp: "CAMMY_BETA",
        oppMr: 1590,
        oppLp: 35800,
      },
      {
        replayId: "SEED_P13_MR_03",
        playedAt: 1793300600,
        phaseId: 13,
        result: MATCH_RESULT.WIN,
        roundsWon: 2,
        roundsLost: 1,
        roundFinishes: ["L:KO", "W:SA1", "W:SA3"],
        mySide: 1,
        opp: "JP_GAMMA",
        oppMr: 1605,
        oppLp: 37100,
      },
      {
        replayId: "SEED_P13_MR_04",
        playedAt: 1793300900,
        phaseId: 13,
        result: MATCH_RESULT.WIN,
        roundsWon: 2,
        roundsLost: 0,
        roundFinishes: ["W:KO", "W:KO"],
        mySide: 2,
        opp: "KEN_ALPHA",
        oppMr: 1595,
        oppLp: 36400,
      },
    ],
    1580,
    trackedCfnId,
    primaryCharId,
  );

  // 3. Phase 14 Ryu MR matches (26 matches across 5 consecutive local calendar days ending today).
  const p14Specs: MrMatchSpec[] = [
    // today - 4d: 5 matches (3W-2L, green day; starts at 1500 MR after phase reset)
    {
      replayId: "SEED_P14_D1_01",
      playedAt: dayMatchTimestamp(dayMinus4, 0, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.WIN,
      roundsWon: 2,
      roundsLost: 0,
      roundFinishes: ["W:KO", "W:SA3"],
      mySide: 1,
      opp: "KEN_ALPHA",
      oppMr: 1505,
      oppLp: 33200,
    },
    {
      replayId: "SEED_P14_D1_02",
      playedAt: dayMatchTimestamp(dayMinus4, 1, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.LOSS,
      roundsWon: 1,
      roundsLost: 2,
      roundFinishes: ["W:KO", "L:OD", "L:KO"],
      mySide: 2,
      opp: "KEN_ALPHA",
      oppMr: 1510,
      oppLp: 33250,
    },
    {
      replayId: "SEED_P14_D1_03",
      playedAt: dayMatchTimestamp(dayMinus4, 2, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.WIN,
      roundsWon: 2,
      roundsLost: 1,
      roundFinishes: ["L:SA1", "W:KO", "W:CA"],
      mySide: 1,
      opp: "CAMMY_BETA",
      oppMr: 1515,
      oppLp: 32900,
    },
    {
      replayId: "SEED_P14_D1_04",
      playedAt: dayMatchTimestamp(dayMinus4, 3, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.LOSS,
      roundsWon: 0,
      roundsLost: 2,
      roundFinishes: ["L:KO", "L:SA3"],
      mySide: 2,
      opp: "JP_GAMMA",
      oppMr: 1525,
      oppLp: 34100,
    },
    {
      replayId: "SEED_P14_D1_05",
      playedAt: dayMatchTimestamp(dayMinus4, 4, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.WIN,
      roundsWon: 2,
      roundsLost: 0,
      roundFinishes: ["W:P", "W:KO"],
      mySide: 1,
      opp: "LUKE_DELTA",
      oppMr: 1530,
      oppLp: 33500,
    },

    // today - 3d: 5 matches (2W-3L, red day)
    {
      replayId: "SEED_P14_D2_01",
      playedAt: dayMatchTimestamp(dayMinus3, 0, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.LOSS,
      roundsWon: 1,
      roundsLost: 2,
      roundFinishes: ["W:KO", "L:KO", "L:SA3"],
      mySide: 1,
      opp: "KEN_ALPHA",
      oppMr: 1512,
      oppLp: 33300,
    },
    {
      replayId: "SEED_P14_D2_02",
      playedAt: dayMatchTimestamp(dayMinus3, 1, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.LOSS,
      roundsWon: 0,
      roundsLost: 2,
      roundFinishes: ["L:OD", "L:KO"],
      mySide: 2,
      opp: "CAMMY_BETA",
      oppMr: 1495,
      oppLp: 32950,
    },
    {
      replayId: "SEED_P14_D2_03",
      playedAt: dayMatchTimestamp(dayMinus3, 2, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.WIN,
      roundsWon: 2,
      roundsLost: 1,
      roundFinishes: ["L:TO", "W:KO", "W:SA2"],
      mySide: 1,
      opp: "GUILE_EPSILON",
      oppMr: 1520,
      oppLp: 33800,
    },
    {
      replayId: "SEED_P14_D2_04",
      playedAt: dayMatchTimestamp(dayMinus3, 3, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.LOSS,
      roundsWon: 1,
      roundsLost: 2,
      roundFinishes: ["W:KO", "L:KO", "L:CHIP"],
      mySide: 2,
      opp: "JP_GAMMA",
      oppMr: 1500,
      oppLp: 34200,
    },
    {
      replayId: "SEED_P14_D2_05",
      playedAt: dayMatchTimestamp(dayMinus3, 4, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.WIN,
      roundsWon: 2,
      roundsLost: 0,
      roundFinishes: ["W:KO", "W:SA1"],
      mySide: 1,
      opp: "CAMMY_BETA",
      oppMr: 1505,
      oppLp: 33010,
    },

    // today - 2d: 6 matches (4W-2L, green day; 900000001 switches alias -> BOT_KEN_PRIME)
    {
      replayId: "SEED_P14_D3_01",
      playedAt: dayMatchTimestamp(dayMinus2, 0, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.WIN,
      roundsWon: 2,
      roundsLost: 1,
      roundFinishes: ["L:KO", "W:KO", "W:SA3"],
      mySide: 2,
      opp: "KEN_PRIME",
      oppMr: 1520,
      oppLp: 33400,
    },
    {
      replayId: "SEED_P14_D3_02",
      playedAt: dayMatchTimestamp(dayMinus2, 1, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.WIN,
      roundsWon: 2,
      roundsLost: 0,
      roundFinishes: ["W:KO", "W:OD"],
      mySide: 1,
      opp: "KEN_PRIME",
      oppMr: 1528,
      oppLp: 33460,
    },
    {
      replayId: "SEED_P14_D3_03",
      playedAt: dayMatchTimestamp(dayMinus2, 2, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.LOSS,
      roundsWon: 1,
      roundsLost: 2,
      roundFinishes: ["W:SA1", "L:KO", "L:SA3"],
      mySide: 2,
      opp: "LUKE_DELTA",
      oppMr: 1515,
      oppLp: 33600,
    },
    {
      replayId: "SEED_P14_D3_04",
      playedAt: dayMatchTimestamp(dayMinus2, 3, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.WIN,
      roundsWon: 2,
      roundsLost: 0,
      roundFinishes: ["W:KO", "W:KO"],
      mySide: 1,
      opp: "AKUMA_ZETA",
      oppMr: 1545,
      oppLp: 34500,
    },
    {
      replayId: "SEED_P14_D3_05",
      playedAt: dayMatchTimestamp(dayMinus2, 4, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.LOSS,
      roundsWon: 0,
      roundsLost: 2,
      roundFinishes: ["L:P", "L:KO"],
      mySide: 2,
      opp: "LUKE_DELTA",
      oppMr: 1518,
      oppLp: 33660,
    },
    {
      replayId: "SEED_P14_D3_06",
      playedAt: dayMatchTimestamp(dayMinus2, 5, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.WIN,
      roundsWon: 2,
      roundsLost: 1,
      roundFinishes: ["L:KO", "W:SA2", "W:CA"],
      mySide: 1,
      opp: "KEN_PRIME",
      oppMr: 1535,
      oppLp: 33520,
    },

    // today - 1d: 5 matches (3W-2L, green day)
    {
      replayId: "SEED_P14_D4_01",
      playedAt: dayMatchTimestamp(dayMinus1, 0, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.WIN,
      roundsWon: 2,
      roundsLost: 0,
      roundFinishes: ["W:KO", "W:SA3"],
      mySide: 1,
      opp: "CHUN_ETA",
      oppMr: 1530,
      oppLp: 33900,
    },
    {
      replayId: "SEED_P14_D4_02",
      playedAt: dayMatchTimestamp(dayMinus1, 1, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.LOSS,
      roundsWon: 1,
      roundsLost: 2,
      roundFinishes: ["W:KO", "L:SA3", "L:KO"],
      mySide: 2,
      opp: "CAMMY_BETA",
      oppMr: 1522,
      oppLp: 33100,
    },
    {
      replayId: "SEED_P14_D4_03",
      playedAt: dayMatchTimestamp(dayMinus1, 2, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.WIN,
      roundsWon: 2,
      roundsLost: 1,
      roundFinishes: ["L:OD", "W:KO", "W:SA1"],
      mySide: 1,
      opp: "KEN_PRIME",
      oppMr: 1542,
      oppLp: 33600,
    },
    {
      replayId: "SEED_P14_D4_04",
      playedAt: dayMatchTimestamp(dayMinus1, 3, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.LOSS,
      roundsWon: 0,
      roundsLost: 2,
      roundFinishes: ["L:KO", "L:KO"],
      mySide: 2,
      opp: "CHUN_ETA",
      oppMr: 1538,
      oppLp: 33960,
    },
    {
      replayId: "SEED_P14_D4_05",
      playedAt: dayMatchTimestamp(dayMinus1, 4, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.WIN,
      roundsWon: 2,
      roundsLost: 0,
      roundFinishes: ["W:P", "W:SA3"],
      mySide: 1,
      opp: "CAMMY_BETA",
      oppMr: 1548,
      oppLp: 33180,
    },

    // today: 5 matches (3W-2L, green day; ends on a WIN settled by tail rating snapshot)
    {
      replayId: "SEED_P14_TODAY_01",
      playedAt: dayMatchTimestamp(todayDate, 0, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.WIN,
      roundsWon: 2,
      roundsLost: 1,
      roundFinishes: ["L:KO", "W:KO", "W:SA3"],
      mySide: 1,
      opp: "JP_GAMMA",
      oppMr: 1550,
      oppLp: 34400,
    },
    {
      replayId: "SEED_P14_TODAY_02",
      playedAt: dayMatchTimestamp(todayDate, 1, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.LOSS,
      roundsWon: 1,
      roundsLost: 2,
      roundFinishes: ["W:KO", "L:KO", "L:CA"],
      mySide: 2,
      opp: "MARISA_THETA",
      oppMr: 1532,
      oppLp: 33700,
    },
    {
      replayId: "SEED_P14_TODAY_03",
      playedAt: dayMatchTimestamp(todayDate, 2, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.WIN,
      roundsWon: 2,
      roundsLost: 0,
      roundFinishes: ["W:KO", "W:OD"],
      mySide: 1,
      opp: "KEN_PRIME",
      oppMr: 1555,
      oppLp: 33680,
    },
    {
      replayId: "SEED_P14_TODAY_04",
      playedAt: dayMatchTimestamp(todayDate, 3, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.LOSS,
      roundsWon: 0,
      roundsLost: 2,
      roundFinishes: ["L:SA2", "L:KO"],
      mySide: 2,
      opp: "CAMMY_BETA",
      oppMr: 1545,
      oppLp: 33260,
    },
    {
      replayId: "SEED_P14_TODAY_05",
      playedAt: dayMatchTimestamp(todayDate, 4, timeZone),
      phaseId: 14,
      result: MATCH_RESULT.WIN,
      roundsWon: 2,
      roundsLost: 0,
      roundFinishes: ["W:KO", "W:SA3"],
      mySide: 1,
      opp: "KEN_PRIME",
      oppMr: 1562,
      oppLp: 33750,
    },
  ];

  const p14MrResult = buildMrSequence(p14Specs, 1500, trackedCfnId, primaryCharId);

  // 4. Phase 14 secondary character (`ken`) LP matches (4 matches across today - 1d and today).
  const kenLpMatches: ArchiveMatch[] = [
    ArchiveMatchSchema.parse({
      v: 1,
      replay_id: "SEED_P14_KEN_LP_01",
      played_at: dayMatchTimestamp(dayMinus1, 8, timeZone),
      phase_id: 14,
      my_cfn_id: trackedCfnId,
      my_char_id: "ken",
      my_control_type: "classic",
      my_side: 1,
      result: MATCH_RESULT.WIN,
      rounds_won: 2,
      rounds_lost: 0,
      round_finishes: ["W:KO", "W:SA3"],
      rating_type: "LP",
      my_mr_reported: null,
      my_lp_reported: 22400,
      my_rank_code: RANK_CODE.DIAMOND_3,
      opp_cfn_id: OPPONENTS.LUKE_DELTA.cfnId,
      opp_name: OPPONENTS.LUKE_DELTA.name,
      opp_char_id: OPPONENTS.LUKE_DELTA.charId,
      opp_control_type: OPPONENTS.LUKE_DELTA.control,
      opp_mr: null,
      opp_lp: 22350,
      opp_rank_code: RANK_CODE.DIAMOND_3,
      raw_source: "buckler-ext",
      ingested_at: dayMatchTimestamp(dayMinus1, 8, timeZone) + 60,
    }),
    ArchiveMatchSchema.parse({
      v: 1,
      replay_id: "SEED_P14_KEN_LP_02",
      played_at: dayMatchTimestamp(dayMinus1, 9, timeZone),
      phase_id: 14,
      my_cfn_id: trackedCfnId,
      my_char_id: "ken",
      my_control_type: "classic",
      my_side: 2,
      result: MATCH_RESULT.WIN,
      rounds_won: 2,
      rounds_lost: 1,
      round_finishes: ["L:KO", "W:KO", "W:CA"],
      rating_type: "LP",
      my_mr_reported: null,
      my_lp_reported: 22460,
      my_rank_code: RANK_CODE.DIAMOND_3,
      opp_cfn_id: OPPONENTS.MARISA_THETA.cfnId,
      opp_name: OPPONENTS.MARISA_THETA.name,
      opp_char_id: OPPONENTS.MARISA_THETA.charId,
      opp_control_type: OPPONENTS.MARISA_THETA.control,
      opp_mr: null,
      opp_lp: 22510,
      opp_rank_code: RANK_CODE.DIAMOND_3,
      raw_source: "buckler-ext",
      ingested_at: dayMatchTimestamp(dayMinus1, 9, timeZone) + 60,
    }),
    ArchiveMatchSchema.parse({
      v: 1,
      replay_id: "SEED_P14_KEN_LP_03",
      played_at: dayMatchTimestamp(todayDate, 8, timeZone),
      phase_id: 14,
      my_cfn_id: trackedCfnId,
      my_char_id: "ken",
      my_control_type: "classic",
      my_side: 1,
      result: MATCH_RESULT.LOSS,
      rounds_won: 1,
      rounds_lost: 2,
      round_finishes: ["W:KO", "L:SA1", "L:KO"],
      rating_type: "LP",
      my_mr_reported: null,
      my_lp_reported: 22510,
      my_rank_code: RANK_CODE.DIAMOND_3,
      opp_cfn_id: OPPONENTS.CHUN_ETA.cfnId,
      opp_name: OPPONENTS.CHUN_ETA.name,
      opp_char_id: OPPONENTS.CHUN_ETA.charId,
      opp_control_type: OPPONENTS.CHUN_ETA.control,
      opp_mr: null,
      opp_lp: 22620,
      opp_rank_code: RANK_CODE.DIAMOND_3,
      raw_source: "buckler-ext",
      ingested_at: dayMatchTimestamp(todayDate, 8, timeZone) + 60,
    }),
    ArchiveMatchSchema.parse({
      v: 1,
      replay_id: "SEED_P14_KEN_LP_04",
      played_at: dayMatchTimestamp(todayDate, 9, timeZone),
      phase_id: 14,
      my_cfn_id: trackedCfnId,
      my_char_id: "ken",
      my_control_type: "classic",
      my_side: 2,
      result: MATCH_RESULT.WIN,
      rounds_won: 2,
      rounds_lost: 0,
      round_finishes: ["W:KO", "W:SA2"],
      rating_type: "LP",
      my_mr_reported: null,
      my_lp_reported: 22470,
      my_rank_code: RANK_CODE.DIAMOND_3,
      opp_cfn_id: OPPONENTS.CAMMY_BETA.cfnId,
      opp_name: OPPONENTS.CAMMY_BETA.name,
      opp_char_id: OPPONENTS.CAMMY_BETA.charId,
      opp_control_type: OPPONENTS.CAMMY_BETA.control,
      opp_mr: null,
      opp_lp: 22490,
      opp_rank_code: RANK_CODE.DIAMOND_3,
      raw_source: "buckler-ext",
      ingested_at: dayMatchTimestamp(todayDate, 9, timeZone) + 60,
    }),
  ];

  // 5. Tail rating snapshot settling SEED_P14_TODAY_05 through the 6-part Elo gate.
  const lastP14Ryu = p14MrResult.matches[p14MrResult.matches.length - 1]!;
  const settledTailMr = p14MrResult.nextMr;
  const snapshots: RatingSnapshot[] = [
    RatingSnapshotSchema.parse({
      v: 1,
      captured_at: lastP14Ryu.played_at + 120,
      phase_id: 14,
      my_cfn_id: trackedCfnId,
      my_char_id: primaryCharId,
      master_rating: settledTailMr,
      master_rating_ranking: 0,
      league_point: 33500,
      league_rank: rankCodeForMr(settledTailMr),
      season_id: 14,
      raw_source: "buckler-play",
    }),
  ];

  // 6. Synthetic profile-wide battle_stats snapshots (1 Phase 13 + 5 Phase 14 across local days).
  const battleStatsSnapshots: BattleStatsSnapshot[] = [
    {
      capturedAt: 1793301020,
      phaseId: 13,
      cornerTimeSec: 4.1,
      corneredTimeSec: 13.4,
      rank: 3320,
      casual: 3260,
      hub: 105,
      custom: 42,
      seasonId: 13,
    },
    {
      capturedAt: dayMatchTimestamp(dayMinus4, 4, timeZone) + 120,
      phaseId: 14,
      cornerTimeSec: 4.3,
      corneredTimeSec: 13.1,
      rank: 3328,
      casual: 3270,
      hub: 107,
      custom: 43,
      seasonId: 14,
    },
    {
      capturedAt: dayMatchTimestamp(dayMinus3, 4, timeZone) + 120,
      phaseId: 14,
      cornerTimeSec: 4.4,
      corneredTimeSec: 13.2,
      rank: 3333,
      casual: 3278,
      hub: 108,
      custom: 44,
      seasonId: 14,
    },
    {
      capturedAt: dayMatchTimestamp(dayMinus2, 5, timeZone) + 120,
      phaseId: 14,
      cornerTimeSec: 4.6,
      corneredTimeSec: 12.9,
      rank: 3339,
      casual: 3284,
      hub: 109,
      custom: 45,
      seasonId: 14,
    },
    {
      capturedAt: dayMatchTimestamp(dayMinus1, 4, timeZone) + 120,
      phaseId: 14,
      cornerTimeSec: 4.7,
      corneredTimeSec: 12.7,
      rank: 3345,
      casual: 3289,
      hub: 110,
      custom: 45,
      seasonId: 14,
    },
    {
      capturedAt: lastP14Ryu.played_at + 120,
      phaseId: 14,
      cornerTimeSec: 4.8,
      corneredTimeSec: 12.5,
      rank: 3350,
      casual: 3294,
      hub: 111,
      custom: 46,
      seasonId: 14,
    },
  ].map((spec, idx) =>
    BattleStatsSnapshotSchema.parse({
      v: 1,
      captured_at: spec.capturedAt,
      phase_id: spec.phaseId,
      my_cfn_id: trackedCfnId,
      season_id: spec.seasonId,
      corner_time_sec: spec.cornerTimeSec,
      cornered_time_sec: spec.corneredTimeSec,
      rank_match_play_count: spec.rank,
      casual_match_play_count: spec.casual,
      battle_hub_match_play_count: spec.hub,
      custom_room_match_play_count: spec.custom,
      extra: buildSyntheticBattleStatsExtra(idx),
      raw_source: "buckler-play",
    }),
  );

  const matches = sortMatchesChronologically([
    ...phase13LpMatches,
    ...p13MrResult.matches,
    ...p14MrResult.matches,
    ...kenLpMatches,
  ]);

  return {
    phases: DEFAULT_PHASES,
    matches,
    snapshots,
    battleStatsSnapshots,
    todayDate,
  };
}

/**
 * Emits idempotent D1 SQL statements (`INSERT OR IGNORE` for phases/matches and
 * `WHERE NOT EXISTS` for rating snapshots) with precomputed intra-phase MR deltas,
 * cumulative LP deltas, and tail-match Elo settlement.
 */
export function buildLocalSeedSql(options: LocalSeedOptions = {}): string {
  const dataset = buildLocalSeedDataset(options);
  const trackedCfnId = options.trackedCfnId ?? DEFAULT_CFN_ID;
  const primaryCharId = options.primaryCharId ?? DEFAULT_MAIN_CHAR;

  const computed = computeMatchRatings(dataset.matches, {
    trackedCfnId,
    primaryCharId,
    ratingSnapshots: dataset.snapshots,
  });

  const lines: string[] = [
    "-- Generated by packages/worker/src/scripts/seed-local.ts",
    `-- Synthetic zero-PII local D1 fixture (anchor local day: ${dataset.todayDate})`,
    "-- Idempotent: safe to run multiple times without duplicating rows or triggers.",
    "",
  ];

  for (const p of dataset.phases) {
    lines.push(
      `INSERT OR IGNORE INTO phases (phase_id, season, name, patch_version, starts_at, ends_at) VALUES (${sqlLiteral(p.phaseId)}, ${sqlLiteral(p.season)}, ${sqlLiteral(p.name)}, ${sqlLiteral(p.patchVersion)}, ${sqlLiteral(p.startsAt)}, ${sqlLiteral(p.endsAt)});`,
    );
  }

  lines.push("");

  for (let i = 0; i < dataset.matches.length; i += 1) {
    const m = dataset.matches[i]!;
    const r = computed.ratings[i]!;
    const roundFinishesJson = m.round_finishes !== null ? JSON.stringify(m.round_finishes) : null;

    lines.push(
      `INSERT OR IGNORE INTO matches (replay_id, played_at, phase_id, my_cfn_id, my_char_id, my_control_type, my_side, result, rounds_won, rounds_lost, round_finishes, rating_type, my_mr_reported, my_mr_before, my_mr_after, mr_delta, my_lp_reported, my_lp_before, my_lp_after, lp_delta, my_rank_code, opp_cfn_id, opp_name_snapshot, opp_char_id, opp_control_type, opp_mr, opp_lp, opp_rank_code, raw_source, ingested_at) VALUES (${[
        sqlLiteral(m.replay_id),
        sqlLiteral(m.played_at),
        sqlLiteral(m.phase_id),
        sqlLiteral(m.my_cfn_id),
        sqlLiteral(m.my_char_id),
        sqlLiteral(m.my_control_type),
        sqlLiteral(m.my_side),
        sqlLiteral(m.result),
        sqlLiteral(m.rounds_won),
        sqlLiteral(m.rounds_lost),
        sqlLiteral(roundFinishesJson),
        sqlLiteral(m.rating_type),
        sqlLiteral(m.my_mr_reported),
        sqlLiteral(r.myMrBefore),
        sqlLiteral(r.myMrAfter),
        sqlLiteral(r.mrDelta),
        sqlLiteral(m.my_lp_reported),
        sqlLiteral(r.myLpBefore),
        sqlLiteral(r.myLpAfter),
        sqlLiteral(r.lpDelta),
        sqlLiteral(m.my_rank_code),
        sqlLiteral(m.opp_cfn_id),
        sqlLiteral(m.opp_name),
        sqlLiteral(m.opp_char_id),
        sqlLiteral(m.opp_control_type),
        sqlLiteral(m.opp_mr),
        sqlLiteral(m.opp_lp),
        sqlLiteral(m.opp_rank_code),
        sqlLiteral(m.raw_source),
        sqlLiteral(m.ingested_at),
      ].join(", ")});`,
    );
  }

  lines.push("");

  for (const s of dataset.snapshots) {
    lines.push(
      `INSERT INTO rating_snapshots (captured_at, phase_id, my_cfn_id, my_char_id, master_rating, master_rating_ranking, league_point, league_rank, season_id, raw_source) SELECT ${[
        sqlLiteral(s.captured_at),
        sqlLiteral(s.phase_id),
        sqlLiteral(s.my_cfn_id),
        sqlLiteral(s.my_char_id),
        sqlLiteral(s.master_rating),
        sqlLiteral(s.master_rating_ranking),
        sqlLiteral(s.league_point),
        sqlLiteral(s.league_rank),
        sqlLiteral(s.season_id ?? null),
        sqlLiteral(s.raw_source),
      ].join(
        ", ",
      )} WHERE NOT EXISTS (SELECT 1 FROM rating_snapshots WHERE phase_id = ${sqlLiteral(s.phase_id)} AND my_cfn_id = ${sqlLiteral(s.my_cfn_id)} AND my_char_id = ${sqlLiteral(s.my_char_id)} AND master_rating = ${sqlLiteral(s.master_rating)} AND league_point IS ${sqlLiteral(s.league_point)} AND league_rank = ${sqlLiteral(s.league_rank)} AND raw_source = ${sqlLiteral(s.raw_source)});`,
    );
  }

  lines.push("");

  for (const bs of dataset.battleStatsSnapshots) {
    const extraJson = canonicalizeBattleStatsExtra(bs.extra);
    lines.push(
      `INSERT INTO battle_stats_snapshots (captured_at, phase_id, my_cfn_id, season_id, corner_time_sec, cornered_time_sec, rank_match_play_count, casual_match_play_count, battle_hub_match_play_count, custom_room_match_play_count, extra_stats_json, raw_source) SELECT ${[
        sqlLiteral(bs.captured_at),
        sqlLiteral(bs.phase_id),
        sqlLiteral(bs.my_cfn_id),
        sqlLiteral(bs.season_id ?? null),
        sqlLiteral(bs.corner_time_sec),
        sqlLiteral(bs.cornered_time_sec),
        sqlLiteral(bs.rank_match_play_count),
        sqlLiteral(bs.casual_match_play_count),
        sqlLiteral(bs.battle_hub_match_play_count),
        sqlLiteral(bs.custom_room_match_play_count),
        sqlLiteral(extraJson),
        sqlLiteral(bs.raw_source),
      ].join(
        ", ",
      )} WHERE NOT EXISTS (SELECT 1 FROM battle_stats_snapshots WHERE phase_id = ${sqlLiteral(bs.phase_id)} AND my_cfn_id = ${sqlLiteral(bs.my_cfn_id)} AND corner_time_sec = ${sqlLiteral(bs.corner_time_sec)} AND cornered_time_sec = ${sqlLiteral(bs.cornered_time_sec)} AND rank_match_play_count = ${sqlLiteral(bs.rank_match_play_count)} AND casual_match_play_count = ${sqlLiteral(bs.casual_match_play_count)} AND battle_hub_match_play_count = ${sqlLiteral(bs.battle_hub_match_play_count)} AND custom_room_match_play_count = ${sqlLiteral(bs.custom_room_match_play_count)} AND raw_source = ${sqlLiteral(bs.raw_source)});`,
    );
  }

  lines.push("");
  return lines.join("\n");
}

const USAGE = `Usage:
  bun run --cwd packages/worker seed:local [-- <options>]

Options:
  --sql-only            Print generated SQL to stdout instead of executing Wrangler
  --out <path>          Write generated SQL to <path> instead of executing Wrangler
  --dry-run             Validate dataset and print counts without writing or executing Wrangler
  --now <unix-sec>      Anchor Unix timestamp in seconds (defaults to current time)
  --database <name>     Local D1 database name (default: sf6-stats)
  --persist-to <dir>    Pass --persist-to <dir> through to wrangler d1 execute
  -h, --help            Show this help message`;

/** CLI entrypoint for `packages/worker/src/scripts/seed-local.ts`. */
export async function runSeedLocalCli(args: readonly string[]): Promise<number> {
  let sqlOnly = false;
  let dryRun = false;
  let outPath: string | null = null;
  let nowSec: number | undefined;
  let database = "sf6-stats";
  let persistTo: string | null = null;

  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const value = args[i + 1];
    switch (flag) {
      case "-h":
      case "--help":
        console.log(USAGE);
        return 0;
      case "--sql-only":
        sqlOnly = true;
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "--out":
        if (!value) {
          console.error("Missing value for --out");
          return 1;
        }
        outPath = value;
        i += 1;
        break;
      case "--now": {
        if (!value || !/^\d+$/.test(value)) {
          console.error("--now must be a non-negative integer Unix timestamp (seconds)");
          return 1;
        }
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed)) {
          console.error("--now must be a safe integer Unix timestamp (seconds)");
          return 1;
        }
        nowSec = parsed;
        i += 1;
        break;
      }
      case "--database":
        if (!value) {
          console.error("Missing value for --database");
          return 1;
        }
        database = value;
        i += 1;
        break;
      case "--persist-to":
        if (!value) {
          console.error("Missing value for --persist-to");
          return 1;
        }
        persistTo = value;
        i += 1;
        break;
      default:
        console.error(`Unknown argument: ${flag}`);
        console.error(USAGE);
        return 1;
    }
  }

  const options: LocalSeedOptions = nowSec !== undefined ? { nowSec } : {};
  const dataset = buildLocalSeedDataset(options);
  const sql = buildLocalSeedSql(options);

  if (dryRun) {
    console.log(
      `Dry run OK: ${dataset.matches.length} synthetic matches, ${dataset.snapshots.length} rating snapshot(s), ${dataset.battleStatsSnapshots.length} battle_stats snapshot(s), anchor day ${dataset.todayDate}`,
    );
    return 0;
  }

  if (outPath !== null) {
    await Bun.write(outPath, sql);
    console.log(
      `Wrote local D1 seed SQL (${dataset.matches.length} matches, ${dataset.snapshots.length} snapshot(s), ${dataset.battleStatsSnapshots.length} battle_stats snapshot(s), anchor day ${dataset.todayDate}) to ${outPath}`,
    );
    return 0;
  }

  if (sqlOnly) {
    process.stdout.write(sql);
    return 0;
  }

  const tmpDir = await mkdtemp(join(tmpdir(), "sf6-seed-local-"));
  const tmpSqlPath = join(tmpDir, "seed-local.sql");
  try {
    await Bun.write(tmpSqlPath, sql);
    const wranglerArgs = [
      "bunx",
      "wrangler",
      "d1",
      "execute",
      database,
      "--local",
      `--file=${tmpSqlPath}`,
    ];
    if (persistTo !== null) {
      wranglerArgs.push("--persist-to", persistTo);
    }

    const proc = Bun.spawnSync(wranglerArgs, {
      cwd: WORKER_DIR,
      stdout: "inherit",
      stderr: "inherit",
    });

    if (proc.exitCode !== 0) {
      console.error(
        `Failed to seed local D1 '${database}' (exit ${proc.exitCode ?? 1}). Ensure migrations are applied first: bun run --cwd packages/worker migrate:local`,
      );
      return proc.exitCode ?? 1;
    }

    console.log(
      `Seeded local D1 '${database}' with ${dataset.matches.length} synthetic matches, ${dataset.snapshots.length} rating snapshot(s), ${dataset.battleStatsSnapshots.length} battle_stats snapshot(s) (anchor day ${dataset.todayDate}).`,
    );
    return 0;
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const code = await runSeedLocalCli(process.argv.slice(2));
  process.exit(code);
}
