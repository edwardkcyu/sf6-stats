import type { Database } from "bun:sqlite";
import {
  buildBucklerProfileUrl,
  CHARACTER_DISPLAY_NAMES,
  MATCH_RESULT,
  normalizeCharacterSlug,
  type CharacterSlug,
  type ControlType,
  type MatchResult,
  type SetOutcome,
} from "@sf6-stats/shared";
import { DEFAULT_DB_PATH, openDatabase } from "../db";

/** Head-to-head record summary against a single opponent (`opp_cfn_id`). */
export interface H2hStats {
  games: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  netMr: number;
}

/** Opponent character + control breakdown in H2H history. */
export interface RivalCharStat {
  charId: string;
  controlType: string;
  games: number;
  wins: number;
  losses: number;
}

/** Summary row for `sf6 rivals` list and detail views. */
export interface RivalSummary {
  cfnId: number;
  latestName: string;
  isRival: boolean;
  notes: string | null;
  firstSeenAt: number;
  lastSeenAt: number;
  lifetime: H2hStats;
  currentPhase: H2hStats;
  topChars: RivalCharStat[];
}

/** Recent match entry displayed in `sf6 rivals <cfn_id>`. */
export interface RivalRecentMatch {
  replayId: string;
  playedAt: number;
  phaseId: number;
  myCharId: string;
  oppNameSnapshot: string;
  oppCharId: string;
  oppControlType: ControlType;
  result: MatchResult;
  roundsWon: number;
  roundsLost: number;
  mrDelta: number | null;
  oppMr: number | null;
}

/** Detailed H2H report for a specific `opp_cfn_id` returned by `getRivalDetail`. */
export interface RivalDetail extends RivalSummary {
  currentPhaseId: number | null;
  knownNames: string[];
  setRecord: {
    completedWins: number;
    completedLosses: number;
    oneAndDoneWins: number;
    oneAndDoneLosses: number;
    draws: number;
  };
  recentMatches: RivalRecentMatch[];
}

/** Filtering and pagination options for `listRivals`. */
export interface ListRivalsOptions {
  phaseId?: number;
  charId?: string;
  onlyRivals?: boolean;
  minGames?: number;
  limit?: number;
  nameQuery?: string;
}

/** Result returned by `listRivals`. */
export interface ListRivalsResult {
  currentPhaseId: number | null;
  currentPhaseName: string | null;
  totalMatched: number;
  rivals: RivalSummary[];
}

/** Options controlling `getRivalDetail`. */
export interface GetRivalDetailOptions {
  phaseId?: number;
  charId?: string;
  recentLimit?: number;
}

interface PlayerRow {
  cfn_id: number;
  latest_name: string;
  first_seen_at: number;
  last_seen_at: number;
  is_rival: number;
  notes: string | null;
}

interface RivalMatchRow {
  replay_id: string;
  played_at: number;
  phase_id: number;
  set_id: string;
  my_char_id: string;
  opp_name_snapshot: string;
  opp_char_id: string;
  opp_control_type: ControlType;
  result: MatchResult;
  rounds_won: number;
  rounds_lost: number;
  mr_delta: number | null;
  opp_mr: number | null;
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

function formatControlBadge(controlType: string): string {
  if (controlType === "modern") {
    return "M";
  }
  if (controlType === "dynamic") {
    return "D";
  }
  return "C";
}

function formatSignedMr(netMr: number): string {
  const sign = netMr > 0 ? "+" : "";
  return `${sign}${netMr} MR`;
}

function formatUtcDate(unixSec: number): string {
  return new Date(unixSec * 1000).toISOString().slice(0, 10);
}

function formatUtcTimestamp(unixSec: number): string {
  return new Date(unixSec * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

function normalizeCharFilter(charId: string | undefined): string | undefined {
  if (charId === undefined) {
    return undefined;
  }
  return normalizeCharacterSlug(charId) ?? charId.trim().toLowerCase();
}

function createH2hAcc() {
  return { games: 0, wins: 0, losses: 0, draws: 0, netMr: 0 };
}

function finalizeH2h(acc: ReturnType<typeof createH2hAcc>): H2hStats {
  return {
    games: acc.games,
    wins: acc.wins,
    losses: acc.losses,
    draws: acc.draws,
    winRatePct: calcPct(acc.wins, acc.games),
    netMr: acc.netMr,
  };
}

function addMatchToH2h(acc: ReturnType<typeof createH2hAcc>, m: RivalMatchRow): void {
  acc.games += 1;
  if (m.result === MATCH_RESULT.WIN) {
    acc.wins += 1;
  } else if (m.result === MATCH_RESULT.LOSS) {
    acc.losses += 1;
  } else {
    acc.draws += 1;
  }
  acc.netMr += m.mr_delta ?? 0;
}

/**
 * Resolves the active SF6 phase ID from `overridePhaseId`, the latest recorded session,
 * or the highest configured phase in `phases`.
 */
export function resolveActivePhaseId(db: Database, overridePhaseId?: number): number | null {
  if (overridePhaseId !== undefined) {
    return overridePhaseId;
  }
  const fromSession = db
    .query<{ phase_id: number }, []>(
      "SELECT phase_id FROM sessions ORDER BY ended_at DESC, phase_id DESC LIMIT 1",
    )
    .get();
  if (fromSession !== null) {
    return fromSession.phase_id;
  }
  const fromPhases = db
    .query<{ phase_id: number }, []>("SELECT phase_id FROM phases ORDER BY phase_id DESC LIMIT 1")
    .get();
  return fromPhases?.phase_id ?? null;
}

function fetchMatchesForOpponent(
  db: Database,
  cfnId: number,
  normalizedCharId?: string,
): RivalMatchRow[] {
  const rows = db
    .query<RivalMatchRow, [number]>(
      `SELECT replay_id, played_at, phase_id, set_id, my_char_id,
              opp_name_snapshot, opp_char_id, opp_control_type,
              result, rounds_won, rounds_lost, mr_delta, opp_mr
       FROM matches
       WHERE opp_cfn_id = ?1
       ORDER BY played_at DESC, replay_id DESC`,
    )
    .all(cfnId);

  if (normalizedCharId === undefined) {
    return rows;
  }
  return rows.filter((row) => row.my_char_id === normalizedCharId);
}

function summarizeOpponentMatches(
  player: PlayerRow,
  matches: readonly RivalMatchRow[],
  currentPhaseId: number | null,
): RivalSummary {
  const lifetimeAcc = createH2hAcc();
  const phaseAcc = createH2hAcc();
  const charMap = new Map<string, RivalCharStat>();

  for (const m of matches) {
    addMatchToH2h(lifetimeAcc, m);
    if (currentPhaseId !== null && m.phase_id === currentPhaseId) {
      addMatchToH2h(phaseAcc, m);
    }

    const charKey = `${m.opp_char_id}:${m.opp_control_type}`;
    let entry = charMap.get(charKey);
    if (entry === undefined) {
      entry = {
        charId: m.opp_char_id,
        controlType: m.opp_control_type,
        games: 0,
        wins: 0,
        losses: 0,
      };
      charMap.set(charKey, entry);
    }
    entry.games += 1;
    if (m.result === MATCH_RESULT.WIN) {
      entry.wins += 1;
    } else if (m.result === MATCH_RESULT.LOSS) {
      entry.losses += 1;
    }
  }

  const topChars = Array.from(charMap.values()).sort(
    (a, b) =>
      b.games - a.games ||
      a.charId.localeCompare(b.charId) ||
      a.controlType.localeCompare(b.controlType),
  );

  return {
    cfnId: player.cfn_id,
    latestName: player.latest_name,
    isRival: player.is_rival === 1,
    notes: player.notes,
    firstSeenAt: player.first_seen_at,
    lastSeenAt: player.last_seen_at,
    lifetime: finalizeH2h(lifetimeAcc),
    currentPhase: finalizeH2h(phaseAcc),
    topChars,
  };
}

function fetchSetOutcomesById(db: Database, setIds: readonly string[]): SetOutcome[] {
  if (setIds.length === 0) {
    return [];
  }
  const outcomes: SetOutcome[] = [];
  const chunkSize = 500;
  for (let i = 0; i < setIds.length; i += chunkSize) {
    const chunk = setIds.slice(i, i + chunkSize);
    const placeholders = chunk.map((_, idx) => `?${idx + 1}`).join(", ");
    const rows = db
      .query<{ set_outcome: SetOutcome }, string[]>(
        `SELECT set_outcome FROM sets WHERE set_id IN (${placeholders})`,
      )
      .all(...chunk);
    for (const row of rows) {
      outcomes.push(row.set_outcome);
    }
  }
  return outcomes;
}

/**
 * Queries lifetime and current-phase H2H stats, name history, FT2 set record,
 * private notes, and recent matches for an immutable `opp_cfn_id`.
 */
export function getRivalDetail(
  db: Database,
  cfnId: number,
  options: GetRivalDetailOptions = {},
): RivalDetail | null {
  const player = db
    .query<PlayerRow, [number]>(
      `SELECT cfn_id, latest_name, first_seen_at, last_seen_at, is_rival, notes
       FROM players
       WHERE cfn_id = ?1
       LIMIT 1`,
    )
    .get(cfnId);

  if (player === null) {
    return null;
  }

  const currentPhaseId = resolveActivePhaseId(db, options.phaseId);
  const normalizedCharId = normalizeCharFilter(options.charId);
  const matches = fetchMatchesForOpponent(db, cfnId, normalizedCharId);
  const summary = summarizeOpponentMatches(player, matches, currentPhaseId);

  const knownNames: string[] = [player.latest_name];
  const seenNames = new Set<string>([player.latest_name]);
  for (const m of matches) {
    if (!seenNames.has(m.opp_name_snapshot)) {
      seenNames.add(m.opp_name_snapshot);
      knownNames.push(m.opp_name_snapshot);
    }
  }

  const uniqueSetIds = Array.from(new Set(matches.map((m) => m.set_id)));
  const setOutcomes = fetchSetOutcomesById(db, uniqueSetIds);
  const setRecord = {
    completedWins: 0,
    completedLosses: 0,
    oneAndDoneWins: 0,
    oneAndDoneLosses: 0,
    draws: 0,
  };
  for (const outcome of setOutcomes) {
    if (outcome === "WIN") {
      setRecord.completedWins += 1;
    } else if (outcome === "LOSS") {
      setRecord.completedLosses += 1;
    } else if (outcome === "ONE_AND_DONE_WIN") {
      setRecord.oneAndDoneWins += 1;
    } else if (outcome === "ONE_AND_DONE_LOSS") {
      setRecord.oneAndDoneLosses += 1;
    } else {
      setRecord.draws += 1;
    }
  }

  const recentLimit = options.recentLimit ?? 5;
  const recentMatches: RivalRecentMatch[] = matches.slice(0, recentLimit).map((m) => ({
    replayId: m.replay_id,
    playedAt: m.played_at,
    phaseId: m.phase_id,
    myCharId: m.my_char_id,
    oppNameSnapshot: m.opp_name_snapshot,
    oppCharId: m.opp_char_id,
    oppControlType: m.opp_control_type,
    result: m.result,
    roundsWon: m.rounds_won,
    roundsLost: m.rounds_lost,
    mrDelta: m.mr_delta,
    oppMr: m.opp_mr,
  }));

  return {
    ...summary,
    currentPhaseId,
    knownNames,
    setRecord,
    recentMatches,
  };
}

function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function fetchPlayersByIds(db: Database, cfnIds: readonly number[]): Map<number, PlayerRow> {
  const result = new Map<number, PlayerRow>();
  if (cfnIds.length === 0) {
    return result;
  }
  const chunkSize = 500;
  for (let i = 0; i < cfnIds.length; i += chunkSize) {
    const chunk = cfnIds.slice(i, i + chunkSize);
    const placeholders = chunk.map((_, idx) => `?${idx + 1}`).join(", ");
    const rows = db
      .query<PlayerRow, number[]>(
        `SELECT cfn_id, latest_name, first_seen_at, last_seen_at, is_rival, notes
         FROM players
         WHERE cfn_id IN (${placeholders})`,
      )
      .all(...chunk);
    for (const row of rows) {
      result.set(row.cfn_id, row);
    }
  }
  return result;
}

/**
 * Lists opponents and starred rivals using indexed lookups (`idx_matches_opp_cfn` /
 * `idx_matches_char_phase_time`), prioritizing starred rivals and most-played opponents.
 */
export function listRivals(db: Database, options: ListRivalsOptions = {}): ListRivalsResult {
  const limit = options.limit ?? 15;
  const minGames = options.minGames ?? 1;
  const onlyRivals = options.onlyRivals ?? false;
  const normalizedCharId = normalizeCharFilter(options.charId);
  const currentPhaseId = resolveActivePhaseId(db, options.phaseId);

  let currentPhaseName: string | null = null;
  if (currentPhaseId !== null) {
    const phaseRow = db
      .query<{ name: string }, [number]>("SELECT name FROM phases WHERE phase_id = ?1 LIMIT 1")
      .get(currentPhaseId);
    currentPhaseName = phaseRow?.name ?? null;
  }

  if (options.nameQuery !== undefined && options.nameQuery.trim().length > 0) {
    const escaped = escapeSqlLikePattern(options.nameQuery.trim());
    const matchedPlayers = db
      .query<PlayerRow, [string, number, string | null, number]>(
        `SELECT p.cfn_id, p.latest_name, p.first_seen_at, p.last_seen_at, p.is_rival, p.notes
         FROM players p
         JOIN matches m ON m.opp_cfn_id = p.cfn_id
         WHERE LOWER(p.latest_name) LIKE LOWER(?1) ESCAPE '\\'
           AND (?2 = 0 OR p.is_rival = 1)
           AND (?3 IS NULL OR m.my_char_id = ?3)
         GROUP BY p.cfn_id
         HAVING COUNT(*) >= ?4
         ORDER BY p.is_rival DESC, COUNT(*) DESC, p.last_seen_at DESC, p.cfn_id ASC`,
      )
      .all(`%${escaped}%`, onlyRivals ? 1 : 0, normalizedCharId ?? null, minGames);

    const pagedPlayers = matchedPlayers.slice(0, limit);
    const rivals: RivalSummary[] = pagedPlayers.map((player) => {
      const matches = fetchMatchesForOpponent(db, player.cfn_id, normalizedCharId);
      return summarizeOpponentMatches(player, matches, currentPhaseId);
    });

    return {
      currentPhaseId,
      currentPhaseName,
      totalMatched: matchedPlayers.length,
      rivals,
    };
  }

  let candidatePlayers: PlayerRow[] = [];

  if (onlyRivals) {
    candidatePlayers = db
      .query<PlayerRow, []>(
        `SELECT cfn_id, latest_name, first_seen_at, last_seen_at, is_rival, notes
         FROM players
         WHERE is_rival = 1
         ORDER BY last_seen_at DESC`,
      )
      .all();
  } else {
    const starredRivals = db
      .query<PlayerRow, []>(
        `SELECT cfn_id, latest_name, first_seen_at, last_seen_at, is_rival, notes
         FROM players
         WHERE is_rival = 1
         ORDER BY last_seen_at DESC`,
      )
      .all();

    const candidateCap = Math.max(limit * 4, 100);
    const frequentRows =
      normalizedCharId !== undefined
        ? db
            .query<
              { opp_cfn_id: number; games: number; last_played_at: number },
              [string, number, number]
            >(
              `SELECT opp_cfn_id, COUNT(*) AS games, MAX(played_at) AS last_played_at
               FROM matches
               WHERE my_char_id = ?1
               GROUP BY opp_cfn_id
               HAVING COUNT(*) >= ?2
               ORDER BY games DESC, last_played_at DESC
               LIMIT ?3`,
            )
            .all(normalizedCharId, minGames, candidateCap)
        : db
            .query<{ opp_cfn_id: number; games: number; last_played_at: number }, [number, number]>(
              `SELECT opp_cfn_id, COUNT(*) AS games, MAX(played_at) AS last_played_at
               FROM matches
               GROUP BY opp_cfn_id
               HAVING COUNT(*) >= ?1
               ORDER BY games DESC, last_played_at DESC
               LIMIT ?2`,
            )
            .all(minGames, candidateCap);

    const playerMap = new Map<number, PlayerRow>();
    for (const p of starredRivals) {
      playerMap.set(p.cfn_id, p);
    }

    const missingIds: number[] = [];
    for (const row of frequentRows) {
      if (!playerMap.has(row.opp_cfn_id)) {
        missingIds.push(row.opp_cfn_id);
      }
    }

    if (missingIds.length > 0) {
      const fetched = fetchPlayersByIds(db, missingIds);
      for (const [id, row] of fetched) {
        playerMap.set(id, row);
      }
    }

    candidatePlayers = Array.from(playerMap.values());
  }

  const summaries: RivalSummary[] = [];
  for (const player of candidatePlayers) {
    const matches = fetchMatchesForOpponent(db, player.cfn_id, normalizedCharId);
    if (matches.length < minGames) {
      continue;
    }
    summaries.push(summarizeOpponentMatches(player, matches, currentPhaseId));
  }

  summaries.sort((a, b) => {
    const rivalDiff = Number(b.isRival) - Number(a.isRival);
    if (rivalDiff !== 0) {
      return rivalDiff;
    }
    return b.lifetime.games - a.lifetime.games || b.lastSeenAt - a.lastSeenAt || a.cfnId - b.cfnId;
  });

  return {
    currentPhaseId,
    currentPhaseName,
    totalMatched: summaries.length,
    rivals: summaries.slice(0, limit),
  };
}

/** Formats a `RivalDetail` report into a terminal H2H card. */
export function formatRivalDetailCard(detail: RivalDetail): string {
  const rivalBadge = detail.isRival ? " [RIVAL]" : "";
  const phaseLabel =
    detail.currentPhaseId !== null ? `Phase ${detail.currentPhaseId}` : "Current Phase";
  const lifeDraw = detail.lifetime.draws > 0 ? `-${detail.lifetime.draws}` : "";
  const phaseDraw = detail.currentPhase.draws > 0 ? `-${detail.currentPhase.draws}` : "";
  const lifePct =
    detail.lifetime.winRatePct !== null ? `${detail.lifetime.winRatePct.toFixed(1)}%` : "N/A";
  const phasePct =
    detail.currentPhase.winRatePct !== null
      ? `${detail.currentPhase.winRatePct.toFixed(1)}%`
      : "N/A";

  const profileUrl = buildBucklerProfileUrl(detail.cfnId);
  const lines: string[] = [
    `=== Rival H2H: ${detail.latestName} (CFN ${detail.cfnId})${rivalBadge} ===`,
    ...(profileUrl !== null ? [`Profile:   ${profileUrl}`] : []),
    `Seen:      ${formatUtcDate(detail.firstSeenAt)} -> ${formatUtcDate(detail.lastSeenAt)}`,
  ];

  if (detail.knownNames.length > 1) {
    lines.push(`Aliases:   ${detail.knownNames.slice(1).join(", ")}`);
  }

  lines.push(
    `Lifetime:  ${detail.lifetime.wins}-${detail.lifetime.losses}${lifeDraw} (${lifePct}) | ${formatSignedMr(detail.lifetime.netMr)} [${detail.lifetime.games}g]`,
  );
  lines.push(
    `${(phaseLabel + ":").padEnd(10)} ${detail.currentPhase.wins}-${detail.currentPhase.losses}${phaseDraw} (${phasePct}) | ${formatSignedMr(detail.currentPhase.netMr)} [${detail.currentPhase.games}g]`,
  );
  lines.push(
    `FT2 Sets:  ${detail.setRecord.completedWins}-${detail.setRecord.completedLosses} completed | ${detail.setRecord.oneAndDoneWins}-${detail.setRecord.oneAndDoneLosses} 1-and-done`,
  );

  if (detail.topChars.length > 0) {
    const charsStr = detail.topChars
      .map(
        (c) =>
          `${formatCharDisplayName(c.charId)} (${formatControlBadge(c.controlType)}) ${c.wins}-${c.losses}`,
      )
      .join(", ");
    lines.push(`Chars:     ${charsStr}`);
  }

  if (detail.notes !== null) {
    lines.push(`Notes:     ${detail.notes}`);
  }

  if (detail.recentMatches.length > 0) {
    lines.push("");
    lines.push("Recent Matches:");
    for (const m of detail.recentMatches) {
      const outcome =
        m.result === MATCH_RESULT.WIN ? "WIN " : m.result === MATCH_RESULT.LOSS ? "LOSS" : "DRAW";
      const mrPart = m.mrDelta !== null ? ` (${m.mrDelta > 0 ? "+" : ""}${m.mrDelta} MR)` : "";
      lines.push(
        `  ${formatUtcTimestamp(m.playedAt)} | ${outcome} ${m.roundsWon}-${m.roundsLost} vs ${formatCharDisplayName(m.oppCharId)} (${formatControlBadge(m.oppControlType)})${mrPart} [${m.replayId}]`,
      );
    }
  }

  return lines.join("\n");
}

/** Formats a `ListRivalsResult` into a readable terminal table. */
export function formatRivalsTable(result: ListRivalsResult): string {
  if (result.rivals.length === 0) {
    return "No opponents matched the requested filters.";
  }

  const phaseTitle =
    result.currentPhaseName ??
    (result.currentPhaseId !== null ? `Phase ${result.currentPhaseId}` : "Current Phase");
  const lines: string[] = [
    `=== SF6 Rivals & Frequent Opponents (${result.rivals.length}/${result.totalMatched} shown | ${phaseTitle}) ===`,
  ];

  for (const r of result.rivals) {
    const star = r.isRival ? "*" : " ";
    const mainChar = r.topChars[0];
    const charTag = mainChar
      ? `${formatCharDisplayName(mainChar.charId)}(${formatControlBadge(mainChar.controlType)})`
      : "-";
    const lifeStr = `${r.lifetime.wins}-${r.lifetime.losses} (${formatSignedMr(r.lifetime.netMr)})`;
    const phaseStr = `${r.currentPhase.wins}-${r.currentPhase.losses} (${formatSignedMr(r.currentPhase.netMr)})`;
    const notePart = r.notes !== null ? ` | Note: ${r.notes}` : "";
    lines.push(
      `${star} ${String(r.cfnId).padEnd(10)} | ${r.latestName.padEnd(16)} | ${charTag.padEnd(14)} | Life: ${lifeStr.padEnd(16)} | Phase: ${phaseStr}${notePart}`,
    );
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

function formatRivalsHelp(): string {
  return [
    "Usage: bun run sf6 rivals [<cfn_id>] [options]",
    "",
    "Options:",
    "  --cfn <id>         Look up H2H history by immutable opp_cfn_id",
    "  --name <query>     Filter opponents by latest fighter name (case-insensitive)",
    "  --only-rivals      Show only starred rivals (is_rival = 1)",
    "  --min-games <N>    Minimum lifetime games played (default: 1)",
    "  --limit <N>        Maximum rows in list mode (default: 15)",
    "  --recent <N>       Recent matches shown in detail card (default: 5)",
    "  --phase <id>       Phase ID for current-phase H2H breakdown",
    "  --char <slug>      Filter H2H records by your character (e.g. ryu)",
    "  --db <path>        SQLite database path (default: data/sf6_stats.db)",
    "  --json             Output structured JSON",
    "  --help, -h         Show help for rivals",
  ].join("\n");
}

/** CLI handler for `bun run sf6 rivals`. */
export async function runRivalsCommand(args: readonly string[]): Promise<number> {
  let dbPath = DEFAULT_DB_PATH;
  let jsonOutput = false;
  let targetCfnId: number | undefined;
  let recentLimit: number | undefined;
  const listOptions: ListRivalsOptions = {};

  try {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      const value = args[i + 1];

      if (!arg.startsWith("-")) {
        const parsed = Number(arg);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          throw new Error(`Invalid CFN ID: ${arg}`);
        }
        if (targetCfnId !== undefined) {
          throw new Error(`Unexpected positional argument: ${arg}`);
        }
        targetCfnId = parsed;
        continue;
      }

      switch (arg) {
        case "--help":
        case "-h":
          console.log(formatRivalsHelp());
          return 0;
        case "--cfn": {
          const parsed = parseIntFlag(value, arg);
          if (parsed <= 0) {
            throw new Error(`--cfn must be a positive integer, got ${parsed}`);
          }
          targetCfnId = parsed;
          i += 1;
          break;
        }
        case "--name":
          listOptions.nameQuery = parseFlagValue(value, arg);
          i += 1;
          break;
        case "--only-rivals":
          listOptions.onlyRivals = true;
          break;
        case "--min-games": {
          const parsed = parseIntFlag(value, arg);
          if (parsed < 1) {
            throw new Error(`--min-games must be >= 1, got ${parsed}`);
          }
          listOptions.minGames = parsed;
          i += 1;
          break;
        }
        case "--limit": {
          const parsed = parseIntFlag(value, arg);
          if (parsed < 1) {
            throw new Error(`--limit must be >= 1, got ${parsed}`);
          }
          listOptions.limit = parsed;
          i += 1;
          break;
        }
        case "--recent": {
          const parsed = parseIntFlag(value, arg);
          if (parsed < 1) {
            throw new Error(`--recent must be >= 1, got ${parsed}`);
          }
          recentLimit = parsed;
          i += 1;
          break;
        }
        case "--phase": {
          const parsed = parseIntFlag(value, arg);
          if (parsed < 0) {
            throw new Error(`--phase must be non-negative, got ${parsed}`);
          }
          listOptions.phaseId = parsed;
          i += 1;
          break;
        }
        case "--char":
          listOptions.charId = parseFlagValue(value, arg);
          i += 1;
          break;
        case "--db":
          dbPath = parseFlagValue(value, arg);
          i += 1;
          break;
        case "--json":
          jsonOutput = true;
          break;
        default:
          throw new Error(`Unknown flag for rivals: ${arg}`);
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
      if (targetCfnId !== undefined) {
        const detail = getRivalDetail(db, targetCfnId, {
          phaseId: listOptions.phaseId,
          charId: listOptions.charId,
          recentLimit,
        });
        if (detail === null) {
          console.error(`Opponent not found for CFN ID: ${targetCfnId}`);
          return 1;
        }
        console.log(jsonOutput ? JSON.stringify(detail, null, 2) : formatRivalDetailCard(detail));
        return 0;
      }

      const result = listRivals(db, listOptions);
      console.log(jsonOutput ? JSON.stringify(result, null, 2) : formatRivalsTable(result));
      return 0;
    } finally {
      db.close();
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
