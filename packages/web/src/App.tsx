import { useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_CFN_ID, DEFAULT_MAIN_CHAR } from "@sf6-stats/shared";
import {
  formatCharacterName,
  gameHistoryFromSummary,
  selectUnlinkedProfileMr,
} from "./analytics/math";
import {
  buildDashboardUrl,
  parseDashboardUrlState,
  type ActiveTab,
  type DashboardUrlState,
} from "./analytics/urlState";
import { FilterBar } from "./components/FilterBar";
import { KpiStrip } from "./components/KpiStrip";
import { createDashboardDb, fetchSummaryJson, type DashboardDb } from "./db/duckdb";
import type {
  DashboardFilters,
  FilterOptions,
  Ft2AdaptationData,
  GameHistoryFilterOptions,
  GameHistoryPage,
  GameHistoryPageSize,
  GameHistoryQueryOptions,
  GameHistoryResultFilter,
  GameHistorySortKey,
  GameHistorySummary,
  MatchupRow,
  MrTrajectoryPoint,
  OverviewKpis,
  RivalRow,
  RoundFinishesData,
  SessionStaminaData,
  SideAuditData,
  SortDirection,
  SummaryJson,
} from "./types";
import { Ft2Adaptation } from "./views/Ft2Adaptation";
import { GameHistory } from "./views/GameHistory";
import { MatchupMatrix } from "./views/MatchupMatrix";
import { MrTrajectory } from "./views/MrTrajectory";
import { RivalsTable } from "./views/RivalsTable";
import { RoundFinishes } from "./views/RoundFinishes";
import { SessionStamina } from "./views/SessionStamina";
import { SideAudit } from "./views/SideAudit";

type DataKey =
  | "kpis"
  | "historySummary"
  | "historyPage"
  | "trajectory"
  | "matchups"
  | "adaptation"
  | "sides"
  | "finishes"
  | "stamina"
  | "rivals";

const TAB_ITEMS: ReadonlyArray<{ id: ActiveTab; label: string }> = [
  { id: "history", label: "Game History" },
  { id: "overview", label: "Overview" },
  { id: "trajectory", label: "MR Trajectory" },
  { id: "matchups", label: "Matchup Matrix" },
  { id: "adaptation", label: "FT2 Adaptation" },
  { id: "sides", label: "1P vs 2P" },
  { id: "finishes", label: "Round Finishes" },
  { id: "stamina", label: "Session Stamina" },
  { id: "rivals", label: "Regional Rivals" },
];

function getRequiredKeysForTab(tab: ActiveTab): DataKey[] {
  switch (tab) {
    case "history":
      return ["kpis", "trajectory", "historySummary", "historyPage"];
    case "overview":
      return ["kpis", "trajectory", "matchups"];
    case "trajectory":
      return ["kpis", "trajectory"];
    case "matchups":
      return ["kpis", "matchups"];
    case "adaptation":
      return ["kpis", "adaptation"];
    case "sides":
      return ["kpis", "sides"];
    case "finishes":
      return ["kpis", "finishes"];
    case "stamina":
      return ["kpis", "stamina"];
    case "rivals":
      return ["kpis", "rivals"];
  }
}

const INITIAL_FILTERS: DashboardFilters = {
  charId: DEFAULT_MAIN_CHAR,
  phaseId: "all",
  patchVersion: "all",
  oppControlType: "all",
  dateFrom: "",
  dateTo: "",
};

const EMPTY_OPTIONS: FilterOptions = {
  phases: [],
  patches: [],
  characters: [DEFAULT_MAIN_CHAR],
  minPlayedAt: null,
  maxPlayedAt: null,
};

function kpisFromSummary(summary: SummaryJson): OverviewKpis {
  const active = summary.activePhase;
  const wins = active ? active.wins : summary.totals.wins;
  const losses = active ? active.losses : summary.totals.losses;
  const draws = active ? active.draws : summary.totals.draws;
  const matches = active ? active.matchesPlayed : summary.totals.matches;

  return {
    matches,
    wins,
    losses,
    draws,
    winRatePct: active ? active.winRatePct : summary.totals.winRatePct,
    completedSets: 0,
    setsWon: 0,
    setWinRatePct: null,
    currentMr: active?.currentMr ?? null,
    currentRankCode: null,
    peakMr: active?.peakMr ?? null,
    lowMr: active?.lowMr ?? null,
    netMr: active?.netMr ?? null,
    lpMatches: 0,
  };
}

function matchupsFromSummary(summary: SummaryJson): MatchupRow[] {
  return summary.topMatchups.map((m) => ({
    oppCharId: m.oppCharId,
    oppControlType: m.oppControlType,
    games: m.games,
    wins: m.wins,
    losses: m.losses,
    draws: m.draws,
    winRatePct: m.winRatePct,
    completedSets: m.completedSets,
    setsWon: m.setsWon,
    setsLost: Math.max(0, m.completedSets - m.setsWon),
    setWinRatePct: m.setWinRatePct,
    netMr: m.netMr,
    eloEdgePct: m.eloEdgePct,
    eloSamples: 0,
  }));
}

function ft2FromSummary(summary: SummaryJson): Ft2AdaptationData | null {
  const f = summary.ft2;
  if (!f) {
    return null;
  }
  return {
    completedWins: f.completedWins,
    completedLosses: f.completedLosses,
    oneAndDoneWins: f.oneAndDoneWins,
    oneAndDoneLosses: f.oneAndDoneLosses,
    setDraws: f.setDraws,
    g1: { games: 0, wins: 0, losses: 0, winRatePct: f.g1WinRatePct },
    g2AfterWin: { games: 0, wins: 0, losses: 0, winRatePct: f.g2AfterWinPct },
    g2AfterLoss: { games: 0, wins: 0, losses: 0, winRatePct: f.g2AfterLossPct },
    g3Clutch: { games: 0, wins: 0, losses: 0, winRatePct: f.g3ClutchWinRatePct },
  };
}

function sideAuditFromSummary(summary: SummaryJson): SideAuditData | null {
  const sa = summary.sideAudit;
  if (!sa) {
    return null;
  }
  const mapSide = (s: NonNullable<SummaryJson["sideAudit"]>["side1"]) => ({
    ...s,
    sa3CaRatePct:
      s.roundsWon > 0 ? Math.round((s.sa3CaFinishes / s.roundsWon) * 1000) / 10 : null,
    netMr: 0,
  });
  const side1 = mapSide(sa.side1);
  const side2 = mapSide(sa.side2);
  const winRateGapPct =
    side1.winRatePct !== null && side2.winRatePct !== null
      ? Math.round((side1.winRatePct - side2.winRatePct) * 10) / 10
      : null;

  return {
    side1,
    side2,
    unknownSideGames: sa.unknownSideGames,
    winRateGapPct,
  };
}

const EMPTY_HISTORY_PAGE: GameHistoryPage = {
  rows: [],
  sessions: {},
};

interface HistoryQueryUiState {
  resultFilter: GameHistoryResultFilter;
  rivalCfnId: number | null;
  recurringOnly: boolean;
  sortKey: GameHistorySortKey;
  sortDirection: SortDirection;
  page: number;
  pageSize: GameHistoryPageSize;
}

function syncBrowserUrl(
  nextTab: ActiveTab,
  nextRivalCfnId: number | null,
  mode: "push" | "replace" = "push",
): void {
  if (typeof window === "undefined") {
    return;
  }
  const nextUrl = buildDashboardUrl(
    window.location.pathname,
    window.location.search,
    window.location.hash,
    { tab: nextTab, rivalCfnId: nextRivalCfnId },
  );
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextUrl === currentUrl) {
    return;
  }
  if (mode === "replace") {
    window.history.replaceState(null, "", nextUrl);
  } else {
    window.history.pushState(null, "", nextUrl);
  }
}

export function App() {
  const initialUrlRef = useRef<DashboardUrlState | null>(null);
  if (initialUrlRef.current === null) {
    initialUrlRef.current = parseDashboardUrlState(
      typeof window !== "undefined" ? window.location.search : "",
    );
  }

  const [activeTab, setActiveTab] = useState<ActiveTab>(initialUrlRef.current.tab);
  const [summary, setSummary] = useState<SummaryJson | null>(null);
  const [summaryLoaded, setSummaryLoaded] = useState(false);

  const [dbReady, setDbReady] = useState(false);
  const [dbError, setDbError] = useState<string | null>(null);
  const [queryLoading, setQueryLoading] = useState(false);

  const [filterOptions, setFilterOptions] = useState<FilterOptions>(EMPTY_OPTIONS);
  const [filters, setFilters] = useState<DashboardFilters>(INITIAL_FILTERS);
  const [defaultFilters, setDefaultFilters] = useState<DashboardFilters>(INITIAL_FILTERS);

  const [kpis, setKpis] = useState<OverviewKpis | null>(null);
  const [historySummary, setHistorySummary] = useState<GameHistorySummary | null>(null);
  const [historyPage, setHistoryPage] = useState<GameHistoryPage>(EMPTY_HISTORY_PAGE);
  const [historySearchInput, setHistorySearchInput] = useState("");
  const [debouncedHistorySearch, setDebouncedHistorySearch] = useState("");
  const [historyOptions, setHistoryOptions] = useState<HistoryQueryUiState>({
    resultFilter: "all",
    rivalCfnId: initialUrlRef.current.rivalCfnId,
    recurringOnly: false,
    sortKey: "playedAt",
    sortDirection: "descending",
    page: 1,
    pageSize: 25,
  });
  const [trajectory, setTrajectory] = useState<MrTrajectoryPoint[]>([]);
  const [matchups, setMatchups] = useState<MatchupRow[]>([]);
  const [ft2Data, setFt2Data] = useState<Ft2AdaptationData | null>(null);
  const [sideAuditData, setSideAuditData] = useState<SideAuditData | null>(null);
  const [roundFinishesData, setRoundFinishesData] = useState<RoundFinishesData | null>(null);
  const [sessionStaminaData, setSessionStaminaData] = useState<SessionStaminaData | null>(null);
  const [rivalsData, setRivalsData] = useState<RivalRow[]>([]);
  const [rivalSearch, setRivalSearch] = useState("");
  const [debouncedRivalSearch, setDebouncedRivalSearch] = useState("");
  const [syncedRivalSearch, setSyncedRivalSearch] = useState("");

  const dbRef = useRef<DashboardDb | null>(null);
  const cacheRef = useRef<{
    key: string;
    loaded: Set<DataKey>;
    rivalsSearch: string;
    historySummaryKey: string;
    historyPageKey: string;
  }>({
    key: "",
    loaded: new Set(),
    rivalsSearch: "",
    historySummaryKey: "",
    historyPageKey: "",
  });

  useEffect(() => {
    let cancelled = false;

    async function init() {
      try {
        const sum = await fetchSummaryJson();
        if (!cancelled && sum) {
          setSummary(sum);
          setKpis(kpisFromSummary(sum));
          setMatchups(matchupsFromSummary(sum));
          setFt2Data(ft2FromSummary(sum));
          setSideAuditData(sideAuditFromSummary(sum));
          if (initialUrlRef.current?.rivalCfnId === null) {
            const hydratedHistory = gameHistoryFromSummary(sum);
            if (hydratedHistory) {
              setHistorySummary(hydratedHistory.summary);
              setHistoryPage(hydratedHistory.page);
            }
          }
          const initialChar = sum.activePhaseScope?.charId ?? sum.player.mainChar;
          const initialPhase = sum.activePhase?.phaseId ?? "all";
          const seededFilters: DashboardFilters = {
            ...INITIAL_FILTERS,
            charId: initialChar,
            phaseId: initialPhase,
          };
          setDefaultFilters(seededFilters);
          setFilters(seededFilters);
          setFilterOptions({
            phases: sum.phases.map((p) => ({
              phaseId: p.phaseId,
              phaseName: p.name,
              season: p.season,
              patchVersion: p.patchVersion,
            })),
            patches: Array.from(new Set(sum.phases.map((p) => p.patchVersion))),
            characters: sum.characters.map((c) => c.charId),
            minPlayedAt: sum.totals.firstMatchAt,
            maxPlayedAt: sum.totals.lastMatchAt,
          });
        }
      } catch (err) {
        if (!cancelled) {
          setDbError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) {
          setSummaryLoaded(true);
        }
      }

      try {
        const db = await createDashboardDb();
        if (cancelled) {
          await db.close();
          return;
        }
        dbRef.current = db;
        const opts = await db.queryFilterOptions();
        if (!cancelled) {
          setFilterOptions(opts);
          setDbReady(true);
        }
      } catch (err) {
        if (!cancelled) {
          const message = err instanceof Error ? err.message : String(err);
          setDbError(
            message === "MISSING_PARQUET"
              ? "No matches.parquet export found yet. Run `bun run sf6 export` to populate data/export/."
              : message,
          );
        }
      }
    }

    void init();

    return () => {
      cancelled = true;
      const activeDb = dbRef.current;
      dbRef.current = null;
      if (activeDb) {
        void activeDb.close();
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handlePopState = () => {
      const next = parseDashboardUrlState(window.location.search);
      setActiveTab(next.tab);
      setHistoryOptions((prev) =>
        prev.rivalCfnId === next.rivalCfnId
          ? prev
          : { ...prev, rivalCfnId: next.rivalCfnId, page: 1 },
      );
    };
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedHistorySearch((prev) => {
        if (prev !== historySearchInput) {
          setHistoryOptions((opts) => (opts.page === 1 ? opts : { ...opts, page: 1 }));
        }
        return historySearchInput;
      });
    }, 150);
    return () => {
      clearTimeout(timer);
    };
  }, [historySearchInput]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedRivalSearch(rivalSearch);
    }, 150);
    return () => {
      clearTimeout(timer);
    };
  }, [rivalSearch]);

  const historyFilterOptions = useMemo<GameHistoryFilterOptions>(
    () => ({
      searchQuery: debouncedHistorySearch,
      resultFilter: historyOptions.resultFilter,
      rivalCfnId: historyOptions.rivalCfnId,
      recurringOnly: historyOptions.recurringOnly,
    }),
    [
      debouncedHistorySearch,
      historyOptions.resultFilter,
      historyOptions.rivalCfnId,
      historyOptions.recurringOnly,
    ],
  );

  const historyQueryOptions = useMemo<GameHistoryQueryOptions>(
    () => ({
      ...historyFilterOptions,
      sortKey: historyOptions.sortKey,
      sortDirection: historyOptions.sortDirection,
      page: historyOptions.page,
      pageSize: historyOptions.pageSize,
    }),
    [
      historyFilterOptions,
      historyOptions.sortKey,
      historyOptions.sortDirection,
      historyOptions.page,
      historyOptions.pageSize,
    ],
  );

  useEffect(() => {
    const db = dbRef.current;
    if (!dbReady || !db) {
      return;
    }

    const filtersKey = JSON.stringify(filters);
    if (cacheRef.current.key !== filtersKey) {
      cacheRef.current = {
        key: filtersKey,
        loaded: new Set(),
        rivalsSearch: "",
        historySummaryKey: "",
        historyPageKey: "",
      };
    }

    const normalizedSearch = debouncedRivalSearch.trim();
    if (activeTab === "rivals" && cacheRef.current.rivalsSearch !== normalizedSearch) {
      cacheRef.current.loaded.delete("rivals");
    }

    const nextHistorySummaryKey = JSON.stringify(historyFilterOptions);
    const nextHistoryPageKey = JSON.stringify(historyQueryOptions);
    if (activeTab === "history") {
      if (cacheRef.current.historySummaryKey !== nextHistorySummaryKey) {
        cacheRef.current.loaded.delete("historySummary");
      }
      if (cacheRef.current.historyPageKey !== nextHistoryPageKey) {
        cacheRef.current.loaded.delete("historyPage");
      }
    }

    const required = getRequiredKeysForTab(activeTab);
    const missing = required.filter((k) => !cacheRef.current.loaded.has(k));
    if (missing.length === 0) {
      return;
    }

    let cancelled = false;
    setQueryLoading(true);

    Promise.all(
      missing.map(async (key) => {
        switch (key) {
          case "kpis":
            return ["kpis", await db.queryOverviewKpis(filters)] as const;
          case "historySummary":
            return [
              "historySummary",
              await db.queryGameHistorySummary(filters, historyFilterOptions),
            ] as const;
          case "historyPage":
            return [
              "historyPage",
              await db.queryGameHistoryPage(filters, historyQueryOptions),
            ] as const;
          case "trajectory":
            return ["trajectory", await db.queryMrTrajectory(filters)] as const;
          case "matchups":
            return ["matchups", await db.queryMatchupMatrix(filters)] as const;
          case "adaptation":
            return ["adaptation", await db.queryFt2Adaptation(filters)] as const;
          case "sides":
            return ["sides", await db.querySideAudit(filters)] as const;
          case "finishes":
            return ["finishes", await db.queryRoundFinishes(filters)] as const;
          case "stamina":
            return ["stamina", await db.querySessionStamina(filters)] as const;
          case "rivals":
            return ["rivals", await db.queryRivals(filters, 250, normalizedSearch)] as const;
        }
      }),
    )
      .then((results) => {
        if (cancelled) return;
        for (const [key, value] of results) {
          cacheRef.current.loaded.add(key);
          switch (key) {
            case "kpis":
              setKpis(value);
              break;
            case "historySummary":
              cacheRef.current.historySummaryKey = nextHistorySummaryKey;
              setHistorySummary(value);
              break;
            case "historyPage":
              cacheRef.current.historyPageKey = nextHistoryPageKey;
              setHistoryPage(value);
              break;
            case "trajectory":
              setTrajectory(value);
              break;
            case "matchups":
              setMatchups(value);
              break;
            case "adaptation":
              setFt2Data(value);
              break;
            case "sides":
              setSideAuditData(value);
              break;
            case "finishes":
              setRoundFinishesData(value);
              break;
            case "stamina":
              setSessionStaminaData(value);
              break;
            case "rivals":
              cacheRef.current.rivalsSearch = normalizedSearch;
              setSyncedRivalSearch(normalizedSearch);
              setRivalsData(value);
              break;
          }
        }
        setDbError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setDbError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) {
          setQueryLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    activeTab,
    dbReady,
    debouncedRivalSearch,
    filters,
    historyFilterOptions,
    historyQueryOptions,
  ]);

  const handleFiltersChange = (next: DashboardFilters) => {
    setFilters(next);
    setHistoryOptions((prev) => (prev.page === 1 ? prev : { ...prev, page: 1 }));
  };

  const handleResetFilters = () => {
    setFilters(defaultFilters);
    setHistoryOptions((prev) => (prev.page === 1 ? prev : { ...prev, page: 1 }));
  };

  const handleSelectRival = (cfnId: number) => {
    setActiveTab("history");
    setHistoryOptions((prev) => ({
      ...prev,
      rivalCfnId: cfnId,
      page: 1,
    }));
    syncBrowserUrl("history", cfnId, "push");
  };

  const handleClearRival = () => {
    setHistoryOptions((prev) => ({
      ...prev,
      rivalCfnId: null,
      page: 1,
    }));
    syncBrowserUrl(activeTab, null, "push");
  };

  const handleResetHistoryAndFilters = () => {
    setHistorySearchInput("");
    setDebouncedHistorySearch("");
    setHistoryOptions((prev) => ({
      ...prev,
      resultFilter: "all",
      rivalCfnId: null,
      recurringOnly: false,
      page: 1,
    }));
    setFilters(defaultFilters);
    syncBrowserUrl(activeTab, null, "push");
  };

  const statusText = useMemo(() => {
    if (dbError) return dbError;
    if (dbReady && queryLoading) return "Querying Parquet…";
    if (dbReady) return "DuckDB-WASM ready · Local columnar queries";
    if (summaryLoaded && summary) return "Summary loaded · Initializing DuckDB-WASM…";
    return "Loading dashboard…";
  }, [dbError, dbReady, queryLoading, summary, summaryLoaded]);

  const playerCfn = summary?.player.cfnId ?? DEFAULT_CFN_ID;
  const activeCharLabel =
    filters.charId === "all" ? "All Characters" : formatCharacterName(filters.charId);
  const unlinkedProfileMr = useMemo(
    () => selectUnlinkedProfileMr(summary, filters),
    [summary, filters],
  );

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="brand-block">
          <div className="brand-eyebrow">
            SF6 Ranked Analytics · CFN {playerCfn} · {activeCharLabel}
          </div>
          <h1>Ryu Ranked Tracker</h1>
        </div>

        <div className={`engine-badge ${dbReady ? "ready" : dbError ? "error" : "loading"}`}>
          <span className="status-dot" aria-hidden="true" />
          <span>{statusText}</span>
        </div>
      </header>

      <nav aria-label="Dashboard Views" className="view-tabs">
        {TAB_ITEMS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={`tab-button ${activeTab === tab.id ? "active" : ""}`}
            aria-current={activeTab === tab.id ? "page" : undefined}
            onClick={(e) => {
              setActiveTab(tab.id);
              syncBrowserUrl(tab.id, historyOptions.rivalCfnId, "push");
              e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
            }}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      <main className="app-main">
        {summaryLoaded && !summary && dbError && (
          <div role="alert" className="setup-banner">
            <strong>Export data not found:</strong> {dbError}
          </div>
        )}

        <FilterBar
          filters={filters}
          defaultFilters={defaultFilters}
          options={filterOptions}
          disabled={!dbReady}
          onChange={handleFiltersChange}
          onReset={handleResetFilters}
        />

        <KpiStrip
          kpis={kpis}
          loading={!summaryLoaded || queryLoading}
          latestProfileMr={unlinkedProfileMr}
        />

        {(activeTab === "history" || activeTab === "overview" || activeTab === "trajectory") && (
          <MrTrajectory points={trajectory} loading={queryLoading || !dbReady} dbReady={dbReady} />
        )}

        {activeTab === "history" && (
          <GameHistory
            summary={historySummary}
            pageData={historyPage}
            options={historyQueryOptions}
            searchInput={historySearchInput}
            loading={queryLoading}
            dbReady={dbReady}
            summaryLoaded={summaryLoaded}
            hasDbError={dbError !== null}
            onSearchInputChange={setHistorySearchInput}
            onResultFilterChange={(resultFilter) =>
              setHistoryOptions((prev) => ({ ...prev, resultFilter, page: 1 }))
            }
            onRecurringOnlyChange={(recurringOnly) =>
              setHistoryOptions((prev) => ({ ...prev, recurringOnly, page: 1 }))
            }
            onPageSizeChange={(pageSize) =>
              setHistoryOptions((prev) => ({ ...prev, pageSize, page: 1 }))
            }
            onSortChange={(sortKey, sortDirection) =>
              setHistoryOptions((prev) => ({ ...prev, sortKey, sortDirection, page: 1 }))
            }
            onPageChange={(page) => setHistoryOptions((prev) => ({ ...prev, page }))}
            onSelectRival={handleSelectRival}
            onClearRival={handleClearRival}
            onResetAll={handleResetHistoryAndFilters}
          />
        )}

        {(activeTab === "overview" || activeTab === "matchups") && (
          <MatchupMatrix rows={matchups} loading={queryLoading} />
        )}

        {activeTab === "adaptation" && (
          <Ft2Adaptation data={ft2Data} loading={queryLoading || !dbReady} />
        )}

        {activeTab === "sides" && (
          <SideAudit data={sideAuditData} loading={queryLoading || !dbReady} />
        )}

        {activeTab === "finishes" && (
          <RoundFinishes data={roundFinishesData} loading={queryLoading || !dbReady} />
        )}

        {activeTab === "stamina" && (
          <SessionStamina data={sessionStaminaData} loading={queryLoading || !dbReady} />
        )}

        {activeTab === "rivals" && (
          <RivalsTable
            rows={rivalsData}
            loading={queryLoading || !dbReady}
            searchQuery={rivalSearch}
            syncedSearchQuery={syncedRivalSearch}
            onSearchChange={setRivalSearch}
            onSelectRival={handleSelectRival}
          />
        )}
      </main>
    </div>
  );
}
