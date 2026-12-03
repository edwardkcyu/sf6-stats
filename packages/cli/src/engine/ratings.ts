import {
  DEFAULT_CFN_ID,
  DEFAULT_MAIN_CHAR,
  estimatedMrDelta,
  isAnomalousMrDelta,
  type ArchiveMatch,
  type MatchResult,
} from "@sf6-stats/shared";

/**
 * Indicates whether Buckler's reported rating snapshot (`my_mr_reported` / `my_lp_reported`)
 * reflects the player's rating after the match (`post-match`) or before the match (`pre-match`).
 */
export type RatingSnapshotTiming = "post-match" | "pre-match";

/** Default Buckler rating snapshot timing calibrated against live `1155748759` capture. */
export const DEFAULT_SNAPSHOT_TIMING: RatingSnapshotTiming = "pre-match";

/** Computed pre/post-match MR and LP deltas for a single match. */
export interface MatchRatingDelta {
  myMrBefore: number | null;
  myMrAfter: number | null;
  mrDelta: number | null;
  myLpBefore: number | null;
  myLpAfter: number | null;
  lpDelta: number | null;
}

/** Phase-level MR watermark summary for the tracked player's primary character. */
export interface PhaseWatermark {
  phaseId: number;
  startingMr: number;
  peakMr: number;
  endingMr: number;
}

/** Flagged intra-phase MR transition diverging from Elo expectations beyond tolerance. */
export interface RatingAnomaly {
  replayId: string;
  phaseId: number;
  myCharId: string;
  myMrBefore: number;
  myMrAfter: number;
  oppMr: number;
  result: MatchResult;
  actualDelta: number;
  expectedDelta: number;
}

/** Options configuring chronological MR/LP delta and phase watermark calculation. */
export interface ComputeMatchRatingsOptions {
  trackedCfnId?: number;
  primaryCharId?: string;
  snapshotTiming?: RatingSnapshotTiming;
  anomalyTolerance?: number;
}

/** Output of `computeMatchRatings`, index-aligned with `sortedMatches`. */
export interface ComputeMatchRatingsResult {
  ratings: MatchRatingDelta[];
  phaseWatermarks: PhaseWatermark[];
  anomalies: RatingAnomaly[];
}

function recordAnomalyIfNeeded(
  anomalies: RatingAnomaly[],
  match: ArchiveMatch,
  myMrBefore: number,
  myMrAfter: number,
  mrDelta: number,
  anomalyTolerance: number,
): void {
  if (match.opp_mr === null) {
    return;
  }
  if (isAnomalousMrDelta(mrDelta, myMrBefore, match.opp_mr, match.result, anomalyTolerance)) {
    anomalies.push({
      replayId: match.replay_id,
      phaseId: match.phase_id,
      myCharId: match.my_char_id,
      myMrBefore,
      myMrAfter,
      oppMr: match.opp_mr,
      result: match.result,
      actualDelta: mrDelta,
      expectedDelta: estimatedMrDelta(myMrBefore, match.opp_mr, match.result),
    });
  }
}

/**
 * Computes chronological MR and LP deltas for `sortedMatches` (already sorted ascending
 * by `played_at`). MR deltas are strictly isolated within each `(my_cfn_id, my_char_id, phase_id)`
 * stream and never diffed across 3-month Phase resets, whereas LP deltas remain cumulative
 * per `(my_cfn_id, my_char_id)`.
 */
export function computeMatchRatings(
  sortedMatches: readonly ArchiveMatch[],
  options: ComputeMatchRatingsOptions = {},
): ComputeMatchRatingsResult {
  const trackedCfnId = options.trackedCfnId ?? DEFAULT_CFN_ID;
  const primaryCharId = options.primaryCharId ?? DEFAULT_MAIN_CHAR;
  const snapshotTiming = options.snapshotTiming ?? DEFAULT_SNAPSHOT_TIMING;
  const anomalyTolerance = options.anomalyTolerance ?? 4;

  if (!Number.isFinite(anomalyTolerance) || anomalyTolerance < 0) {
    throw new RangeError(
      `anomalyTolerance must be a non-negative finite number, received ${anomalyTolerance}`,
    );
  }

  const ratings: MatchRatingDelta[] = new Array(sortedMatches.length);
  const anomalies: RatingAnomaly[] = [];

  if (snapshotTiming === "post-match") {
    const lastPhaseMr = new Map<string, number>();
    const lastCharLp = new Map<string, number>();

    for (let i = 0; i < sortedMatches.length; i += 1) {
      const match = sortedMatches[i]!;
      const charKey = `${match.my_cfn_id}:${match.my_char_id}`;
      const phaseMrKey = `${charKey}:${match.phase_id}`;

      let myMrBefore: number | null = null;
      let myMrAfter: number | null = null;
      let mrDelta: number | null = null;

      let myLpBefore: number | null = null;
      let myLpAfter: number | null = null;
      let lpDelta: number | null = null;

      if (match.rating_type === "MR" && match.my_mr_reported !== null) {
        myMrAfter = match.my_mr_reported;
        const prevMr = lastPhaseMr.get(phaseMrKey);
        if (prevMr !== undefined) {
          myMrBefore = prevMr;
          mrDelta = myMrAfter - prevMr;
          recordAnomalyIfNeeded(anomalies, match, myMrBefore, myMrAfter, mrDelta, anomalyTolerance);
        }
        lastPhaseMr.set(phaseMrKey, myMrAfter);
      } else if (match.rating_type === "LP" && match.my_lp_reported !== null) {
        myLpAfter = match.my_lp_reported;
        const prevLp = lastCharLp.get(charKey);
        if (prevLp !== undefined) {
          myLpBefore = prevLp;
          lpDelta = myLpAfter - prevLp;
        }
        lastCharLp.set(charKey, myLpAfter);
      }

      ratings[i] = {
        myMrBefore,
        myMrAfter,
        mrDelta,
        myLpBefore,
        myLpAfter,
        lpDelta,
      };
    }
  } else {
    const lastPhaseMrIdx = new Map<string, number>();
    const lastCharLpIdx = new Map<string, number>();

    for (let i = 0; i < sortedMatches.length; i += 1) {
      const match = sortedMatches[i]!;
      const charKey = `${match.my_cfn_id}:${match.my_char_id}`;
      const phaseMrKey = `${charKey}:${match.phase_id}`;

      let myMrBefore: number | null = null;
      let myLpBefore: number | null = null;

      if (match.rating_type === "MR" && match.my_mr_reported !== null) {
        myMrBefore = match.my_mr_reported;
        const prevIdx = lastPhaseMrIdx.get(phaseMrKey);
        if (prevIdx !== undefined) {
          const prevMatch = sortedMatches[prevIdx]!;
          const prevRating = ratings[prevIdx]!;
          if (prevRating.myMrBefore !== null) {
            const delta = myMrBefore - prevRating.myMrBefore;
            prevRating.myMrAfter = myMrBefore;
            prevRating.mrDelta = delta;
            recordAnomalyIfNeeded(
              anomalies,
              prevMatch,
              prevRating.myMrBefore,
              myMrBefore,
              delta,
              anomalyTolerance,
            );
          }
        }
        lastPhaseMrIdx.set(phaseMrKey, i);
      } else if (match.rating_type === "LP" && match.my_lp_reported !== null) {
        myLpBefore = match.my_lp_reported;
        const prevIdx = lastCharLpIdx.get(charKey);
        if (prevIdx !== undefined) {
          const prevRating = ratings[prevIdx]!;
          if (prevRating.myLpBefore !== null) {
            prevRating.myLpAfter = myLpBefore;
            prevRating.lpDelta = myLpBefore - prevRating.myLpBefore;
          }
        }
        lastCharLpIdx.set(charKey, i);
      }

      ratings[i] = {
        myMrBefore,
        myMrAfter: null,
        mrDelta: null,
        myLpBefore,
        myLpAfter: null,
        lpDelta: null,
      };
    }
  }

  // Compute phase watermarks after rating pass so both snapshot timings produce consistent bounds.
  const phaseWatermarks = new Map<number, PhaseWatermark>();
  for (let i = 0; i < sortedMatches.length; i += 1) {
    const match = sortedMatches[i]!;
    if (
      match.rating_type !== "MR" ||
      match.my_cfn_id !== trackedCfnId ||
      match.my_char_id !== primaryCharId
    ) {
      continue;
    }

    const r = ratings[i]!;
    const observedStart = r.myMrBefore ?? r.myMrAfter;
    const observedEnd = r.myMrAfter ?? r.myMrBefore;
    if (observedStart === null || observedEnd === null) {
      continue;
    }

    const watermark = phaseWatermarks.get(match.phase_id);
    if (watermark !== undefined) {
      watermark.peakMr = Math.max(watermark.peakMr, observedEnd);
      watermark.endingMr = observedEnd;
    } else {
      phaseWatermarks.set(match.phase_id, {
        phaseId: match.phase_id,
        startingMr: observedStart,
        peakMr: Math.max(observedStart, observedEnd),
        endingMr: observedEnd,
      });
    }
  }

  return {
    ratings,
    phaseWatermarks: Array.from(phaseWatermarks.values()),
    anomalies,
  };
}
