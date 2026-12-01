import { MATCH_RESULT, type MatchResult } from "./constants";

/** Approximate Master Rate Elo K-factor used by SF6 Master League. */
export const SF6_MR_K_FACTOR = 16 as const;

/** Standard 400-point Elo rating scale divisor. */
export const SF6_MR_ELO_SCALE = 400 as const;

/** Baseline starting Master Rate upon reaching Master or after a Phase reset. */
export const SF6_MR_BASELINE = 1500 as const;

function assertFiniteNumber(value: number, label: string): void {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${label} must be a finite number, received ${value}`);
  }
}

/**
 * Computes the expected Elo win probability `E` in `[0, 1]` for `myMr` against `oppMr`:
 * `E = 1 / (1 + 10^((oppMr - myMr) / 400))`.
 */
export function expectedWinRate(myMr: number, oppMr: number): number {
  assertFiniteNumber(myMr, "myMr");
  assertFiniteNumber(oppMr, "oppMr");
  return 1 / (1 + 10 ** ((oppMr - myMr) / SF6_MR_ELO_SCALE));
}

/**
 * Estimates the integer MR delta for a single match given `myMr`, `oppMr`, and `result`.
 * Uses `round(K * (S - E))` with default `K = 16` (`S = 1` win, `0` loss, `0.5` draw).
 */
export function estimatedMrDelta(
  myMr: number,
  oppMr: number,
  result: MatchResult,
  kFactor: number = SF6_MR_K_FACTOR,
): number {
  assertFiniteNumber(kFactor, "kFactor");
  if (kFactor <= 0) {
    throw new RangeError(`kFactor must be positive, received ${kFactor}`);
  }

  let score: number;
  switch (result) {
    case MATCH_RESULT.WIN:
      score = 1;
      break;
    case MATCH_RESULT.LOSS:
      score = 0;
      break;
    case MATCH_RESULT.DRAW:
      score = 0.5;
      break;
    default: {
      const exhaustive: never = result;
      throw new RangeError(`Unsupported match result: ${String(exhaustive)}`);
    }
  }

  const expected = expectedWinRate(myMr, oppMr);
  const rounded = Math.round(kFactor * (score - expected));
  return rounded === 0 ? 0 : rounded;
}

/**
 * Computes Elo-adjusted matchup edge (`actualWinRate - expectedAvgWinRate`).
 * Positive values indicate outperforming the MR-expected baseline in that matchup.
 */
export function eloAdjustedEdge(actualWinRate: number, expectedAvgWinRate: number): number {
  assertFiniteNumber(actualWinRate, "actualWinRate");
  assertFiniteNumber(expectedAvgWinRate, "expectedAvgWinRate");
  if (actualWinRate < 0 || actualWinRate > 1) {
    throw new RangeError(`actualWinRate must be within [0, 1], received ${actualWinRate}`);
  }
  if (expectedAvgWinRate < 0 || expectedAvgWinRate > 1) {
    throw new RangeError(
      `expectedAvgWinRate must be within [0, 1], received ${expectedAvgWinRate}`,
    );
  }
  return actualWinRate - expectedAvgWinRate;
}

/**
 * Flags unexpected MR jumps (such as accidental cross-phase diffs or corrupted captures)
 * when `|actualDelta - estimatedMrDelta(...)| > tolerance`.
 */
export function isAnomalousMrDelta(
  actualDelta: number,
  myMr: number,
  oppMr: number,
  result: MatchResult,
  tolerance = 4,
): boolean {
  assertFiniteNumber(actualDelta, "actualDelta");
  assertFiniteNumber(tolerance, "tolerance");
  if (tolerance < 0) {
    throw new RangeError(`tolerance must be non-negative, received ${tolerance}`);
  }

  const expected = estimatedMrDelta(myMr, oppMr, result);
  return Math.abs(actualDelta - expected) > tolerance;
}
