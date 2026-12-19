import type { ControlType, MatchResult } from "@sf6-stats/shared/constants";

/** Global dashboard filter state applied to Worker API queries. */
export interface DashboardFilters {
  charId: string;
  phaseId: number | "all";
  patchVersion: string | "all";
  oppControlType: "all" | "classic" | "modern";
  dateFrom: string;
  dateTo: string;
}

/** Phase dropdown option returned by `GET /api/trajectory`. */
export interface PhaseOption {
  phaseId: number;
  phaseName: string;
  season: number;
  patchVersion: string;
}

/** Balance patch dropdown option returned by `GET /api/trajectory`. */
export interface PatchOption {
  patchVersion: string;
  name: string;
  season: number;
  startsAt: number;
  endsAt: number | null;
}

/** Available filter options derived from the Worker D1 dataset. */
export interface FilterOptions {
  phases: PhaseOption[];
  patches: string[];
  patchDetails?: PatchOption[];
  characters: string[];
  minPlayedAt: number | null;
  maxPlayedAt: number | null;
}

/** Health metadata returned by `GET /api/health`. */
export interface HealthResponse {
  status: string;
  service: string;
  version: string;
  cfnId: number;
  mainChar: string;
  knownMatchesCount: number;
  lastSyncedAt: number | null;
}

/** Filtered KPI summary returned by `GET /api/trajectory`. */
export interface OverviewKpis {
  matches: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  startingMr: number | null;
  currentMr: number | null;
  currentRankCode: number | null;
  peakMr: number | null;
  lowMr: number | null;
  netMr: number | null;
  lpMatches: number;
}

/** Latest `/play` per-character rating snapshot metadata returned by `GET /api/trajectory`. */
export interface LatestProfileRating {
  charId: string;
  phaseId: number;
  masterRating: number;
  masterRatingRanking: number;
  leaguePoint: number | null;
  leagueRank: number;
  capturedAt: number;
  linkedToLatestMatch: boolean;
}

/** Chronological MR point returned by `GET /api/trajectory`. */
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
}

/** Enriched MR trajectory point with intra-phase 25-match and 100-match EMAs. */
export interface MrTrajectoryWithEma extends MrTrajectoryPoint {
  matchIndex: number;
  ema25: number;
  ema100: number;
}

/** Chronological LP point returned by `GET /api/trajectory`. */
export interface LpTrajectoryPoint {
  replayId: string;
  playedAt: number;
  phaseId: number;
  phaseName: string;
  patchVersion: string;
  myCharId: string;
  lp: number;
  lpBefore: number | null;
  lpDelta: number | null;
  result: MatchResult;
  oppCharId: string;
  oppControlType: ControlType;
  oppLp: number | null;
}

/** Enriched LP trajectory point with 25-match EMA. */
export interface LpTrajectoryWithEma extends LpTrajectoryPoint {
  matchIndex: number;
  ema25: number;
}

/** Payload returned by `GET /api/trajectory`. */
export interface TrajectoryResponse {
  scope: {
    charId: string;
    phaseId: number | "all";
  };
  filterOptions: FilterOptions;
  kpis: OverviewKpis;
  latestProfileMr: LatestProfileRating | null;
  points: MrTrajectoryPoint[];
  lpPoints: LpTrajectoryPoint[];
}

export type SortDirection = "ascending" | "descending";

export type GameHistoryResultFilter = "all" | "win" | "loss" | "draw";

export type GameHistorySortKey = "playedAt" | "mrDelta" | "myMrAfter" | "oppMr";

export type GameHistoryPageSize = 25 | 50 | 100;

/** Filter options for Game History summary and paginated queries. */
export interface GameHistoryFilterOptions {
  searchQuery: string;
  resultFilter: GameHistoryResultFilter;
  rivalCfnId: number | null;
  recurringOnly: boolean;
  selectedDay: string | null;
}

/** Query options for paginated Game History table rows. */
export interface GameHistoryQueryOptions extends GameHistoryFilterOptions {
  sortKey: GameHistorySortKey;
  sortDirection: SortDirection;
  page: number;
  pageSize: GameHistoryPageSize;
}

/** Single chronological match row returned by `GET /api/history`. */
export interface GameHistoryRow {
  replayId: string;
  playedAt: number;
  phaseId: number;
  phaseName: string;
  patchVersion: string;
  myCharId: string;
  mySide: number | null;
  result: MatchResult;
  roundsWon: number;
  roundsLost: number;
  roundFinishes: string | null;
  ratingType: "MR" | "LP";
  myMrBefore: number | null;
  myMrAfter: number | null;
  mrDelta: number | null;
  myLpBefore: number | null;
  myLpAfter: number | null;
  lpDelta: number | null;
  oppCfnId: number;
  oppNameSnapshot: string;
  oppLatestName: string;
  oppCharId: string;
  oppControlType: ControlType;
  oppMr: number | null;
  oppLp: number | null;
  oppLifeGames: number;
  oppLifeWins: number;
  oppLifeLosses: number;
  oppLifeDraws: number;
  oppLifeNetMr: number;
  oppAliasCount: number;
}

/** Pinned rival lifetime summary for the Game History context banner. */
export interface GameHistoryPinnedRival {
  cfnId: number;
  latestName: string;
  primaryCharId: string;
  primaryControlType: ControlType;
  lifeGames: number;
  lifeWins: number;
  lifeLosses: number;
  lifeDraws: number;
  lifeNetMr: number;
}

/** Aggregated Game History summary & optional pinned rival metadata. */
export interface GameHistorySummary {
  totalMatches: number;
  wins: number;
  losses: number;
  draws: number;
  netMr: number;
  pinnedRival: GameHistoryPinnedRival | null;
}

/** Pagination metadata returned by `GET /api/history`. */
export interface GameHistoryPagination {
  page: number;
  pageSize: GameHistoryPageSize;
  totalMatches: number;
  totalPages: number;
}

/** Payload returned by `GET /api/history`. */
export interface HistoryResponse {
  scope: {
    charId: string;
    phaseId: number | "all";
  };
  summary: GameHistorySummary;
  pagination: GameHistoryPagination;
  rows: GameHistoryRow[];
}
