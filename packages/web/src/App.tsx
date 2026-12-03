import { useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_CFN_ID, DEFAULT_MAIN_CHAR } from "@sf6-stats/shared";
import { formatCharacterName } from "./analytics/math";
import { FilterBar } from "./components/FilterBar";
import { KpiStrip } from "./components/KpiStrip";
import { createDashboardDb, fetchSummaryJson, type DashboardDb } from "./db/duckdb";
import type {
  DashboardFilters,
  FilterOptions,
  MatchupRow,
  MrTrajectoryPoint,
  OverviewKpis,
  SummaryJson,
} from "./types";
import { MatchupMatrix } from "./views/MatchupMatrix";
import { MrTrajectory } from "./views/MrTrajectory";

type ActiveTab = "overview" | "trajectory" | "matchups";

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

export function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>("overview");
  const [summary, setSummary] = useState<SummaryJson | null>(null);
  const [summaryLoaded, setSummaryLoaded] = useState(false);

  const [dbReady, setDbReady] = useState(false);
  const [dbError, setDbError] = useState<string | null>(null);
  const [queryLoading, setQueryLoading] = useState(false);

  const [filterOptions, setFilterOptions] = useState<FilterOptions>(EMPTY_OPTIONS);
  const [filters, setFilters] = useState<DashboardFilters>(INITIAL_FILTERS);
  const [defaultFilters, setDefaultFilters] = useState<DashboardFilters>(INITIAL_FILTERS);

  const [kpis, setKpis] = useState<OverviewKpis | null>(null);
  const [trajectory, setTrajectory] = useState<MrTrajectoryPoint[]>([]);
  const [matchups, setMatchups] = useState<MatchupRow[]>([]);

  const dbRef = useRef<DashboardDb | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function init() {
      try {
        const sum = await fetchSummaryJson();
        if (!cancelled && sum) {
          setSummary(sum);
          setKpis(kpisFromSummary(sum));
          setMatchups(matchupsFromSummary(sum));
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
    const db = dbRef.current;
    if (!dbReady || !db) {
      return;
    }

    let cancelled = false;
    setQueryLoading(true);

    Promise.all([
      db.queryOverviewKpis(filters),
      db.queryMrTrajectory(filters),
      db.queryMatchupMatrix(filters),
    ])
      .then(([nextKpis, nextTrajectory, nextMatchups]) => {
        if (cancelled) return;
        setKpis(nextKpis);
        setTrajectory(nextTrajectory);
        setMatchups(nextMatchups);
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
  }, [dbReady, filters]);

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
        {(
          [
            { id: "overview", label: "Overview" },
            { id: "trajectory", label: "MR Trajectory" },
            { id: "matchups", label: "Matchup Matrix" },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={`tab-button ${activeTab === tab.id ? "active" : ""}`}
            aria-current={activeTab === tab.id ? "page" : undefined}
            onClick={() => setActiveTab(tab.id)}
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
          onChange={setFilters}
          onReset={() => setFilters(defaultFilters)}
        />

        <KpiStrip kpis={kpis} loading={!summaryLoaded || queryLoading} />

        {(activeTab === "overview" || activeTab === "trajectory") && (
          <MrTrajectory points={trajectory} loading={queryLoading || !dbReady} dbReady={dbReady} />
        )}

        {(activeTab === "overview" || activeTab === "matchups") && (
          <MatchupMatrix rows={matchups} loading={queryLoading} />
        )}
      </main>
    </div>
  );
}
