import {
  MATCH_RESULT,
  SET_MAX_GAP_SECONDS,
  type ArchiveMatch,
  type SetOutcome,
} from "@sf6-stats/shared";
import type { MatchRatingDelta } from "./ratings";

/** Reconstructed FT2 (Best-of-3) set summary matching the `sets` SQLite table. */
export interface SetAggregate {
  setId: string;
  phaseId: number;
  sessionId: string;
  playedAt: number;
  myCharId: string;
  oppCfnId: number;
  oppCharId: string;
  oppControlType: ArchiveMatch["opp_control_type"];
  setOutcome: SetOutcome;
  gamesCount: number;
  gamesWon: number;
  gamesLost: number;
  draws: number;
  lastPlayedAt: number;
  netMrDelta: number;
  netLpDelta: number;
}

/** Per-match assignment linking a match to its enclosing `set_id` and `game_in_set` (1..3). */
export interface MatchSetAssignment {
  setId: string;
  gameInSet: 1 | 2 | 3;
}

/** Options configuring Best-of-3 FT2 set reconstruction. */
export interface BuildFt2SetsOptions {
  setMaxGapSeconds?: number;
}

/** Output of `buildFt2Sets` with `matchSets` index-aligned to `sortedMatches`. */
export interface BuildFt2SetsResult {
  sets: SetAggregate[];
  matchSets: MatchSetAssignment[];
}

/**
 * Classifies an FT2 set outcome, separating completed 2-win sets (`WIN`/`LOSS`),
 * single-game one-and-dones (`ONE_AND_DONE_WIN`/`ONE_AND_DONE_LOSS`), and incomplete/draw sets (`DRAW`).
 */
export function classifySetOutcome(counts: {
  gamesCount: number;
  gamesWon: number;
  gamesLost: number;
}): SetOutcome {
  if (counts.gamesWon === 2) {
    return "WIN";
  }
  if (counts.gamesLost === 2) {
    return "LOSS";
  }
  if (counts.gamesCount === 1 && counts.gamesWon === 1) {
    return "ONE_AND_DONE_WIN";
  }
  if (counts.gamesCount === 1 && counts.gamesLost === 1) {
    return "ONE_AND_DONE_LOSS";
  }
  return "DRAW";
}

/**
 * Groups consecutive matches within the same `session_id` and `phase_id` into Best-of-3
 * FT2 sets when facing the same opponent (`opp_cfn_id`), character, and control type
 * within `setMaxGapSeconds` (default 600s / 10 minutes), capped at 2 wins or 3 games.
 */
export function buildFt2Sets(
  sortedMatches: readonly ArchiveMatch[],
  matchSessionIds: readonly string[],
  ratings: readonly MatchRatingDelta[],
  options: BuildFt2SetsOptions = {},
): BuildFt2SetsResult {
  const setMaxGapSeconds = options.setMaxGapSeconds ?? SET_MAX_GAP_SECONDS;
  if (!Number.isInteger(setMaxGapSeconds) || setMaxGapSeconds < 0) {
    throw new RangeError(
      `setMaxGapSeconds must be a non-negative integer, received ${setMaxGapSeconds}`,
    );
  }
  if (matchSessionIds.length !== sortedMatches.length) {
    throw new RangeError(
      `matchSessionIds length (${matchSessionIds.length}) must match sortedMatches length (${sortedMatches.length})`,
    );
  }
  if (ratings.length !== sortedMatches.length) {
    throw new RangeError(
      `ratings length (${ratings.length}) must match sortedMatches length (${sortedMatches.length})`,
    );
  }

  const sets: SetAggregate[] = [];
  const matchSets: MatchSetAssignment[] = new Array<MatchSetAssignment>(sortedMatches.length);
  const activeSetByChar = new Map<string, SetAggregate>();

  for (let i = 0; i < sortedMatches.length; i += 1) {
    const match = sortedMatches[i]!;
    const sessionId = matchSessionIds[i]!;
    const rating = ratings[i]!;
    const charKey = `${match.my_cfn_id}:${match.my_char_id}`;

    const prevSet = activeSetByChar.get(charKey);
    const canContinueSet =
      prevSet !== undefined &&
      prevSet.sessionId === sessionId &&
      prevSet.phaseId === match.phase_id &&
      prevSet.oppCfnId === match.opp_cfn_id &&
      prevSet.myCharId === match.my_char_id &&
      prevSet.oppCharId === match.opp_char_id &&
      prevSet.oppControlType === match.opp_control_type &&
      match.played_at - prevSet.lastPlayedAt <= setMaxGapSeconds &&
      prevSet.gamesWon < 2 &&
      prevSet.gamesLost < 2 &&
      prevSet.gamesCount < 3;

    let activeSet: SetAggregate;
    if (canContinueSet && prevSet !== undefined) {
      activeSet = prevSet;
    } else {
      activeSet = {
        setId: `set_${match.replay_id}`,
        phaseId: match.phase_id,
        sessionId,
        playedAt: match.played_at,
        myCharId: match.my_char_id,
        oppCfnId: match.opp_cfn_id,
        oppCharId: match.opp_char_id,
        oppControlType: match.opp_control_type,
        setOutcome: "DRAW",
        gamesCount: 0,
        gamesWon: 0,
        gamesLost: 0,
        draws: 0,
        lastPlayedAt: match.played_at,
        netMrDelta: 0,
        netLpDelta: 0,
      };
      sets.push(activeSet);
      activeSetByChar.set(charKey, activeSet);
    }

    activeSet.gamesCount += 1;
    activeSet.lastPlayedAt = match.played_at;
    if (match.result === MATCH_RESULT.WIN) {
      activeSet.gamesWon += 1;
    } else if (match.result === MATCH_RESULT.LOSS) {
      activeSet.gamesLost += 1;
    } else {
      activeSet.draws += 1;
    }

    activeSet.netMrDelta += rating.mrDelta ?? 0;
    activeSet.netLpDelta += rating.lpDelta ?? 0;
    activeSet.setOutcome = classifySetOutcome(activeSet);

    matchSets[i] = {
      setId: activeSet.setId,
      gameInSet: activeSet.gamesCount as 1 | 2 | 3,
    };
  }

  return { sets, matchSets };
}
