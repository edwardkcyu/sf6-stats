import { describe, expect, test } from "bun:test";
import { computePaginationMeta } from "../src/analytics/gameHistoryView";
import { buildDashboardUrl, parseDashboardUrlState } from "../src/analytics/urlState";

describe("parseDashboardUrlState", () => {
  test("defaults to null rival when query string is empty", () => {
    expect(parseDashboardUrlState("")).toEqual({
      rivalCfnId: null,
    });
  });

  test("ignores legacy tab parameter and parses valid rival CFN ID", () => {
    expect(parseDashboardUrlState("?tab=unknown&rival=123456")).toEqual({
      rivalCfnId: 123456,
    });
  });

  test("rejects invalid rival CFN IDs", () => {
    for (const invalid of ["0", "-5", "abc", "12.34", "99999999999999999999", ""]) {
      expect(parseDashboardUrlState(`?rival=${invalid}`)).toEqual({
        rivalCfnId: null,
      });
    }
  });
});

describe("buildDashboardUrl", () => {
  test("produces clean URL when rival is cleared and strips legacy tab param", () => {
    expect(buildDashboardUrl("/", "?tab=rivals&rival=42", "", { rivalCfnId: null })).toBe("/");
  });

  test("emits ?rival=<cfnId> when rival is pinned and preserves unrelated params", () => {
    expect(
      buildDashboardUrl("/sf6-stats/", "?foo=bar&tab=history", "#top", {
        rivalCfnId: 987654321,
      }),
    ).toBe("/sf6-stats/?foo=bar&rival=987654321#top");
  });
});

describe("computePaginationMeta", () => {
  test("handles empty datasets safely", () => {
    expect(computePaginationMeta(0, 1, 25, 0)).toEqual({
      totalPages: 1,
      currentPage: 1,
      startIndex: 0,
      endIndex: 0,
      hasPrev: false,
      hasNext: false,
    });
  });

  test("computes exact page boundaries and partial last pages", () => {
    expect(computePaginationMeta(50, 1, 25, 25)).toEqual({
      totalPages: 2,
      currentPage: 1,
      startIndex: 1,
      endIndex: 25,
      hasPrev: false,
      hasNext: true,
    });

    expect(computePaginationMeta(53, 3, 25, 3)).toEqual({
      totalPages: 3,
      currentPage: 3,
      startIndex: 51,
      endIndex: 53,
      hasPrev: true,
      hasNext: false,
    });
  });

  test("clamps out-of-range page numbers", () => {
    expect(computePaginationMeta(30, 99, 25, 5)).toEqual({
      totalPages: 2,
      currentPage: 2,
      startIndex: 26,
      endIndex: 30,
      hasPrev: true,
      hasNext: false,
    });
  });
});
