import type { Database } from "bun:sqlite";
import {
  CHARACTER_DISPLAY_NAMES,
  DEFAULT_MAIN_CHAR,
  MATCH_RESULT,
  eloAdjustedEdge,
  expectedWinRate,
  normalizeCharacterSlug,
  type CharacterSlug,
  type ControlType,
  type MatchResult,
  type SetOutcome,
} from "@sf6-stats/shared";
import { DEFAULT_DB_PATH, openDatabase } from "../db";

/** Per-matchup breakdown within a single play session. */
export interface SessionMatchupStat {
  oppCharId: string;
  oppControlType: ControlType;
  games: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  netMr: number;
  eloEdgePct: number | null;
}

/** Win/loss bucket for an FT2 adaptation stage (G1, G2 after W/L, G3). */
export interface AdaptationBucket {
  games: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
}

/** FT2 Best-of-3 adaptation curve and set outcome summary for a session. */
export interface Ft2AdaptationSplit {
  g1: AdaptationBucket;
  g2AfterWin: AdaptationBucket;
  g2AfterLoss: AdaptationBucket;
  g3Clutch: AdaptationBucket;
  completedWins: number;
  completedLosses: number;
  oneAndDoneWins: number;
  oneAndDoneLosses: number;
  setDraws: number;
}

/** 1P (left) vs 2P (right) execution audit for a session. */
export interface SideExecutionStat {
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

/** Complete post-session analytical recap report returned by `getSessionRecap`. */
export interface SessionRecapReport {
  sessionId: string;
  phaseId: number;
  phaseName: string | null;
  patchVersion: string | null;
  myCharId: string;
  startedAt: number;
  endedAt: number;
  durationMinutes: number;
  focusGoal: string | null;
  notes: string | null;
  matchesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  startMr: number | null;
  endMr: number | null;
  peakMr: number | null;
  lowMr: number | null;
  netMr: number | null;
  unsettledLastMrMatch: boolean;
  startLp: number | null;
  endLp: number | null;
  netLp: number | null;
  matchups: SessionMatchupStat[];
  bestMatchup: SessionMatchupStat | null;
  worstMatchup: SessionMatchupStat | null;
  ft2: Ft2AdaptationSplit;
  side1: SideExecutionStat;
  side2: SideExecutionStat;
  unknownSideGames: number;
}

/** Options filtering which session `getSessionRecap` selects. */
export interface GetSessionRecapOptions {
  sessionId?: string;
  charId?: string;
  phaseId?: number;
}

interface SessionRow {
  session_id: string;
  phase_id: number;
  started_at: number;
  ended_at: number;
  matches_played: number;
  wins: number;
  losses: number;
  start_mr: number | null;
  end_mr: number | null;
  peak_mr: number | null;
  low_mr: number | null;
  mr_delta: number | null;
  focus_goal: string | null;
  notes: string | null;
}

interface PhaseRow {
  phase_id: number;
  season: number;
  name: string;
  patch_version: string;
}

interface SessionMatchRow {
  replay_id: string;
  played_at: number;
  phase_id: number;
  session_id: string;
  set_id: string;
  game_in_set: number;
  my_char_id: string;
  my_control_type: string;
  my_side: number | null;
  result: MatchResult;
  rounds_won: number;
  rounds_lost: number;
  round_finishes: string | null;
  rating_type: "MR" | "LP";
  my_mr_before: number | null;
  my_mr_after: number | null;
  mr_delta: number | null;
  my_lp_before: number | null;
  my_lp_after: number | null;
  lp_delta: number | null;
  opp_cfn_id: number;
  opp_name_snapshot: string;
  opp_char_id: string;
  opp_control_type: ControlType;
  opp_mr: number | null;
  opp_lp: number | null;
}

interface SessionSetRow {
  set_id: string;
  set_outcome: SetOutcome;
  games_won: number;
  games_lost: number;
  net_mr_delta: number;
}

function calcPct(numerator: number, denominator: number): number | null {
  if (denominator <= 0) {
    return null;
  }
  return Math.round((numerator / denominator) * 1000) / 10;
}

function formatCharDisplayName(slug: string): string {
  if (Object.hasOwn(CHARACTER_DISPLAY_NAMES, slug)) {
    return CHARACTER_DISPLAY_NAMES[slug as CharacterSlug];
  }
  return slug;
}

function formatSignedDelta(delta: number | null, unit: string): string {
  if (delta === null) {
    return `N/A ${unit}`;
  }
  const sign = delta > 0 ? "+" : "";
  return `${sign}${delta} ${unit}`;
}

function formatPctLabel(pct: number | null): string {
  return pct === null ? "N/A" : `${pct.toFixed(1)}%`;
}

function formatControlBadge(controlType: ControlType): string {
  if (controlType === "modern") {
    return "M";
  }
  if (controlType === "dynamic") {
    return "D";
  }
  return "C";
}

function formatUtcTimestamp(unixSec: number): string {
  return new Date(unixSec * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

function parseRoundFinishes(raw: string | null): string[] {
  if (raw === null) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function createEmptyAdaptationBucket(): AdaptationBucket {
  return { games: 0, wins: 0, losses: 0, winRatePct: null };
}

function finalizeAdaptationBucket(bucket: AdaptationBucket): AdaptationBucket {
  return {
    ...bucket,
    winRatePct: calcPct(bucket.wins, bucket.games),
  };
}

function createSideAccumulator() {
  return {
    games: 0,
    wins: 0,
    losses: 0,
    draws: 0,
    roundsWon: 0,
    roundsLost: 0,
    sa3CaFinishes: 0,
  };
}

function finalizeSideAccumulator(acc: ReturnType<typeof createSideAccumulator>): SideExecutionStat {
  const totalRounds = acc.roundsWon + acc.roundsLost;
  return {
    games: acc.games,
    wins: acc.wins,
    losses: acc.losses,
    draws: acc.draws,
    winRatePct: calcPct(acc.wins, acc.games),
    roundsWon: acc.roundsWon,
    roundsLost: acc.roundsLost,
    roundWinRatePct: calcPct(acc.roundsWon, totalRounds),
    sa3CaFinishes: acc.sa3CaFinishes,
  };
}

function selectSessionRow(db: Database, options: GetSessionRecapOptions): SessionRow | null {
  if (options.sessionId !== undefined) {
    return db
      .query<SessionRow, [string]>(
        `SELECT session_id, phase_id, started_at, ended_at, matches_played, wins, losses,
                start_mr, end_mr, peak_mr, low_mr, mr_delta, focus_goal, notes
         FROM sessions
         WHERE session_id = ?1
         LIMIT 1`,
      )
      .get(options.sessionId);
  }

  const phaseFilter = options.phaseId ?? null;

  if (options.charId !== undefined) {
    const normalizedChar =
      normalizeCharacterSlug(options.charId) ?? options.charId.trim().toLowerCase();
    return db
      .query<SessionRow, [string, number | null]>(
        `SELECT s.session_id, s.phase_id, s.started_at, s.ended_at, s.matches_played,
                s.wins, s.losses, s.start_mr, s.end_mr, s.peak_mr, s.low_mr, s.mr_delta,
                s.focus_goal, s.notes
         FROM sessions s
         WHERE (?2 IS NULL OR s.phase_id = ?2)
           AND EXISTS (
             SELECT 1
             FROM matches m
             WHERE m.session_id = s.session_id AND m.my_char_id = ?1
           )
         ORDER BY s.ended_at DESC, s.started_at DESC
         LIMIT 1`,
      )
      .get(normalizedChar, phaseFilter);
  }

  return db
    .query<SessionRow, [number | null]>(
      `SELECT session_id, phase_id, started_at, ended_at, matches_played, wins, losses,
              start_mr, end_mr, peak_mr, low_mr, mr_delta, focus_goal, notes
       FROM sessions
       WHERE (?1 IS NULL OR phase_id = ?1)
       ORDER BY ended_at DESC, started_at DESC
       LIMIT 1`,
    )
    .get(phaseFilter);
}

function fetchSetsForSession(db: Database, setIds: readonly string[]): SessionSetRow[] {
  if (setIds.length === 0) {
    return [];
  }
  const results: SessionSetRow[] = [];
  const chunkSize = 500;
  for (let i = 0; i < setIds.length; i += chunkSize) {
    const chunk = setIds.slice(i, i + chunkSize);
    const placeholders = chunk.map((_, idx) => `?${idx + 1}`).join(", ");
    const rows = db
      .query<SessionSetRow, string[]>(
        `SELECT set_id, set_outcome, games_won, games_lost, net_mr_delta
         FROM sets
         WHERE set_id IN (${placeholders})`,
      )
      .all(...chunk);
    results.push(...rows);
  }
  return results;
}

/**
 * Queries SQLite using indexed lookups and builds a complete post-session recap report
 * (MR/LP deltas, matchups with Elo edge, FT2 adaptation curve, and 1P/2P execution audit).
 */
export function getSessionRecap(
  db: Database,
  options: GetSessionRecapOptions = {},
): SessionRecapReport | null {
  const session = selectSessionRow(db, options);
  if (session === null) {
    return null;
  }

  const phase = db
    .query<PhaseRow, [number]>(
      "SELECT phase_id, season, name, patch_version FROM phases WHERE phase_id = ?1 LIMIT 1",
    )
    .get(session.phase_id);

  const matches = db
    .query<SessionMatchRow, [string]>(
      `SELECT replay_id, played_at, phase_id, session_id, set_id, game_in_set,
              my_char_id, my_control_type, my_side, result, rounds_won, rounds_lost,
              round_finishes, rating_type, my_mr_before, my_mr_after, mr_delta,
              my_lp_before, my_lp_after, lp_delta,
              opp_cfn_id, opp_name_snapshot, opp_char_id, opp_control_type, opp_mr, opp_lp
       FROM matches
       WHERE session_id = ?1
       ORDER BY played_at ASC, replay_id ASC`,
    )
    .all(session.session_id);

  const uniqueSetIds = Array.from(new Set(matches.map((m) => m.set_id)));
  const setRows = fetchSetsForSession(db, uniqueSetIds);

  let wins = 0;
  let losses = 0;
  let draws = 0;
  let unknownSideGames = 0;
  const side1Acc = createSideAccumulator();
  const side2Acc = createSideAccumulator();

  interface MatchupAcc {
    oppCharId: string;
    oppControlType: ControlType;
    games: number;
    wins: number;
    losses: number;
    draws: number;
    netMr: number;
    eloScoreSum: number;
    eloExpectedSum: number;
    eloSamples: number;
  }
  const matchupMap = new Map<string, MatchupAcc>();
  const setGamesMap = new Map<string, { g1?: MatchResult; g2?: MatchResult; g3?: MatchResult }>();

  const mrMatches: SessionMatchRow[] = [];
  const lpMatches: SessionMatchRow[] = [];

  for (const m of matches) {
    if (m.result === MATCH_RESULT.WIN) {
      wins += 1;
    } else if (m.result === MATCH_RESULT.LOSS) {
      losses += 1;
    } else {
      draws += 1;
    }

    if (m.rating_type === "MR") {
      mrMatches.push(m);
    } else {
      lpMatches.push(m);
    }

    const matchupKey = `${m.opp_char_id}:${m.opp_control_type}`;
    let matchup = matchupMap.get(matchupKey);
    if (matchup === undefined) {
      matchup = {
        oppCharId: m.opp_char_id,
        oppControlType: m.opp_control_type,
        games: 0,
        wins: 0,
        losses: 0,
        draws: 0,
        netMr: 0,
        eloScoreSum: 0,
        eloExpectedSum: 0,
        eloSamples: 0,
      };
      matchupMap.set(matchupKey, matchup);
    }
    matchup.games += 1;
    if (m.result === MATCH_RESULT.WIN) {
      matchup.wins += 1;
    } else if (m.result === MATCH_RESULT.LOSS) {
      matchup.losses += 1;
    } else {
      matchup.draws += 1;
    }
    matchup.netMr += m.mr_delta ?? 0;

    const myMrForElo = m.my_mr_before ?? m.my_mr_after;
    if (m.rating_type === "MR" && myMrForElo !== null && m.opp_mr !== null && m.opp_mr > 0) {
      const score = m.result === MATCH_RESULT.WIN ? 1 : m.result === MATCH_RESULT.LOSS ? 0 : 0.5;
      matchup.eloScoreSum += score;
      matchup.eloExpectedSum += expectedWinRate(myMrForElo, m.opp_mr);
      matchup.eloSamples += 1;
    }

    let setEntry = setGamesMap.get(m.set_id);
    if (setEntry === undefined) {
      setEntry = {};
      setGamesMap.set(m.set_id, setEntry);
    }
    if (m.game_in_set === 1) {
      setEntry.g1 = m.result;
    } else if (m.game_in_set === 2) {
      setEntry.g2 = m.result;
    } else if (m.game_in_set === 3) {
      setEntry.g3 = m.result;
    }

    if (m.my_side === 1 || m.my_side === 2) {
      const acc = m.my_side === 1 ? side1Acc : side2Acc;
      acc.games += 1;
      if (m.result === MATCH_RESULT.WIN) {
        acc.wins += 1;
      } else if (m.result === MATCH_RESULT.LOSS) {
        acc.losses += 1;
      } else {
        acc.draws += 1;
      }
      acc.roundsWon += m.rounds_won;
      acc.roundsLost += m.rounds_lost;
      const finishes = parseRoundFinishes(m.round_finishes);
      for (const token of finishes) {
        if (token === "W:SA3" || token === "W:CA") {
          acc.sa3CaFinishes += 1;
        }
      }
    } else {
      unknownSideGames += 1;
    }
  }

  const matchups: SessionMatchupStat[] = Array.from(matchupMap.values()).map((acc) => {
    let eloEdgePct: number | null = null;
    if (acc.eloSamples > 0) {
      const actualRate = acc.eloScoreSum / acc.eloSamples;
      const expectedRate = acc.eloExpectedSum / acc.eloSamples;
      eloEdgePct = Math.round(eloAdjustedEdge(actualRate, expectedRate) * 1000) / 10;
    }
    return {
      oppCharId: acc.oppCharId,
      oppControlType: acc.oppControlType,
      games: acc.games,
      wins: acc.wins,
      losses: acc.losses,
      draws: acc.draws,
      winRatePct: calcPct(acc.wins, acc.games),
      netMr: acc.netMr,
      eloEdgePct,
    };
  });

  matchups.sort((a, b) => {
    return (
      (b.winRatePct ?? -1) - (a.winRatePct ?? -1) ||
      b.wins - b.losses - (a.wins - a.losses) ||
      b.netMr - a.netMr ||
      b.games - a.games ||
      a.oppCharId.localeCompare(b.oppCharId) ||
      a.oppControlType.localeCompare(b.oppControlType)
    );
  });

  let bestMatchup: SessionMatchupStat | null = null;
  let worstMatchup: SessionMatchupStat | null = null;
  if (matchups.length === 1) {
    const only = matchups[0]!;
    if (only.losses > only.wins) {
      worstMatchup = only;
    } else {
      bestMatchup = only;
    }
  } else if (matchups.length >= 2) {
    bestMatchup = matchups[0]!;
    const remaining = [...matchups.slice(1)].sort((a, b) => {
      return (
        (a.winRatePct ?? 101) - (b.winRatePct ?? 101) ||
        a.wins - a.losses - (b.wins - b.losses) ||
        a.netMr - b.netMr ||
        b.games - a.games ||
        a.oppCharId.localeCompare(b.oppCharId) ||
        a.oppControlType.localeCompare(b.oppControlType)
      );
    });
    worstMatchup = remaining[0] ?? null;
  }

  const g1 = createEmptyAdaptationBucket();
  const g2AfterWin = createEmptyAdaptationBucket();
  const g2AfterLoss = createEmptyAdaptationBucket();
  const g3Clutch = createEmptyAdaptationBucket();

  for (const s of setGamesMap.values()) {
    if (s.g1 !== undefined) {
      g1.games += 1;
      if (s.g1 === MATCH_RESULT.WIN) {
        g1.wins += 1;
      } else if (s.g1 === MATCH_RESULT.LOSS) {
        g1.losses += 1;
      }
    }
    if (s.g1 === MATCH_RESULT.WIN && s.g2 !== undefined) {
      g2AfterWin.games += 1;
      if (s.g2 === MATCH_RESULT.WIN) {
        g2AfterWin.wins += 1;
      } else if (s.g2 === MATCH_RESULT.LOSS) {
        g2AfterWin.losses += 1;
      }
    }
    if (s.g1 === MATCH_RESULT.LOSS && s.g2 !== undefined) {
      g2AfterLoss.games += 1;
      if (s.g2 === MATCH_RESULT.WIN) {
        g2AfterLoss.wins += 1;
      } else if (s.g2 === MATCH_RESULT.LOSS) {
        g2AfterLoss.losses += 1;
      }
    }
    if (s.g3 !== undefined) {
      g3Clutch.games += 1;
      if (s.g3 === MATCH_RESULT.WIN) {
        g3Clutch.wins += 1;
      } else if (s.g3 === MATCH_RESULT.LOSS) {
        g3Clutch.losses += 1;
      }
    }
  }

  let completedWins = 0;
  let completedLosses = 0;
  let oneAndDoneWins = 0;
  let oneAndDoneLosses = 0;
  let setDraws = 0;
  for (const s of setRows) {
    if (s.set_outcome === "WIN") {
      completedWins += 1;
    } else if (s.set_outcome === "LOSS") {
      completedLosses += 1;
    } else if (s.set_outcome === "ONE_AND_DONE_WIN") {
      oneAndDoneWins += 1;
    } else if (s.set_outcome === "ONE_AND_DONE_LOSS") {
      oneAndDoneLosses += 1;
    } else {
      setDraws += 1;
    }
  }

  const lastMrMatch = mrMatches[mrMatches.length - 1];
  const unsettledLastMrMatch = lastMrMatch !== undefined && lastMrMatch.my_mr_after === null;

  const firstLpMatch = lpMatches[0];
  const lastLpMatch = lpMatches[lpMatches.length - 1];
  const startLp =
    firstLpMatch !== undefined ? (firstLpMatch.my_lp_before ?? firstLpMatch.my_lp_after) : null;
  const endLp =
    lastLpMatch !== undefined ? (lastLpMatch.my_lp_after ?? lastLpMatch.my_lp_before) : null;
  const netLp = startLp !== null && endLp !== null ? endLp - startLp : null;

  const matchesPlayed = matches.length > 0 ? matches.length : session.matches_played;
  const myCharId =
    matches[0]?.my_char_id ??
    (options.charId !== undefined
      ? (normalizeCharacterSlug(options.charId) ?? options.charId.trim().toLowerCase())
      : DEFAULT_MAIN_CHAR);

  return {
    sessionId: session.session_id,
    phaseId: session.phase_id,
    phaseName: phase?.name ?? null,
    patchVersion: phase?.patch_version ?? null,
    myCharId,
    startedAt: session.started_at,
    endedAt: session.ended_at,
    durationMinutes: Math.max(0, Math.round((session.ended_at - session.started_at) / 60)),
    focusGoal: session.focus_goal,
    notes: session.notes,
    matchesPlayed,
    wins,
    losses,
    draws,
    winRatePct: calcPct(wins, matchesPlayed),
    startMr: session.start_mr,
    endMr: session.end_mr,
    peakMr: session.peak_mr,
    lowMr: session.low_mr,
    netMr: session.mr_delta,
    unsettledLastMrMatch,
    startLp,
    endLp,
    netLp,
    matchups,
    bestMatchup,
    worstMatchup,
    ft2: {
      g1: finalizeAdaptationBucket(g1),
      g2AfterWin: finalizeAdaptationBucket(g2AfterWin),
      g2AfterLoss: finalizeAdaptationBucket(g2AfterLoss),
      g3Clutch: finalizeAdaptationBucket(g3Clutch),
      completedWins,
      completedLosses,
      oneAndDoneWins,
      oneAndDoneLosses,
      setDraws,
    },
    side1: finalizeSideAccumulator(side1Acc),
    side2: finalizeSideAccumulator(side2Acc),
    unknownSideGames,
  };
}

function formatMatchupSummaryLine(label: string, m: SessionMatchupStat | null): string {
  if (m === null) {
    return `  ${label.padEnd(6)} -`;
  }
  const charLabel = `${formatCharDisplayName(m.oppCharId)} (${formatControlBadge(m.oppControlType)})`;
  const edgeStr =
    m.eloEdgePct !== null
      ? ` | Elo ${m.eloEdgePct >= 0 ? "+" : ""}${m.eloEdgePct.toFixed(1)}%`
      : "";
  return `  ${label.padEnd(6)} ${charLabel.padEnd(18)} ${m.wins}-${m.losses}${m.draws > 0 ? `-${m.draws}` : ""} (${formatPctLabel(m.winRatePct)}) | ${formatSignedDelta(m.netMr, "MR")}${edgeStr}`;
}

function formatAdaptationLine(label: string, b: AdaptationBucket): string {
  return `  ${label.padEnd(16)} ${String(b.wins).padStart(2)}-${String(b.losses).padEnd(2)} (${formatPctLabel(b.winRatePct).padStart(5)}) [${b.games}g]`;
}

/** Formats a `SessionRecapReport` into a readable terminal summary card. */
export function formatSessionRecapCard(report: SessionRecapReport): string {
  const phaseLabel = report.phaseName ?? `Phase ${report.phaseId}`;
  const patchSuffix = report.patchVersion !== null ? ` (v${report.patchVersion})` : "";
  const charLabel = formatCharDisplayName(report.myCharId);
  const drawSuffix = report.draws > 0 ? `-${report.draws}` : "";

  const lines: string[] = [
    `=== SF6 Session Recap: ${report.sessionId} ===`,
    `Character: ${charLabel} | ${phaseLabel}${patchSuffix} | ${formatUtcTimestamp(report.startedAt)} (${report.durationMinutes} min)`,
    `Record:    ${report.wins}-${report.losses}${drawSuffix} across ${report.matchesPlayed} matches (${formatPctLabel(report.winRatePct)})`,
  ];

  if (report.startMr !== null && report.endMr !== null) {
    const unsettledNote = report.unsettledLastMrMatch
      ? " (final match MR pending next capture)"
      : "";
    lines.push(
      `MR:        ${report.startMr} -> ${report.endMr} (${formatSignedDelta(report.netMr, "MR")}) | Peak ${report.peakMr ?? report.endMr} / Low ${report.lowMr ?? report.endMr}${unsettledNote}`,
    );
  } else if (report.startLp !== null && report.endLp !== null) {
    lines.push(
      `LP:        ${report.startLp} -> ${report.endLp} (${formatSignedDelta(report.netLp, "LP")})`,
    );
  }

  if (report.focusGoal !== null) {
    lines.push(`Goal:      ${report.focusGoal}`);
  }
  if (report.notes !== null) {
    lines.push(`Notes:     ${report.notes}`);
  }

  lines.push("");
  lines.push("Matchups:");
  lines.push(formatMatchupSummaryLine("Best:", report.bestMatchup));
  lines.push(formatMatchupSummaryLine("Worst:", report.worstMatchup));

  lines.push("");
  lines.push(
    `FT2 Sets:  ${report.ft2.completedWins}-${report.ft2.completedLosses} completed | ${report.ft2.oneAndDoneWins}-${report.ft2.oneAndDoneLosses} 1-and-done${report.ft2.setDraws > 0 ? ` | ${report.ft2.setDraws} draw` : ""}`,
  );
  lines.push(formatAdaptationLine("Game 1:", report.ft2.g1));
  lines.push(formatAdaptationLine("Game 2 (after W):", report.ft2.g2AfterWin));
  lines.push(formatAdaptationLine("Game 2 (after L):", report.ft2.g2AfterLoss));
  lines.push(formatAdaptationLine("Game 3 (clutch):", report.ft2.g3Clutch));

  lines.push("");
  lines.push("Side Execution:");
  lines.push(
    `  1P (Left):  ${report.side1.wins}-${report.side1.losses} (${formatPctLabel(report.side1.winRatePct)}) | Rounds ${report.side1.roundsWon}-${report.side1.roundsLost} (${formatPctLabel(report.side1.roundWinRatePct)}) | SA3/CA: ${report.side1.sa3CaFinishes}`,
  );
  lines.push(
    `  2P (Right): ${report.side2.wins}-${report.side2.losses} (${formatPctLabel(report.side2.winRatePct)}) | Rounds ${report.side2.roundsWon}-${report.side2.roundsLost} (${formatPctLabel(report.side2.roundWinRatePct)}) | SA3/CA: ${report.side2.sa3CaFinishes}`,
  );
  if (report.unknownSideGames > 0) {
    lines.push(`  Unassigned side matches: ${report.unknownSideGames}`);
  }

  return lines.join("\n");
}

function parseFlagValue(value: string | undefined, flag: string): string {
  if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
    throw new Error(`Missing or invalid value for ${flag}`);
  }
  return value;
}

function parseIntFlag(value: string | undefined, flag: string): number {
  const raw = parseFlagValue(value, flag);
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) {
    throw new Error(`Invalid integer for ${flag}: ${raw}`);
  }
  return parsed;
}

function formatRecapHelp(): string {
  return [
    "Usage: bun run sf6 recap [options]",
    "",
    "Options:",
    "  --session <id>   Inspect a specific session_id (default: latest session)",
    "  --char <slug>    Filter latest session by your character (e.g. ryu)",
    "  --phase <id>     Filter latest session by SF6 phase_id",
    "  --db <path>      SQLite database path (default: data/sf6_stats.db)",
    "  --json           Output structured JSON instead of formatted card",
    "  --help, -h       Show help for recap",
  ].join("\n");
}

/** CLI handler for `bun run sf6 recap`. */
export async function runRecapCommand(args: readonly string[]): Promise<number> {
  let dbPath = DEFAULT_DB_PATH;
  let jsonOutput = false;
  const options: GetSessionRecapOptions = {};

  try {
    for (let i = 0; i < args.length; i += 1) {
      const flag = args[i];
      const value = args[i + 1];
      switch (flag) {
        case "--help":
        case "-h":
          console.log(formatRecapHelp());
          return 0;
        case "--session":
          options.sessionId = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--char":
          options.charId = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--phase":
          options.phaseId = parseIntFlag(value, flag);
          if (options.phaseId < 0) {
            throw new Error(`--phase must be non-negative, got ${options.phaseId}`);
          }
          i += 1;
          break;
        case "--db":
          dbPath = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--json":
          jsonOutput = true;
          break;
        default:
          throw new Error(`Unknown flag for recap: ${flag}`);
      }
    }

    if (dbPath !== ":memory:" && !(await Bun.file(dbPath).exists())) {
      console.error(
        `Database not found at ${dbPath}. Run 'bun run sf6 ingest' or 'bun run sf6 rebuild' first.`,
      );
      return 1;
    }

    const db = openDatabase({ path: dbPath, applySchema: false });
    try {
      const report = getSessionRecap(db, options);
      if (report === null) {
        if (options.sessionId !== undefined) {
          console.error(`Session not found: ${options.sessionId}`);
          return 1;
        }
        console.log("No ranked sessions found matching the requested filters.");
        return 0;
      }

      if (jsonOutput) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatSessionRecapCard(report));
      }
      return 0;
    } finally {
      db.close();
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
