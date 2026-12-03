import type { ControlType, MatchResult, SetOutcome } from "@sf6-stats/shared";

/** Pre-aggregated per-phase public KPI summary from `data/export/summary.json`. */
export interface SummaryPhase {
  phaseId: number;
  season: number;
  name: string;
  patchVersion: string;
  startsAt: number;
  endsAt: number | null;
  matchesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  startingMr: number | null;
  currentMr: number | null;
  peakMr: number | null;
  lowMr: number | null;
  netMr: number | null;
}

/** Pre-aggregated per-character public summary from `data/export/summary.json`. */
export interface SummaryCharacter {
  charId: string;
  matches: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  latestMr: number | null;
  peakMr: number | null;
}

/** Pre-aggregated matchup row from `data/export/summary.json`. */
export interface SummaryMatchup {
  oppCharId: string;
  oppControlType: ControlType;
  games: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  completedSets: number;
  setsWon: number;
  setWinRatePct: number | null;
  netMr: number;
  eloEdgePct: number | null;
}

/** Public `data/export/summary.json` payload (strictly free of private notes). */
export interface SummaryJson {
  v: 1;
  generatedAt: string;
  player: {
    cfnId: number;
    mainChar: string;
  };
  totals: {
    matches: number;
    wins: number;
    losses: number;
    draws: number;
    winRatePct: number | null;
    sets: number;
    sessions: number;
    uniqueOpponents: number;
    firstMatchAt: number | null;
    lastMatchAt: number | null;
  };
  activePhase: SummaryPhase | null;
  activePhaseScope: {
    charId: string;
    phaseId: number;
  } | null;
  phases: SummaryPhase[];
  characters: SummaryCharacter[];
  topMatchups: SummaryMatchup[];
}

/** Global dashboard filter state applied to DuckDB-WASM queries. */
export interface DashboardFilters {
  charId: string;
  phaseId: number | "all";
  patchVersion: string | "all";
  oppControlType: "all" | "classic" | "modern";
  dateFrom: string;
  dateTo: string;
}

/** Phase dropdown option populated from Parquet metadata. */
export interface PhaseOption {
  phaseId: number;
  phaseName: string;
  season: number;
  patchVersion: string;
}

/** Available filter options derived from the loaded dataset. */
export interface FilterOptions {
  phases: PhaseOption[];
  patches: string[];
  characters: string[];
  minPlayedAt: number | null;
  maxPlayedAt: number | null;
}

/** Filtered KPI summary displayed in the top KpiStrip. */
export interface OverviewKpis {
  matches: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  completedSets: number;
  setsWon: number;
  setWinRatePct: number | null;
  currentMr: number | null;
  currentRankCode: number | null;
  peakMr: number | null;
  lowMr: number | null;
  netMr: number | null;
  lpMatches: number;
}

/** Chronological MR point queried from Parquet for View 1 (MR Trajectory). */
export interface MrTrajectoryPoint {
  replayId: string;
  playedAt: number;
  phaseId: number;
  phaseName: string;
  patchVersion: string;
  myCharId: string;
  mr: number;
  mrBefore: number | null;
  mrDelta: number | null;
  result: MatchResult;
  oppCharId: string;
  oppControlType: ControlType;
  oppMr: number | null;
  setOutcome: SetOutcome;
}

/** Enriched trajectory point with intra-phase 25-match and 100-match EMAs. */
export interface MrTrajectoryWithEma extends MrTrajectoryPoint {
  matchIndex: number;
  ema25: number;
  ema100: number;
}

/** Matchup Matrix row (Opponent Character x Control Type) for View 2. */
export interface MatchupRow {
  oppCharId: string;
  oppControlType: ControlType;
  games: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  completedSets: number;
  setsWon: number;
  setsLost: number;
  setWinRatePct: number | null;
  netMr: number;
  eloEdgePct: number | null;
  eloSamples: number;
}

export type MatchupSortKey =
  | "oppCharId"
  | "oppControlType"
  | "games"
  | "winRatePct"
  | "setWinRatePct"
  | "netMr"
  | "eloEdgePct";

export type SortDirection = "ascending" | "descending";
