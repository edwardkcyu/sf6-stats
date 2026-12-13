import { describe, expect, test } from "bun:test";
import { computePaginationMeta } from "../src/analytics/gameHistoryView";
import {
  buildDashboardUrl,
  parseDashboardUrlState,
  parseIsoCalendarDate,
} from "../src/analytics/urlState";

describe("parseIsoCalendarDate", () => {
  test("accepts valid calendar dates including leap days and rejects invalid dates", () => {
    expect(parseIsoCalendarDate("2026-12-13")).toBe("2026-12-13");
    expect(parseIsoCalendarDate(" 2024-02-29 ")).toBe("2024-02-29");
    for (const invalid of [
      null,
      "",
      "2026-02-29",
      "2026-04-31",
      "2026-13-01",
      "2026-1-5",
      "invalid",
    ]) {
      expect(parseIsoCalendarDate(invalid)).toBeNull();
    }
  });
});

describe("parseDashboardUrlState", () => {
  test("defaults to null rival and selectedDay when query string is empty", () => {
    expect(parseDashboardUrlState("")).toEqual({
      rivalCfnId: null,
      selectedDay: null,
    });
  });

  test("ignores legacy tab parameter and parses valid rival CFN ID and day", () => {
    expect(parseDashboardUrlState("?tab=unknown&rival=123456&day=2026-12-13")).toEqual({
      rivalCfnId: 123456,
      selectedDay: "2026-12-13",
    });
  });

  test("rejects invalid rival CFN IDs and invalid day parameters", () => {
    for (const invalid of ["0", "-5", "abc", "12.34", "99999999999999999999", ""]) {
      expect(parseDashboardUrlState(`?rival=${invalid}&day=2026-02-29`)).toEqual({
        rivalCfnId: null,
        selectedDay: null,
      });
    }
  });
});

describe("buildDashboardUrl", () => {
  test("produces clean URL when rival and day are cleared and strips legacy tab param", () => {
    expect(
      buildDashboardUrl("/", "?tab=rivals&rival=42&day=2026-12-13", "", {
        rivalCfnId: null,
        selectedDay: null,
      }),
    ).toBe("/");
  });

  test("emits ?rival=<cfnId> and ?day=<YYYY-MM-DD> together and preserves unrelated params", () => {
    expect(
      buildDashboardUrl("/sf6-stats/", "?foo=bar&tab=history", "#top", {
        rivalCfnId: 987654321,
        selectedDay: "2026-12-13",
      }),
    ).toBe("/sf6-stats/?foo=bar&rival=987654321&day=2026-12-13#top");
  });

  test("clears only day while preserving rival, and vice versa", () => {
    expect(
      buildDashboardUrl("/", "?rival=42&day=2026-12-13", "", {
        rivalCfnId: 42,
        selectedDay: null,
      }),
    ).toBe("/?rival=42");

    expect(
      buildDashboardUrl("/", "?rival=42&day=2026-12-13", "", {
        rivalCfnId: null,
        selectedDay: "2026-12-13",
      }),
    ).toBe("/?day=2026-12-13");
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
