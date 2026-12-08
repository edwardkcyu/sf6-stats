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

/** FT2 Best-of-3 adaptation summary from `data/export/summary.json`. */
export interface SummaryFt2 {
  completedWins: number;
  completedLosses: number;
  oneAndDoneWins: number;
  oneAndDoneLosses: number;
  setDraws: number;
  g1WinRatePct: number | null;
  g2AfterWinPct: number | null;
  g2AfterLossPct: number | null;
  g3ClutchWinRatePct: number | null;
}

/** 1P or 2P side execution summary from `data/export/summary.json`. */
export interface SummarySideStats {
  games: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  roundsWon: number;
  roundsLost: number;
  roundWinRatePct: number | null;
  sa3CaFinishes: number;
}

/** Pre-aggregated 1P vs 2P side audit from `data/export/summary.json`. */
export interface SummarySideAudit {
  side1: SummarySideStats;
  side2: SummarySideStats;
  unknownSideGames: number;
}

/** Latest `/play` per-character rating snapshot metadata from `data/export/summary.json`. */
export interface SummaryLatestProfileRating {
  charId: string;
  phaseId: number;
  masterRating: number;
  masterRatingRanking: number;
  leaguePoint: number | null;
  leagueRank: number;
  capturedAt: number;
  linkedToLatestMatch: boolean;
}

/** Public recent match entry in `data/export/summary.json` for instant first-page paint. */
export interface SummaryRecentMatch {
  replayId: string;
  playedAt: number;
  phaseId: number;
  phaseName: string;
  patchVersion: string;
  sessionId: string;
  setId: string;
  gameInSet: number;
  setOutcome: SetOutcome;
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
  sessionStartedAt: number;
  sessionEndedAt: number;
  sessionGames: number;
  sessionWins: number;
  sessionLosses: number;
  sessionDraws: number;
  sessionNetMr: number;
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
  latestProfileMr?: SummaryLatestProfileRating | null;
  phases: SummaryPhase[];
  characters: SummaryCharacter[];
  topMatchups: SummaryMatchup[];
  ft2?: SummaryFt2;
  sideAudit?: SummarySideAudit;
  recentMatches?: SummaryRecentMatch[];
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

/** Single FT2 adaptation stage bucket for View 3. */
export interface Ft2StageBucket {
  games: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
}

/** Complete FT2 Best-of-3 adaptation breakdown for View 3. */
export interface Ft2AdaptationData {
  completedWins: number;
  completedLosses: number;
  oneAndDoneWins: number;
  oneAndDoneLosses: number;
  setDraws: number;
  g1: Ft2StageBucket;
  g2AfterWin: Ft2StageBucket;
  g2AfterLoss: Ft2StageBucket;
  g3Clutch: Ft2StageBucket;
}

/** 1P (Left) or 2P (Right) execution audit metrics for View 4. */
export interface SideAuditStats {
  games: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  roundsWon: number;
  roundsLost: number;
  roundWinRatePct: number | null;
  sa3CaFinishes: number;
  sa3CaRatePct: number | null;
  netMr: number;
}

/** 1P vs 2P side comparison payload for View 4. */
export interface SideAuditData {
  side1: SideAuditStats;
  side2: SideAuditStats;
  unknownSideGames: number;
  winRateGapPct: number | null;
}

export type RoundFinishCategoryId = "sa3_ca" | "sa1_sa2" | "od" | "p" | "ko" | "chip" | "to";

/** Aggregated round finish category row for View 5. */
export interface RoundFinishCategory {
  id: RoundFinishCategoryId;
  label: string;
  wonCount: number;
  lostCount: number;
  wonSharePct: number | null;
  lostSharePct: number | null;
}

/** Round Finish & Meter Cash-Out profile for View 5. */
export interface RoundFinishesData {
  matchesWithFinishes: number;
  totalWonRounds: number;
  totalLostRounds: number;
  totalDrawRounds: number;
  sa3Won: number;
  caWon: number;
  sa3Lost: number;
  caLost: number;
  sa3CaWonRatePct: number | null;
  sa3CaLostRatePct: number | null;
  meteredWonRatePct: number | null;
  categories: RoundFinishCategory[];
}

export type StaminaBucketKey = "1-10" | "11-20" | "21-30" | "31+";

/** Session match-index bucket for View 6 (Session Stamina). */
export interface StaminaBucket {
  key: StaminaBucketKey;
  label: string;
  games: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  sessionsReached: number;
  netMr: number;
  avgMrDelta: number | null;
}

/** Post-loss streak vs baseline split for View 6 (Tilt Guardrail). */
export interface TiltSplit {
  games: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  netMr: number;
  avgMrDelta: number | null;
}

/** Session Stamina & Tilt Guardrail payload for View 6. */
export interface SessionStaminaData {
  totalSessions: number;
  totalGames: number;
  avgMatchesPerSession: number | null;
  longestSessionGames: number;
  buckets: StaminaBucket[];
  after3Losses: TiltSplit;
  baseline: TiltSplit;
}

/** Regional Rival row keyed by immutable `opp_cfn_id` for View 7. */
export interface RivalRow {
  cfnId: number;
  latestName: string;
  aliasCount: number;
  primaryCharId: string;
  primaryControlType: ControlType;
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
  lastOppMr: number | null;
  firstSeenAt: number;
  lastSeenAt: number;
  lifeGames: number;
  lifeWins: number;
  lifeLosses: number;
  lifeDraws: number;
  lifeWinRatePct: number | null;
  lifeNetMr: number;
}

export type RivalSortKey =
  | "latestName"
  | "primaryCharId"
  | "games"
  | "winRatePct"
  | "netMr"
  | "lifeGames"
  | "lifeNetMr"
  | "lastSeenAt";

export type GameHistoryResultFilter = "all" | "win" | "loss" | "draw";

export type GameHistorySortKey = "playedAt" | "mrDelta" | "myMrAfter" | "oppMr";

export type GameHistoryPageSize = 25 | 50 | 100;

/** Filter options for Game History summary and paginated queries. */
export interface GameHistoryFilterOptions {
  searchQuery: string;
  resultFilter: GameHistoryResultFilter;
  rivalCfnId: number | null;
  recurringOnly: boolean;
}

/** Query options for paginated Game History table rows. */
export interface GameHistoryQueryOptions extends GameHistoryFilterOptions {
  sortKey: GameHistorySortKey;
  sortDirection: SortDirection;
  page: number;
  pageSize: GameHistoryPageSize;
}

/** Single chronological match row for the Game History view. */
export interface GameHistoryRow {
  replayId: string;
  playedAt: number;
  phaseId: number;
  phaseName: string;
  patchVersion: string;
  sessionId: string;
  setId: string;
  gameInSet: number;
  setOutcome: SetOutcome;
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

/** Aggregated session metadata for Game History session divider rows. */
export interface GameHistorySessionMeta {
  sessionId: string;
  startedAt: number;
  endedAt: number;
  games: number;
  wins: number;
  losses: number;
  draws: number;
  netMr: number;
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

/** Paginated Game History response with deduplicated session rollups. */
export interface GameHistoryPage {
  rows: GameHistoryRow[];
  sessions: Record<string, GameHistorySessionMeta>;
}
