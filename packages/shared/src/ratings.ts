import { DEFAULT_CFN_ID, DEFAULT_MAIN_CHAR, MATCH_RESULT, type MatchResult } from "./constants";
import { estimatedMrDelta, isAnomalousMrDelta } from "./elo";
import type { ArchiveMatch, RatingSnapshot } from "./schemas";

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

/** Reason a tail-match MR settlement candidate was rejected by the validation gate. */
export type TailSettlementRejectionReason =
  "stale" | "elo_mismatch" | "phase_mismatch" | "unmatched_regime" | "before_match";

/** Diagnostic record emitted when evaluating a rating snapshot against a stream's tail match. */
export interface TailSettlementDiagnostic {
  replayId: string;
  phaseId: number;
  myCfnId: number;
  myCharId: string;
  snapshotCapturedAt: number;
  snapshotMr: number;
  myMrBefore: number | null;
  status: "settled" | "rejected";
  reason?: TailSettlementRejectionReason;
  delta?: number;
  expectedDelta?: number | null;
}

/** Options configuring chronological MR/LP delta and phase watermark calculation. */
export interface ComputeMatchRatingsOptions {
  trackedCfnId?: number;
  primaryCharId?: string;
  snapshotTiming?: RatingSnapshotTiming;
  anomalyTolerance?: number;
  ratingSnapshots?: readonly RatingSnapshot[];
}

/** Output of `computeMatchRatings`, index-aligned with `sortedMatches`. */
export interface ComputeMatchRatingsResult {
  ratings: MatchRatingDelta[];
  phaseWatermarks: PhaseWatermark[];
  anomalies: RatingAnomaly[];
  tailSettlements: TailSettlementDiagnostic[];
}

/** Deterministic code-unit comparison for `replay_id` tie-breaking. */
export function compareReplayIds(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Returns a new array sorted ascending by `played_at`, tie-breaking by `replay_id`. */
export function sortMatchesChronologically<T extends { played_at: number; replay_id: string }>(
  matches: readonly T[],
): T[] {
  return [...matches].sort(
    (a, b) => a.played_at - b.played_at || compareReplayIds(a.replay_id, b.replay_id),
  );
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

  const ratings: MatchRatingDelta[] = new Array<MatchRatingDelta>(sortedMatches.length);
  const anomalies: RatingAnomaly[] = [];
  const tailSettlements: TailSettlementDiagnostic[] = [];
  const lastStreamMatchIdx = new Map<string, number>();
  const lastCharMatchIdx = new Map<string, number>();

  if (snapshotTiming === "post-match") {
    const lastPhaseMr = new Map<string, number>();
    const lastCharLp = new Map<string, number>();

    for (let i = 0; i < sortedMatches.length; i += 1) {
      const match = sortedMatches[i]!;
      const charKey = `${match.my_cfn_id}:${match.my_char_id}`;
      const phaseMrKey = `${charKey}:${match.phase_id}`;
      lastCharMatchIdx.set(charKey, i);
      lastStreamMatchIdx.set(phaseMrKey, i);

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
      lastCharMatchIdx.set(charKey, i);
      lastStreamMatchIdx.set(phaseMrKey, i);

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

    // 6-part tail-match MR settlement gate using optional /play rating snapshots.
    if (options.ratingSnapshots !== undefined && options.ratingSnapshots.length > 0) {
      const snapshotsByChar = new Map<string, RatingSnapshot[]>();
      for (const s of options.ratingSnapshots) {
        const charKey = `${s.my_cfn_id}:${s.my_char_id}`;
        const bucket = snapshotsByChar.get(charKey);
        if (bucket !== undefined) {
          bucket.push(s);
        } else {
          snapshotsByChar.set(charKey, [s]);
        }
      }

      for (const tailIdx of lastStreamMatchIdx.values()) {
        const tailMatch = sortedMatches[tailIdx]!;
        const tailRating = ratings[tailIdx]!;
        if (tailRating.myMrAfter !== null) {
          continue;
        }

        const charKey = `${tailMatch.my_cfn_id}:${tailMatch.my_char_id}`;
        const candidates = snapshotsByChar.get(charKey);
        if (candidates === undefined || candidates.length === 0) {
          continue;
        }

        // Gate 2 & 3: same phase_id and captured_at >= played_at (pick latest matching snapshot).
        let bestSamePhaseAfter: RatingSnapshot | null = null;
        let bestSamePhaseBefore: RatingSnapshot | null = null;
        let bestOtherPhaseAfter: RatingSnapshot | null = null;

        for (const s of candidates) {
          if (s.phase_id === tailMatch.phase_id) {
            if (s.captured_at >= tailMatch.played_at) {
              if (bestSamePhaseAfter === null || s.captured_at >= bestSamePhaseAfter.captured_at) {
                bestSamePhaseAfter = s;
              }
            } else if (
              bestSamePhaseBefore === null ||
              s.captured_at >= bestSamePhaseBefore.captured_at
            ) {
              bestSamePhaseBefore = s;
            }
          } else if (
            s.captured_at >= tailMatch.played_at &&
            (bestOtherPhaseAfter === null || s.captured_at >= bestOtherPhaseAfter.captured_at)
          ) {
            bestOtherPhaseAfter = s;
          }
        }

        if (bestSamePhaseAfter === null) {
          const isOverallLatestForChar = lastCharMatchIdx.get(charKey) === tailIdx;
          if (bestOtherPhaseAfter !== null && isOverallLatestForChar) {
            tailSettlements.push({
              replayId: tailMatch.replay_id,
              phaseId: tailMatch.phase_id,
              myCfnId: tailMatch.my_cfn_id,
              myCharId: tailMatch.my_char_id,
              snapshotCapturedAt: bestOtherPhaseAfter.captured_at,
              snapshotMr: bestOtherPhaseAfter.master_rating,
              myMrBefore: tailRating.myMrBefore,
              status: "rejected",
              reason: "phase_mismatch",
            });
          } else if (bestSamePhaseBefore !== null) {
            tailSettlements.push({
              replayId: tailMatch.replay_id,
              phaseId: tailMatch.phase_id,
              myCfnId: tailMatch.my_cfn_id,
              myCharId: tailMatch.my_char_id,
              snapshotCapturedAt: bestSamePhaseBefore.captured_at,
              snapshotMr: bestSamePhaseBefore.master_rating,
              myMrBefore: tailRating.myMrBefore,
              status: "rejected",
              reason: "before_match",
            });
          }
          continue;
        }

        const snapshot = bestSamePhaseAfter;

        // Gate 4: matching MR rating regime.
        if (
          tailMatch.rating_type !== "MR" ||
          tailRating.myMrBefore === null ||
          snapshot.master_rating <= 0
        ) {
          if (snapshot.master_rating > 0 || tailMatch.rating_type === "MR") {
            tailSettlements.push({
              replayId: tailMatch.replay_id,
              phaseId: tailMatch.phase_id,
              myCfnId: tailMatch.my_cfn_id,
              myCharId: tailMatch.my_char_id,
              snapshotCapturedAt: snapshot.captured_at,
              snapshotMr: snapshot.master_rating,
              myMrBefore: tailRating.myMrBefore,
              status: "rejected",
              reason: "unmatched_regime",
            });
          }
          continue;
        }

        // Gate 5: win/loss/draw direction, stale cache detection, and Elo sanity gate.
        const delta = snapshot.master_rating - tailRating.myMrBefore;
        const expectedDelta =
          tailMatch.opp_mr !== null && tailMatch.opp_mr > 0
            ? estimatedMrDelta(tailRating.myMrBefore, tailMatch.opp_mr, tailMatch.result)
            : null;

        if (
          delta === 0 &&
          tailMatch.result !== MATCH_RESULT.DRAW &&
          (expectedDelta === null || expectedDelta !== 0)
        ) {
          tailSettlements.push({
            replayId: tailMatch.replay_id,
            phaseId: tailMatch.phase_id,
            myCfnId: tailMatch.my_cfn_id,
            myCharId: tailMatch.my_char_id,
            snapshotCapturedAt: snapshot.captured_at,
            snapshotMr: snapshot.master_rating,
            myMrBefore: tailRating.myMrBefore,
            status: "rejected",
            reason: "stale",
            delta,
            expectedDelta,
          });
          continue;
        }

        const directionOk =
          (tailMatch.result === MATCH_RESULT.WIN && delta >= 0) ||
          (tailMatch.result === MATCH_RESULT.LOSS && delta <= 0) ||
          (tailMatch.result === MATCH_RESULT.DRAW && Math.abs(delta) <= anomalyTolerance);

        const eloOk =
          expectedDelta !== null
            ? Math.abs(delta - expectedDelta) <= anomalyTolerance
            : (tailMatch.result === MATCH_RESULT.WIN && delta >= 1 && delta <= 16) ||
              (tailMatch.result === MATCH_RESULT.LOSS && delta <= -1 && delta >= -16) ||
              (tailMatch.result === MATCH_RESULT.DRAW && Math.abs(delta) <= anomalyTolerance);

        if (!directionOk || !eloOk) {
          tailSettlements.push({
            replayId: tailMatch.replay_id,
            phaseId: tailMatch.phase_id,
            myCfnId: tailMatch.my_cfn_id,
            myCharId: tailMatch.my_char_id,
            snapshotCapturedAt: snapshot.captured_at,
            snapshotMr: snapshot.master_rating,
            myMrBefore: tailRating.myMrBefore,
            status: "rejected",
            reason: "elo_mismatch",
            delta,
            expectedDelta,
          });
          continue;
        }

        // Gate passed: settle the tail match's post-match MR and delta.
        tailRating.myMrAfter = snapshot.master_rating;
        tailRating.mrDelta = delta;
        tailSettlements.push({
          replayId: tailMatch.replay_id,
          phaseId: tailMatch.phase_id,
          myCfnId: tailMatch.my_cfn_id,
          myCharId: tailMatch.my_char_id,
          snapshotCapturedAt: snapshot.captured_at,
          snapshotMr: snapshot.master_rating,
          myMrBefore: tailRating.myMrBefore,
          status: "settled",
          delta,
          expectedDelta,
        });
      }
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
    tailSettlements,
  };
}
