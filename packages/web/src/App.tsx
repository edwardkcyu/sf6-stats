import { useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_CFN_ID, DEFAULT_MAIN_CHAR } from "@sf6-stats/shared/constants";
import { computeDailyPerformance } from "@sf6-stats/shared/daily";
import { formatCharacterName, selectUnlinkedProfileMr } from "./analytics/math";
import {
  buildDashboardUrl,
  parseDashboardUrlState,
  type DashboardUrlState,
} from "./analytics/urlState";
import {
  fetchHealth,
  fetchHistory,
  fetchPlayStats,
  fetchTrajectory,
  type ApiFilterQuery,
} from "./api/client";
import { FilterBar } from "./components/FilterBar";
import { KpiStrip } from "./components/KpiStrip";
import { SyncHeader } from "./components/SyncHeader";
import type {
  DashboardFilters,
  FilterOptions,
  GameHistoryFilterOptions,
  GameHistoryPageSize,
  GameHistoryQueryOptions,
  GameHistoryResultFilter,
  GameHistorySortKey,
  HealthResponse,
  HistoryResponse,
  PlayStatsResponse,
  SortDirection,
  TrajectoryResponse,
} from "./types";
import { CornerPressure } from "./views/CornerPressure";
import { DailyPerformance } from "./views/DailyPerformance";
import { GameHistory } from "./views/GameHistory";
import { MrTrajectory } from "./views/MrTrajectory";

const INITIAL_FILTER_QUERY: ApiFilterQuery = {
  charId: "",
  phaseId: null,
  oppControlType: "all",
  dateFrom: "",
  dateTo: "",
};

const EMPTY_OPTIONS: FilterOptions = {
  phases: [],
  characters: [DEFAULT_MAIN_CHAR],
  minPlayedAt: null,
  maxPlayedAt: null,
};

interface HistoryQueryUiState {
  resultFilter: GameHistoryResultFilter;
  rivalCfnId: number | null;
  recurringOnly: boolean;
  selectedDay: string | null;
  sortKey: GameHistorySortKey;
  sortDirection: SortDirection;
  page: number;
  pageSize: GameHistoryPageSize;
}

function syncBrowserUrl(nextState: DashboardUrlState, mode: "push" | "replace" = "push"): void {
  if (typeof window === "undefined") {
    return;
  }
  const nextUrl = buildDashboardUrl(
    window.location.pathname,
    window.location.search,
    window.location.hash,
    nextState,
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

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [trajectoryError, setTrajectoryError] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [playStatsError, setPlayStatsError] = useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);

  const [filterQuery, setFilterQuery] = useState<ApiFilterQuery>(INITIAL_FILTER_QUERY);
  const [defaultCharId, setDefaultCharId] = useState<string>(DEFAULT_MAIN_CHAR);
  const [defaultPhaseId, setDefaultPhaseId] = useState<number | "all">("all");
  const [filterOptions, setFilterOptions] = useState<FilterOptions>(EMPTY_OPTIONS);

  const [trajectoryData, setTrajectoryData] = useState<TrajectoryResponse | null>(null);
  const [trajectoryLoading, setTrajectoryLoading] = useState(true);

  const [historyData, setHistoryData] = useState<HistoryResponse | null>(null);
  const [historyLoading, setHistoryLoading] = useState(true);

  const [playStatsData, setPlayStatsData] = useState<PlayStatsResponse | null>(null);
  const [playStatsLoading, setPlayStatsLoading] = useState(true);
  const [cornerPressureScrollNonce, setCornerPressureScrollNonce] = useState(0);

  const [historySearchInput, setHistorySearchInput] = useState("");
  const [debouncedHistorySearch, setDebouncedHistorySearch] = useState("");
  const [historyScrollNonce, setHistoryScrollNonce] = useState(0);
  const [historyOptions, setHistoryOptions] = useState<HistoryQueryUiState>({
    resultFilter: "all",
    rivalCfnId: initialUrlRef.current.rivalCfnId,
    recurringOnly: false,
    selectedDay: initialUrlRef.current.selectedDay,
    sortKey: "playedAt",
    sortDirection: "descending",
    page: 1,
    pageSize: 25,
  });

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handlePopState = () => {
      const next = parseDashboardUrlState(window.location.search);
      setHistoryOptions((prev) =>
        prev.rivalCfnId === next.rivalCfnId && prev.selectedDay === next.selectedDay
          ? prev
          : {
              ...prev,
              rivalCfnId: next.rivalCfnId,
              selectedDay: next.selectedDay,
              page: 1,
            },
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
    const controller = new AbortController();
    fetchHealth({ signal: controller.signal })
      .then((res) => {
        setHealth(res);
        setHealthError(null);
        if (res.mainChar) {
          setDefaultCharId(res.mainChar);
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setHealthError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      controller.abort();
    };
  }, [refreshNonce]);

  useEffect(() => {
    const controller = new AbortController();
    setTrajectoryLoading(true);
    fetchTrajectory(filterQuery, { signal: controller.signal })
      .then((res) => {
        setTrajectoryData(res);
        setFilterOptions(res.filterOptions);
        if (filterQuery.charId === "" && res.scope.charId) {
          setDefaultCharId(res.scope.charId);
        }
        if (filterQuery.phaseId === null) {
          setDefaultPhaseId(res.scope.phaseId);
        }
        setTrajectoryError(null);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setTrajectoryError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setTrajectoryLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [filterQuery, refreshNonce]);

  const historyFilterOptions = useMemo<GameHistoryFilterOptions>(
    () => ({
      searchQuery: debouncedHistorySearch,
      resultFilter: historyOptions.resultFilter,
      rivalCfnId: historyOptions.rivalCfnId,
      recurringOnly: historyOptions.recurringOnly,
      selectedDay: historyOptions.selectedDay,
    }),
    [
      debouncedHistorySearch,
      historyOptions.resultFilter,
      historyOptions.rivalCfnId,
      historyOptions.recurringOnly,
      historyOptions.selectedDay,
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
    const controller = new AbortController();
    setHistoryLoading(true);
    fetchHistory(filterQuery, historyQueryOptions, { signal: controller.signal })
      .then((res) => {
        setHistoryData(res);
        setHistoryError(null);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setHistoryError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setHistoryLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [filterQuery, historyQueryOptions, refreshNonce]);

  useEffect(() => {
    const controller = new AbortController();
    setPlayStatsLoading(true);
    fetchPlayStats(
      {
        phaseId: filterQuery.phaseId,
        dateFrom: filterQuery.dateFrom,
        dateTo: filterQuery.dateTo,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        setPlayStatsData(res);
        setPlayStatsError(null);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setPlayStatsError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setPlayStatsLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [filterQuery.phaseId, filterQuery.dateFrom, filterQuery.dateTo, refreshNonce]);

  const resolvedCharId = filterQuery.charId || trajectoryData?.scope.charId || defaultCharId;
  const resolvedPhaseId = filterQuery.phaseId ?? trajectoryData?.scope.phaseId ?? defaultPhaseId;

  const uiFilters: DashboardFilters = useMemo(
    () => ({
      charId: resolvedCharId,
      phaseId: resolvedPhaseId,
      oppControlType: filterQuery.oppControlType,
      dateFrom: filterQuery.dateFrom,
      dateTo: filterQuery.dateTo,
    }),
    [filterQuery, resolvedCharId, resolvedPhaseId],
  );

  const defaultFilters: DashboardFilters = useMemo(
    () => ({
      charId: defaultCharId,
      phaseId: defaultPhaseId,
      oppControlType: "all",
      dateFrom: "",
      dateTo: "",
    }),
    [defaultCharId, defaultPhaseId],
  );

  const handleFiltersChange = (next: DashboardFilters) => {
    setFilterQuery((prev) => ({
      ...next,
      phaseId: prev.phaseId === null && next.phaseId === defaultPhaseId ? null : next.phaseId,
    }));
    setHistoryOptions((prev) => (prev.page === 1 ? prev : { ...prev, page: 1 }));
  };

  const handleResetFilters = () => {
    setFilterQuery({
      ...defaultFilters,
      charId: "",
      phaseId: null,
    });
    setHistoryOptions((prev) => (prev.page === 1 ? prev : { ...prev, page: 1 }));
  };

  const handleSelectRival = (cfnId: number) => {
    setHistoryOptions((prev) => ({
      ...prev,
      rivalCfnId: cfnId,
      page: 1,
    }));
    syncBrowserUrl({ rivalCfnId: cfnId, selectedDay: historyOptions.selectedDay }, "push");
  };

  const handleClearRival = () => {
    setHistoryOptions((prev) => ({
      ...prev,
      rivalCfnId: null,
      page: 1,
    }));
    syncBrowserUrl({ rivalCfnId: null, selectedDay: historyOptions.selectedDay }, "push");
  };

  const handleToggleDay = (date: string) => {
    const nextDay = historyOptions.selectedDay === date ? null : date;
    setHistoryOptions((prev) => ({
      ...prev,
      selectedDay: nextDay,
      page: 1,
    }));
    syncBrowserUrl({ rivalCfnId: historyOptions.rivalCfnId, selectedDay: nextDay }, "push");
  };

  const handlePinDayAndScroll = (date: string) => {
    if (historyOptions.selectedDay !== date) {
      setHistoryOptions((prev) => ({
        ...prev,
        selectedDay: date,
        page: 1,
      }));
      syncBrowserUrl({ rivalCfnId: historyOptions.rivalCfnId, selectedDay: date }, "push");
    }
    setHistoryScrollNonce((n) => n + 1);
  };

  const handleClearDay = () => {
    setHistoryOptions((prev) => ({
      ...prev,
      selectedDay: null,
      page: 1,
    }));
    syncBrowserUrl({ rivalCfnId: historyOptions.rivalCfnId, selectedDay: null }, "push");
  };

  const handleResetHistoryAndFilters = () => {
    setHistorySearchInput("");
    setDebouncedHistorySearch("");
    setHistoryOptions((prev) => ({
      ...prev,
      resultFilter: "all",
      rivalCfnId: null,
      recurringOnly: false,
      selectedDay: null,
      page: 1,
    }));
    setFilterQuery({
      ...defaultFilters,
      charId: "",
      phaseId: null,
    });
    syncBrowserUrl({ rivalCfnId: null, selectedDay: null }, "push");
  };

  const apiError = healthError ?? trajectoryError ?? historyError ?? playStatsError;
  const playerCfn = health?.cfnId ?? DEFAULT_CFN_ID;
  const mainChar = health?.mainChar ?? DEFAULT_MAIN_CHAR;
  const activeCharLabel =
    uiFilters.charId === "all" ? "All Characters" : formatCharacterName(uiFilters.charId);

  const unlinkedProfileMr = useMemo(
    () => selectUnlinkedProfileMr(trajectoryData?.latestProfileMr, uiFilters),
    [trajectoryData?.latestProfileMr, uiFilters],
  );

  const dailyData = useMemo(
    () => computeDailyPerformance(trajectoryData?.points ?? [], trajectoryData?.lpPoints ?? []),
    [trajectoryData?.points, trajectoryData?.lpPoints],
  );

  const pinnedDayRow = useMemo(() => {
    if (historyOptions.selectedDay === null) {
      return null;
    }
    return dailyData.days.find((d) => d.date === historyOptions.selectedDay) ?? null;
  }, [dailyData.days, historyOptions.selectedDay]);

  const pinnedDayOutsideRange = Boolean(
    historyOptions.selectedDay !== null &&
    ((filterQuery.dateFrom && historyOptions.selectedDay < filterQuery.dateFrom) ||
      (filterQuery.dateTo && historyOptions.selectedDay > filterQuery.dateTo)),
  );

  const trajectoryLoaded = trajectoryData !== null;
  const historyLoaded = historyData !== null;

  return (
    <div className="app-shell">
      <SyncHeader
        cfnId={playerCfn}
        mainChar={mainChar}
        activeCharLabel={activeCharLabel}
        health={health}
        apiError={apiError}
        loading={trajectoryLoading || historyLoading || playStatsLoading}
        onSyncComplete={() => setRefreshNonce((n) => n + 1)}
      />

      <main className="app-main">
        {apiError && (
          <div role="alert" className="setup-banner">
            <strong>Failed to load Worker API:</strong> {apiError}
          </div>
        )}

        <FilterBar
          filters={uiFilters}
          defaultFilters={defaultFilters}
          options={filterOptions}
          disabled={!trajectoryLoaded && apiError === null}
          onChange={handleFiltersChange}
          onReset={handleResetFilters}
        />

        <KpiStrip
          kpis={trajectoryData?.kpis ?? null}
          loading={trajectoryLoading}
          latestProfileMr={unlinkedProfileMr}
          latestDay={dailyData.latestDay}
          latestDayIsToday={dailyData.latestDayIsToday}
          selectedDay={historyOptions.selectedDay}
          onSelectDay={handlePinDayAndScroll}
          latestPlayStats={playStatsData?.latest ?? null}
          playStatsLoading={playStatsLoading}
          onFocusCornerPressure={() => setCornerPressureScrollNonce((n) => n + 1)}
        />

        <MrTrajectory
          points={trajectoryData?.points ?? []}
          lpPoints={trajectoryData?.lpPoints ?? []}
          loading={trajectoryLoading}
          initialLoaded={trajectoryLoaded}
        />

        <DailyPerformance
          data={dailyData}
          loading={trajectoryLoading}
          initialLoaded={trajectoryLoaded}
          selectedDay={historyOptions.selectedDay}
          onSelectDay={handleToggleDay}
        />

        <CornerPressure
          data={playStatsData}
          loading={playStatsLoading}
          initialLoaded={playStatsData !== null}
          scrollSignal={cornerPressureScrollNonce}
        />

        <GameHistory
          summary={historyData?.summary ?? null}
          rows={historyData?.rows ?? []}
          pagination={historyData?.pagination ?? null}
          options={historyQueryOptions}
          searchInput={historySearchInput}
          loading={historyLoading}
          initialLoaded={historyLoaded}
          hasError={historyError !== null}
          pinnedDayRow={pinnedDayRow}
          pinnedDayTimeZone={dailyData.timeZone}
          pinnedDayOutsideRange={pinnedDayOutsideRange}
          scrollSignal={historyScrollNonce}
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
          onClearDay={handleClearDay}
          onResetAll={handleResetHistoryAndFilters}
        />
      </main>
    </div>
  );
}
