import { describe, expect, test } from "bun:test";
import {
  computePaginationMeta,
  computeSetGroupClass,
  formatSetOutcomeBadge,
} from "../src/analytics/gameHistoryView";
import { buildDashboardUrl, parseDashboardUrlState } from "../src/analytics/urlState";

describe("parseDashboardUrlState", () => {
  test("defaults to history and null rival when query string is empty", () => {
    expect(parseDashboardUrlState("")).toEqual({
      tab: "history",
      rivalCfnId: null,
    });
  });

  test("falls back to history on invalid tab values", () => {
    expect(parseDashboardUrlState("?tab=unknown&rival=123456")).toEqual({
      tab: "history",
      rivalCfnId: 123456,
    });
  });

  test("parses valid tabs and rejects invalid rival CFN IDs", () => {
    expect(parseDashboardUrlState("?tab=rivals")).toEqual({
      tab: "rivals",
      rivalCfnId: null,
    });

    for (const invalid of ["0", "-5", "abc", "12.34", "99999999999999999999", ""]) {
      expect(parseDashboardUrlState(`?tab=history&rival=${invalid}`)).toEqual({
        tab: "history",
        rivalCfnId: null,
      });
    }
  });
});

describe("buildDashboardUrl", () => {
  test("produces clean URL for default history tab without rival", () => {
    expect(buildDashboardUrl("/", "?tab=rivals&rival=42", "", { tab: "history", rivalCfnId: null })).toBe(
      "/",
    );
  });

  test("emits ?tab=history&rival=<cfnId> when rival is pinned and preserves unrelated params", () => {
    expect(
      buildDashboardUrl("/sf6-stats/", "?foo=bar", "#top", {
        tab: "history",
        rivalCfnId: 987654321,
      }),
    ).toBe("/sf6-stats/?foo=bar&tab=history&rival=987654321#top");
  });

  test("clears rival param while preserving selected tab", () => {
    expect(
      buildDashboardUrl("/", "?tab=rivals&rival=42", "", {
        tab: "rivals",
        rivalCfnId: null,
      }),
    ).toBe("/?tab=rivals");
  });
});

describe("computeSetGroupClass", () => {
  test("marks 3-game FT2 sets with start, mid, and end when sorted by playedAt", () => {
    const rows = [
      { setId: "set-1", sessionId: "sess-1" },
      { setId: "set-1", sessionId: "sess-1" },
      { setId: "set-1", sessionId: "sess-1" },
      { setId: "set-2", sessionId: "sess-1" },
    ];

    expect(computeSetGroupClass(rows, 0, "playedAt")).toBe("set-group-start");
    expect(computeSetGroupClass(rows, 1, "playedAt")).toBe("set-group-mid");
    expect(computeSetGroupClass(rows, 2, "playedAt")).toBe("set-group-end");
    expect(computeSetGroupClass(rows, 3, "playedAt")).toBe("");
  });

  test("marks 2-game sets with start and end and breaks on session boundary", () => {
    const rows = [
      { setId: "set-1", sessionId: "sess-1" },
      { setId: "set-1", sessionId: "sess-1" },
      { setId: "set-1", sessionId: "sess-2" },
    ];

    expect(computeSetGroupClass(rows, 0, "playedAt")).toBe("set-group-start");
    expect(computeSetGroupClass(rows, 1, "playedAt")).toBe("set-group-end");
    expect(computeSetGroupClass(rows, 2, "playedAt")).toBe("");
  });

  test("returns empty string for non-chronological sorts", () => {
    const rows = [
      { setId: "set-1", sessionId: "sess-1" },
      { setId: "set-1", sessionId: "sess-1" },
    ];
    expect(computeSetGroupClass(rows, 0, "mrDelta")).toBe("");
    expect(computeSetGroupClass(rows, 1, "oppMr")).toBe("");
  });
});

describe("formatSetOutcomeBadge", () => {
  test("formats all SetOutcome variants", () => {
    expect(formatSetOutcomeBadge("WIN")).toEqual({ label: "FT2 W", tone: "tone-win" });
    expect(formatSetOutcomeBadge("LOSS")).toEqual({ label: "FT2 L", tone: "tone-loss" });
    expect(formatSetOutcomeBadge("ONE_AND_DONE_WIN")).toEqual({
      label: "1&D W",
      tone: "tone-win",
    });
    expect(formatSetOutcomeBadge("ONE_AND_DONE_LOSS")).toEqual({
      label: "1&D L",
      tone: "tone-loss",
    });
    expect(formatSetOutcomeBadge("DRAW")).toEqual({ label: "DRAW", tone: "tone-muted" });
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
