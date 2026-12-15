import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  computePaginationMeta,
  formatBucklerProfileSrContext,
} from "../src/analytics/gameHistoryView";
import {
  buildDashboardUrl,
  parseDashboardUrlState,
  parseIsoCalendarDate,
} from "../src/analytics/urlState";
import type { GameHistoryQueryOptions, GameHistoryRow, GameHistorySummary } from "../src/types";
import { GameHistory } from "../src/views/GameHistory";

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

function makeHistoryRow(overrides: Partial<GameHistoryRow> = {}): GameHistoryRow {
  return {
    replayId: "REPLAY001",
    playedAt: 1795591272,
    phaseId: 14,
    phaseName: "Phase 14",
    patchVersion: "4.02",
    myCharId: "ryu",
    mySide: 1,
    result: 1,
    roundsWon: 2,
    roundsLost: 0,
    roundFinishes: '["W:KO","W:SA3"]',
    ratingType: "MR",
    myMrBefore: 1500,
    myMrAfter: 1508,
    mrDelta: 8,
    myLpBefore: null,
    myLpAfter: null,
    lpDelta: null,
    oppCfnId: 2948103741,
    oppNameSnapshot: "KenMainJP",
    oppLatestName: "KenMainJP",
    oppCharId: "ken",
    oppControlType: "classic",
    oppMr: 1500,
    oppLp: null,
    oppLifeGames: 3,
    oppLifeWins: 2,
    oppLifeLosses: 1,
    oppLifeDraws: 0,
    oppLifeNetMr: 8,
    oppAliasCount: 1,
    ...overrides,
  };
}

function makeHistoryOptions(
  overrides: Partial<GameHistoryQueryOptions> = {},
): GameHistoryQueryOptions {
  return {
    searchQuery: "",
    resultFilter: "all",
    rivalCfnId: null,
    recurringOnly: false,
    selectedDay: null,
    sortKey: "playedAt",
    sortDirection: "descending",
    page: 1,
    pageSize: 25,
    ...overrides,
  };
}

const NOOP = () => {};

describe("opponent Buckler profile links", () => {
  test("formatBucklerProfileSrContext formats named rivals and CFN-only fallbacks", () => {
    expect(formatBucklerProfileSrContext("KenMainJP", 2948103741)).toBe(
      "for KenMainJP, CFN 2948103741 (opens in new tab)",
    );
    expect(formatBucklerProfileSrContext("CFN 2948103741", 2948103741)).toBe(
      "for CFN 2948103741 (opens in new tab)",
    );
    expect(formatBucklerProfileSrContext("   ", 2948103741)).toBe(
      "for CFN 2948103741 (opens in new tab)",
    );
  });

  test("renders Buckler profile links in GameHistory rows and omits invalid CFN IDs", () => {
    const html = renderToStaticMarkup(
      createElement(GameHistory, {
        summary: {
          totalMatches: 2,
          wins: 1,
          losses: 1,
          draws: 0,
          netMr: 0,
          pinnedRival: null,
        },
        rows: [
          makeHistoryRow({ replayId: "R1", oppCfnId: 2948103741, oppLatestName: "KenMainJP" }),
          makeHistoryRow({ replayId: "R2", oppCfnId: 0, oppLatestName: "InvalidCfn" }),
        ],
        pagination: { page: 1, pageSize: 25, totalMatches: 2, totalPages: 1 },
        options: makeHistoryOptions(),
        searchInput: "",
        loading: false,
        initialLoaded: true,
        onSearchInputChange: NOOP,
        onResultFilterChange: NOOP,
        onRecurringOnlyChange: NOOP,
        onPageSizeChange: NOOP,
        onSortChange: NOOP,
        onPageChange: NOOP,
        onSelectRival: NOOP,
        onClearRival: NOOP,
        onClearDay: NOOP,
        onResetAll: NOOP,
      }),
    );

    expect(html).toContain(
      'href="https://www.streetfighter.com/6/buckler/en/profile/2948103741" target="_blank" rel="noopener noreferrer"',
    );
    expect(html).toContain("for KenMainJP, CFN 2948103741 (opens in new tab)");
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain("/profile/0");
  });

  test("renders Buckler Profile link in pinned rival banner with and without summary metadata", () => {
    const summaryWithRival: GameHistorySummary = {
      totalMatches: 3,
      wins: 2,
      losses: 1,
      draws: 0,
      netMr: 8,
      pinnedRival: {
        cfnId: 2948103741,
        latestName: "KenMainJP",
        primaryCharId: "ken",
        primaryControlType: "classic",
        lifeGames: 3,
        lifeWins: 2,
        lifeLosses: 1,
        lifeDraws: 0,
        lifeNetMr: 8,
      },
    };

    const htmlWithSummary = renderToStaticMarkup(
      createElement(GameHistory, {
        summary: summaryWithRival,
        rows: [makeHistoryRow()],
        pagination: { page: 1, pageSize: 25, totalMatches: 3, totalPages: 1 },
        options: makeHistoryOptions({ rivalCfnId: 2948103741 }),
        searchInput: "",
        loading: false,
        initialLoaded: true,
        onSearchInputChange: NOOP,
        onResultFilterChange: NOOP,
        onRecurringOnlyChange: NOOP,
        onPageSizeChange: NOOP,
        onSortChange: NOOP,
        onPageChange: NOOP,
        onSelectRival: NOOP,
        onClearRival: NOOP,
        onClearDay: NOOP,
        onResetAll: NOOP,
      }),
    );

    expect(htmlWithSummary).toContain("<span>Buckler Profile</span>");
    expect(htmlWithSummary).toContain(
      'href="https://www.streetfighter.com/6/buckler/en/profile/2948103741" target="_blank" rel="noopener noreferrer"',
    );
    expect(htmlWithSummary).toContain("for KenMainJP, CFN 2948103741 (opens in new tab)");

    const htmlWithoutSummary = renderToStaticMarkup(
      createElement(GameHistory, {
        summary: null,
        rows: [],
        pagination: null,
        options: makeHistoryOptions({ rivalCfnId: 3333333333 }),
        searchInput: "",
        loading: true,
        initialLoaded: false,
        onSearchInputChange: NOOP,
        onResultFilterChange: NOOP,
        onRecurringOnlyChange: NOOP,
        onPageSizeChange: NOOP,
        onSortChange: NOOP,
        onPageChange: NOOP,
        onSelectRival: NOOP,
        onClearRival: NOOP,
        onClearDay: NOOP,
        onResetAll: NOOP,
      }),
    );

    expect(htmlWithoutSummary).toContain(
      'href="https://www.streetfighter.com/6/buckler/en/profile/3333333333" target="_blank" rel="noopener noreferrer"',
    );
    expect(htmlWithoutSummary).toContain("for CFN 3333333333 (opens in new tab)");
  });
});
