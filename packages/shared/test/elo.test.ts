import { describe, expect, test } from "bun:test";
import {
  MATCH_RESULT,
  SF6_MR_BASELINE,
  SF6_MR_ELO_SCALE,
  SF6_MR_K_FACTOR,
  eloAdjustedEdge,
  estimatedMrDelta,
  expectedWinRate,
  isAnomalousMrDelta,
} from "../src";

describe("SF6 Elo helpers", () => {
  test("constants match SF6 Master League baseline and K-factor", () => {
    expect(SF6_MR_K_FACTOR).toBe(16);
    expect(SF6_MR_ELO_SCALE).toBe(400);
    expect(SF6_MR_BASELINE).toBe(1500);
  });

  test("expectedWinRate handles equal ratings, 400-point gaps, and symmetry", () => {
    expect(expectedWinRate(1500, 1500)).toBe(0.5);
    expect(expectedWinRate(1684, 1684)).toBe(0.5);

    const fav = expectedWinRate(1900, 1500);
    const dog = expectedWinRate(1500, 1900);
    expect(fav).toBeCloseTo(10 / 11, 10);
    expect(dog).toBeCloseTo(1 / 11, 10);
    expect(fav + dog).toBeCloseTo(1, 12);

    const pA = expectedWinRate(1684, 1702);
    const pB = expectedWinRate(1702, 1684);
    expect(pA + pB).toBeCloseTo(1, 12);
    expect(pA).toBeLessThan(0.5);
  });

  test("estimatedMrDelta returns exact rounded MR deltas and avoids -0", () => {
    expect(estimatedMrDelta(1500, 1500, MATCH_RESULT.WIN)).toBe(8);
    expect(estimatedMrDelta(1500, 1500, MATCH_RESULT.LOSS)).toBe(-8);

    const drawEqual = estimatedMrDelta(1500, 1500, MATCH_RESULT.DRAW);
    expect(drawEqual).toBe(0);
    expect(Object.is(drawEqual, 0)).toBe(true);

    const drawEqualHigh = estimatedMrDelta(1684, 1684, MATCH_RESULT.DRAW);
    expect(Object.is(drawEqualHigh, -0)).toBe(false);

    // 400-point gap: E = 1/11 (~0.0909) for underdog, 10/11 (~0.9091) for favorite
    expect(estimatedMrDelta(1500, 1900, MATCH_RESULT.WIN)).toBe(15);
    expect(estimatedMrDelta(1900, 1500, MATCH_RESULT.LOSS)).toBe(-15);
    expect(estimatedMrDelta(1900, 1500, MATCH_RESULT.WIN)).toBe(1);
    expect(estimatedMrDelta(1500, 1900, MATCH_RESULT.LOSS)).toBe(-1);

    // Custom K-factor
    expect(estimatedMrDelta(1500, 1500, MATCH_RESULT.WIN, 32)).toBe(16);
    expect(estimatedMrDelta(1500, 1500, MATCH_RESULT.LOSS, 32)).toBe(-16);
  });

  test("eloAdjustedEdge calculates positive, negative, and zero edge and validates bounds", () => {
    expect(eloAdjustedEdge(0.58, 0.5)).toBeCloseTo(0.08, 12);
    expect(eloAdjustedEdge(0.41, 0.52)).toBeCloseTo(-0.11, 12);
    expect(eloAdjustedEdge(0.5, 0.5)).toBe(0);

    expect(() => eloAdjustedEdge(-0.01, 0.5)).toThrow(RangeError);
    expect(() => eloAdjustedEdge(1.01, 0.5)).toThrow(RangeError);
    expect(() => eloAdjustedEdge(0.5, -0.1)).toThrow(RangeError);
    expect(() => eloAdjustedEdge(0.5, 1.2)).toThrow(RangeError);
    expect(() => eloAdjustedEdge(Number.NaN, 0.5)).toThrow(RangeError);
  });

  test("isAnomalousMrDelta detects phase-reset or corrupted MR jumps", () => {
    // 1684 vs 1702 win => expected ~ +8 MR
    expect(isAnomalousMrDelta(8, 1684, 1702, MATCH_RESULT.WIN)).toBe(false);
    expect(isAnomalousMrDelta(10, 1684, 1702, MATCH_RESULT.WIN)).toBe(false);
    expect(isAnomalousMrDelta(-150, 1684, 1702, MATCH_RESULT.LOSS)).toBe(true);
    expect(isAnomalousMrDelta(25, 1684, 1702, MATCH_RESULT.WIN)).toBe(true);

    // Custom tolerance boundary
    expect(isAnomalousMrDelta(11, 1500, 1500, MATCH_RESULT.WIN, 3)).toBe(false);
    expect(isAnomalousMrDelta(12, 1500, 1500, MATCH_RESULT.WIN, 3)).toBe(true);
  });

  test("throws RangeError on non-finite numbers or invalid K-factor/tolerance", () => {
    expect(() => expectedWinRate(Number.NaN, 1500)).toThrow(RangeError);
    expect(() => expectedWinRate(1500, Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => estimatedMrDelta(1500, 1500, MATCH_RESULT.WIN, 0)).toThrow(RangeError);
    expect(() => estimatedMrDelta(1500, 1500, MATCH_RESULT.WIN, -16)).toThrow(RangeError);
    expect(() => estimatedMrDelta(Number.NaN, 1500, MATCH_RESULT.WIN)).toThrow(RangeError);
    expect(() => isAnomalousMrDelta(Number.POSITIVE_INFINITY, 1500, 1500, MATCH_RESULT.WIN)).toThrow(
      RangeError,
    );
    expect(() => isAnomalousMrDelta(8, 1500, 1500, MATCH_RESULT.WIN, -1)).toThrow(RangeError);
  });
});
