import { Database } from "bun:sqlite";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, sep } from "node:path";
import {
  DEFAULT_CFN_ID,
  DEFAULT_MAIN_CHAR,
  MATCH_RESULT,
  SESSION_GAP_SECONDS,
  SET_MAX_GAP_SECONDS,
  type ArchiveMatch,
  type PhaseDefinition,
  type PrivateNotes,
  type SetOutcome,
} from "@sf6-stats/shared";
import {
  DEFAULT_ARCHIVE_DIR,
  DEFAULT_DB_PATH,
  DEFAULT_PHASES_CONFIG_PATH,
  DEFAULT_PRIVATE_NOTES_PATH,
  applyPrivateNotesToDatabase,
  loadPhaseDefinitions,
  loadPrivateNotes,
  openDatabase,
  readArchiveMatches,
  seedPhases,
  type ApplyPrivateNotesResult,
} from "../db";

/** Options controlling `sf6 rebuild` paths and tracked profile scope. */
export interface RebuildOptions {
  dbPath?: string;
  archiveDir?: string;
  notesPath?: string;
  phasesConfigPath?: string;
  trackedCfnId?: number;
  primaryCharId?: string;
}

/** Summary metrics returned after rebuilding `sf6_stats.db` from archive `.jsonl`. */
export interface RebuildResult {
  dbPath: string;
  phasesSeeded: number;
  playersInserted: number;
  sessionsInserted: number;
  setsInserted: number;
  matchesInserted: number;
  notesApplied: ApplyPrivateNotesResult;
  reconciledSessionNotes: Record<string, string>;
  unmatchedSessionNotes: string[];
  cleanupWarnings: string[];
  durationMs: number;
  dbBytes: number;
}

interface PlayerAggregate {
  cfnId: number;
  latestName: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

interface SessionAggregate {
  sessionId: string;
  phaseId: number;
  startedAt: number;
  endedAt: number;
  matchesPlayed: number;
  wins: number;
  losses: number;
  startMr: number | null;
  endMr: number | null;
  peakMr: number | null;
  lowMr: number | null;
  mrDelta: number | null;
}

interface SetAggregate {
  setId: string;
  phaseId: number;
  sessionId: string;
  playedAt: number;
  myCharId: string;
  oppCfnId: number;
  oppCharId: string;
  oppControlType: ArchiveMatch["opp_control_type"];
  gamesCount: number;
  gamesWon: number;
  gamesLost: number;
  draws: number;
  lastPlayedAt: number;
  netMrDelta: number;
  netLpDelta: number;
}

interface EnrichedMatchRow {
  match: ArchiveMatch;
  sessionId: string;
  setId: string;
  gameInSet: 1 | 2 | 3;
  roundFinishesJson: string | null;
  myMrBefore: number | null;
  myMrAfter: number | null;
  mrDelta: number | null;
  myLpBefore: number | null;
  myLpAfter: number | null;
  lpDelta: number | null;
}

interface PhaseWatermark {
  phaseId: number;
  startingMr: number;
  peakMr: number;
  endingMr: number;
}

interface CharacterSessionState {
  session: SessionAggregate;
  activeSet: SetAggregate | null;
}

function formatSessionUtcPrefix(playedAtSec: number): string {
  const date = new Date(playedAtSec * 1000);
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hour = String(date.getUTCHours()).padStart(2, "0");
  const minute = String(date.getUTCMinutes()).padStart(2, "0");
  return `sess_${year}${month}${day}_${hour}${minute}`;
}

/**
 * Computes a pure, backfill-stable `session_id` anchored on the session's
 * first match (`sess_YYYYMMDD_HHMM_<hash>` per spec Section 6.2).
 */
export function computeSessionId(firstMatch: ArchiveMatch): string {
  const prefix = formatSessionUtcPrefix(firstMatch.played_at);
  const anchor = [
    firstMatch.my_cfn_id,
    firstMatch.my_char_id,
    firstMatch.phase_id,
    firstMatch.played_at,
    firstMatch.replay_id,
  ].join("|");
  const digest = new Bun.CryptoHasher("sha256").update(anchor).digest("hex");
  return `${prefix}_${digest.slice(0, 12)}`;
}

function classifySetOutcome(set: SetAggregate): SetOutcome {
  if (set.gamesWon === 2) {
    return "WIN";
  }
  if (set.gamesLost === 2) {
    return "LOSS";
  }
  if (set.gamesCount === 1 && set.gamesWon === 1) {
    return "ONE_AND_DONE_WIN";
  }
  if (set.gamesCount === 1 && set.gamesLost === 1) {
    return "ONE_AND_DONE_LOSS";
  }
  return "DRAW";
}

function compareReplayIds(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function reconstructArchiveState(
  matches: readonly ArchiveMatch[],
  options: { trackedCfnId: number; primaryCharId: string },
): {
  players: PlayerAggregate[];
  sessions: SessionAggregate[];
  sets: SetAggregate[];
  enrichedMatches: EnrichedMatchRow[];
  phaseWatermarks: PhaseWatermark[];
} {
  const sorted = [...matches].sort(
    (a, b) => a.played_at - b.played_at || compareReplayIds(a.replay_id, b.replay_id),
  );

  const playersMap = new Map<number, PlayerAggregate>();
  const sessions: SessionAggregate[] = [];
  const sets: SetAggregate[] = [];
  const enrichedMatches: EnrichedMatchRow[] = [];

  const sessionStateByChar = new Map<string, CharacterSessionState>();
  const lastPhaseMr = new Map<string, number>();
  const lastCharLp = new Map<string, number>();
  const phaseWatermarks = new Map<number, PhaseWatermark>();
  const usedSessionIds = new Set<string>();

  for (const match of sorted) {
    // 1. Update opponent identity snapshot
    const existingPlayer = playersMap.get(match.opp_cfn_id);
    if (existingPlayer !== undefined) {
      existingPlayer.latestName = match.opp_name;
      if (match.played_at < existingPlayer.firstSeenAt) {
        existingPlayer.firstSeenAt = match.played_at;
      }
      if (match.played_at > existingPlayer.lastSeenAt) {
        existingPlayer.lastSeenAt = match.played_at;
      }
    } else {
      playersMap.set(match.opp_cfn_id, {
        cfnId: match.opp_cfn_id,
        latestName: match.opp_name,
        firstSeenAt: match.played_at,
        lastSeenAt: match.played_at,
      });
    }

    // 2. Compute intra-phase MR delta (never across Phase resets) and cumulative LP delta
    const charKey = `${match.my_cfn_id}:${match.my_char_id}`;
    const phaseMrKey = `${charKey}:${match.phase_id}`;

    let myMrBefore: number | null = null;
    let myMrAfter: number | null = null;
    let mrDelta: number | null = null;

    let myLpBefore: number | null = null;
    let myLpAfter: number | null = null;
    let lpDelta: number | null = null;

    if (match.rating_type === "MR" && match.my_mr_reported !== null) {
      myMrAfter = match.my_mr_reported;
      const prevMr = lastPhaseMr.get(phaseMrKey);
      if (prevMr !== undefined) {
        myMrBefore = prevMr;
        mrDelta = myMrAfter - prevMr;
      }
      lastPhaseMr.set(phaseMrKey, myMrAfter);

      // Keep phase watermarks scoped strictly to the tracked player's primary character (Ryu)
      if (match.my_cfn_id === options.trackedCfnId && match.my_char_id === options.primaryCharId) {
        const watermark = phaseWatermarks.get(match.phase_id);
        if (watermark !== undefined) {
          if (myMrAfter > watermark.peakMr) {
            watermark.peakMr = myMrAfter;
          }
          watermark.endingMr = myMrAfter;
        } else {
          phaseWatermarks.set(match.phase_id, {
            phaseId: match.phase_id,
            startingMr: myMrAfter,
            peakMr: myMrAfter,
            endingMr: myMrAfter,
          });
        }
      }
    } else if (match.rating_type === "LP" && match.my_lp_reported !== null) {
      myLpAfter = match.my_lp_reported;
      const prevLp = lastCharLp.get(charKey);
      if (prevLp !== undefined) {
        myLpBefore = prevLp;
        lpDelta = myLpAfter - prevLp;
      }
      lastCharLp.set(charKey, myLpAfter);
    }

    // 3. Session clustering (45-minute inactivity gap or Phase boundary)
    let state = sessionStateByChar.get(charKey);
    const needsNewSession =
      state === undefined ||
      match.phase_id !== state.session.phaseId ||
      match.played_at - state.session.endedAt > SESSION_GAP_SECONDS;

    if (needsNewSession || state === undefined) {
      const sessionId = computeSessionId(match);
      if (usedSessionIds.has(sessionId)) {
        throw new Error(`Deterministic session ID collision detected for ${sessionId}`);
      }
      usedSessionIds.add(sessionId);
      const newSession: SessionAggregate = {
        sessionId,
        phaseId: match.phase_id,
        startedAt: match.played_at,
        endedAt: match.played_at,
        matchesPlayed: 0,
        wins: 0,
        losses: 0,
        startMr: null,
        endMr: null,
        peakMr: null,
        lowMr: null,
        mrDelta: null,
      };
      sessions.push(newSession);
      state = { session: newSession, activeSet: null };
      sessionStateByChar.set(charKey, state);
    }

    const session = state.session;
    session.endedAt = match.played_at;
    session.matchesPlayed += 1;
    if (match.result === MATCH_RESULT.WIN) {
      session.wins += 1;
    } else if (match.result === MATCH_RESULT.LOSS) {
      session.losses += 1;
    }

    if (myMrAfter !== null) {
      if (session.startMr === null) {
        session.startMr = myMrBefore ?? myMrAfter;
      }
      session.endMr = myMrAfter;
      session.peakMr =
        session.peakMr === null ? myMrAfter : Math.max(session.peakMr, myMrAfter);
      session.lowMr = session.lowMr === null ? myMrAfter : Math.min(session.lowMr, myMrAfter);
      session.mrDelta = session.endMr - session.startMr;
    }

    // 4. FT2 Set grouping (same opponent & matchup within 10 minutes, max 3 games, first to 2 wins)
    const prevSet = state.activeSet;
    const canContinueSet =
      prevSet !== null &&
      prevSet.oppCfnId === match.opp_cfn_id &&
      prevSet.myCharId === match.my_char_id &&
      prevSet.oppCharId === match.opp_char_id &&
      prevSet.oppControlType === match.opp_control_type &&
      match.played_at - prevSet.lastPlayedAt <= SET_MAX_GAP_SECONDS &&
      prevSet.gamesWon < 2 &&
      prevSet.gamesLost < 2 &&
      prevSet.gamesCount < 3;

    let activeSet: SetAggregate;
    if (canContinueSet && prevSet !== null) {
      activeSet = prevSet;
    } else {
      activeSet = {
        setId: `set_${match.replay_id}`,
        phaseId: match.phase_id,
        sessionId: session.sessionId,
        playedAt: match.played_at,
        myCharId: match.my_char_id,
        oppCfnId: match.opp_cfn_id,
        oppCharId: match.opp_char_id,
        oppControlType: match.opp_control_type,
        gamesCount: 0,
        gamesWon: 0,
        gamesLost: 0,
        draws: 0,
        lastPlayedAt: match.played_at,
        netMrDelta: 0,
        netLpDelta: 0,
      };
      sets.push(activeSet);
      state.activeSet = activeSet;
    }

    activeSet.gamesCount += 1;
    activeSet.lastPlayedAt = match.played_at;
    if (match.result === MATCH_RESULT.WIN) {
      activeSet.gamesWon += 1;
    } else if (match.result === MATCH_RESULT.LOSS) {
      activeSet.gamesLost += 1;
    } else {
      activeSet.draws += 1;
    }
    activeSet.netMrDelta += mrDelta ?? 0;
    activeSet.netLpDelta += lpDelta ?? 0;

    const gameInSet = activeSet.gamesCount as 1 | 2 | 3;

    enrichedMatches.push({
      match,
      sessionId: session.sessionId,
      setId: activeSet.setId,
      gameInSet,
      roundFinishesJson:
        match.round_finishes === null ? null : JSON.stringify(match.round_finishes),
      myMrBefore,
      myMrAfter,
      mrDelta,
      myLpBefore,
      myLpAfter,
      lpDelta,
    });
  }

  return {
    players: Array.from(playersMap.values()),
    sessions,
    sets,
    enrichedMatches,
    phaseWatermarks: Array.from(phaseWatermarks.values()),
  };
}

function reconcileSessionNotes(
  privateNotes: PrivateNotes,
  sessions: readonly SessionAggregate[],
  enrichedMatches: readonly EnrichedMatchRow[],
): {
  resolvedNotes: PrivateNotes;
  reconciledSessionNotes: Record<string, string>;
  unmatchedSessionNotes: string[];
} {
  const reconstructedIds = new Set(sessions.map((s) => s.sessionId));
  const resolvedSessions: PrivateNotes["sessions"] = {};
  const candidateUnmatched: string[] = [];

  for (const [sessionId, entry] of Object.entries(privateNotes.sessions)) {
    if (reconstructedIds.has(sessionId)) {
      resolvedSessions[sessionId] = entry;
    } else {
      candidateUnmatched.push(sessionId);
    }
  }

  if (candidateUnmatched.length === 0) {
    return {
      resolvedNotes: privateNotes,
      reconciledSessionNotes: {},
      unmatchedSessionNotes: [],
    };
  }

  const candidateSet = new Set(candidateUnmatched);
  const unmatchedPrefixes = new Set<string>();
  for (const key of candidateUnmatched) {
    const match = /^(sess_\d{4,}_\d{4})_[0-9a-f]+$/.exec(key);
    if (match?.[1] !== undefined) {
      unmatchedPrefixes.add(match[1]);
    }
  }

  const aliasToTarget = new Map<string, string>();
  const targetToAliases = new Map<string, Set<string>>();
  const ambiguousAliases = new Set<string>();

  if (unmatchedPrefixes.size > 0) {
    for (const row of enrichedMatches) {
      const rowPrefix = formatSessionUtcPrefix(row.match.played_at);
      if (!unmatchedPrefixes.has(rowPrefix)) {
        continue;
      }
      const candidateId = computeSessionId(row.match);
      if (!candidateSet.has(candidateId)) {
        continue;
      }
      const previousTarget = aliasToTarget.get(candidateId);
      if (previousTarget !== undefined && previousTarget !== row.sessionId) {
        ambiguousAliases.add(candidateId);
      }
      aliasToTarget.set(candidateId, row.sessionId);
      const aliases = targetToAliases.get(row.sessionId);
      if (aliases !== undefined) {
        aliases.add(candidateId);
      } else {
        targetToAliases.set(row.sessionId, new Set([candidateId]));
      }
    }
  }

  const reconciledSessionNotes: Record<string, string> = {};
  const unmatchedSessionNotes: string[] = [];

  for (const key of candidateUnmatched) {
    const targetId = ambiguousAliases.has(key) ? undefined : aliasToTarget.get(key);
    const noteEntry = privateNotes.sessions[key];
    const hasDirectTargetNote =
      targetId !== undefined && Object.hasOwn(privateNotes.sessions, targetId);
    const aliasCount = targetId !== undefined ? (targetToAliases.get(targetId)?.size ?? 0) : 0;

    if (targetId !== undefined && noteEntry !== undefined && !hasDirectTargetNote && aliasCount === 1) {
      resolvedSessions[targetId] = noteEntry;
      reconciledSessionNotes[key] = targetId;
    } else {
      unmatchedSessionNotes.push(key);
    }
  }

  unmatchedSessionNotes.sort(compareReplayIds);

  return {
    resolvedNotes: {
      ...privateNotes,
      sessions: resolvedSessions,
    },
    reconciledSessionNotes,
    unmatchedSessionNotes,
  };
}

/**
 * Resolves symlinks component-by-component in filesystem order BEFORE collapsing `..`
 * segments, preserving support for non-existent trailing paths while rejecting dangling
 * symlinks and parent traversal past missing segments.
 */
async function resolveCanonicalPath(targetPath: string): Promise<string> {
  let current: string;
  let remainder: string;
  let lastVerified = false;

  if (isAbsolute(targetPath)) {
    const { root } = parse(targetPath);
    try {
      current = await realpath(root);
      lastVerified = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        current = root;
      } else {
        throw error;
      }
    }
    remainder = targetPath.slice(root.length);
  } else {
    current = await realpath(process.cwd());
    lastVerified = true;
    remainder = targetPath;
  }

  const separators = process.platform === "win32" ? /[\\/]+/ : /\/+/;
  const segments = remainder.split(separators);
  let inMissingTail = false;

  for (const seg of segments) {
    if (seg === "" || seg === ".") {
      continue;
    }

    if (seg === "..") {
      if (inMissingTail || !lastVerified) {
        throw new Error(
          `Cannot safely resolve parent traversal in path: ${targetPath}`,
        );
      }
      current = dirname(current);
      try {
        current = await realpath(current);
        lastVerified = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EPERM" || code === "EACCES") {
          lastVerified = false;
        } else {
          throw error;
        }
      }
      continue;
    }

    if (inMissingTail) {
      current = join(current, seg);
      continue;
    }

    const next = join(current, seg);
    try {
      current = await realpath(next);
      lastVerified = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        // Parent directories above permitted workspace/tmpdir subtrees may deny traversal
        // (e.g. Seatbelt sandboxes or 0111 dirs); track unverified status until entering
        // an accessible component.
        current = next;
        lastVerified = false;
        continue;
      }
      if (code !== "ENOENT") {
        throw error;
      }
      try {
        const info = await lstat(next);
        if (info.isSymbolicLink()) {
          throw new Error(`Cannot resolve dangling symlink: ${next}`);
        }
        inMissingTail = true;
        current = next;
      } catch (lstatError) {
        const lstatCode = (lstatError as NodeJS.ErrnoException).code;
        if (lstatCode === "ENOENT") {
          inMissingTail = true;
          current = next;
        } else if (lstatCode === "EPERM" || lstatCode === "EACCES") {
          current = next;
          lastVerified = false;
        } else {
          throw lstatError;
        }
      }
    }
  }

  return current;
}

function validatePhaseDefinitions(raw: unknown): PhaseDefinition[] {
  if (!Array.isArray(raw)) {
    throw new Error("Phases config must be a JSON array");
  }

  const validated: PhaseDefinition[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== "object" || item === null) {
      throw new Error(`Invalid phase definition at index ${i}: expected object`);
    }
    const obj = item as Record<string, unknown>;
    const phaseId = obj.phaseId;
    const season = obj.season;
    const name = obj.name;
    const patchVersion = obj.patchVersion;
    const startsAt = obj.startsAt;
    const endsAt = obj.endsAt;

    if (typeof phaseId !== "number" || !Number.isInteger(phaseId) || phaseId < 0) {
      throw new Error(`Invalid phaseId at index ${i}`);
    }
    if (typeof season !== "number" || !Number.isInteger(season) || season <= 0) {
      throw new Error(`Invalid season at index ${i}`);
    }
    if (typeof name !== "string" || name.trim().length === 0) {
      throw new Error(`Invalid name at index ${i}`);
    }
    if (typeof patchVersion !== "string" || patchVersion.trim().length === 0) {
      throw new Error(`Invalid patchVersion at index ${i}`);
    }
    if (typeof startsAt !== "number" || !Number.isInteger(startsAt) || startsAt < 0) {
      throw new Error(`Invalid startsAt at index ${i}`);
    }
    if (
      endsAt !== null &&
      (typeof endsAt !== "number" || !Number.isInteger(endsAt) || endsAt < 0)
    ) {
      throw new Error(`Invalid endsAt at index ${i}`);
    }

    validated.push({
      phaseId,
      season,
      name,
      patchVersion,
      startsAt,
      endsAt,
      startsAtIso: typeof obj.startsAtIso === "string" ? obj.startsAtIso : "",
      endsAtIso:
        typeof obj.endsAtIso === "string" || obj.endsAtIso === null ? obj.endsAtIso : null,
    });
  }

  return validated;
}

function populateRebuiltDatabase(
  db: Database,
  phases: readonly PhaseDefinition[],
  reconstructed: ReturnType<typeof reconstructArchiveState>,
  privateNotes: PrivateNotes,
): { phasesSeeded: number; notesApplied: ApplyPrivateNotesResult } {
  const phasesSeeded = seedPhases(db, phases);

  if (reconstructed.enrichedMatches.length > 0) {
    const insertPlayerStmt = db.query<unknown, [number, string, number, number]>(
      "INSERT INTO players (cfn_id, latest_name, first_seen_at, last_seen_at) VALUES (?1, ?2, ?3, ?4)",
    );
    const insertSessionStmt = db.query<
      unknown,
      [
        string,
        number,
        number,
        number,
        number,
        number,
        number,
        number | null,
        number | null,
        number | null,
        number | null,
        number | null,
      ]
    >(
      `INSERT INTO sessions (
        session_id, phase_id, started_at, ended_at,
        matches_played, wins, losses,
        start_mr, end_mr, peak_mr, low_mr, mr_delta
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
    );
    const insertSetStmt = db.query<
      unknown,
      [string, number, string, number, string, number, string, string, string, number, number, number, number]
    >(
      `INSERT INTO sets (
        set_id, phase_id, session_id, played_at,
        my_char_id, opp_cfn_id, opp_char_id, opp_control_type,
        set_outcome, games_won, games_lost, net_mr_delta, net_lp_delta
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`,
    );
    const insertMatchStmt = db.query<
      unknown,
      [
        string,
        number,
        number,
        string,
        string,
        number,
        number,
        string,
        string,
        number | null,
        number,
        number,
        number,
        string | null,
        string,
        number | null,
        number | null,
        number | null,
        number | null,
        number | null,
        number | null,
        number,
        number,
        string,
        string,
        string,
        number | null,
        number | null,
        number | null,
        string,
        number,
      ]
    >(
      `INSERT OR IGNORE INTO matches (
        replay_id, played_at, phase_id, session_id, set_id, game_in_set,
        my_cfn_id, my_char_id, my_control_type, my_side,
        result, rounds_won, rounds_lost, round_finishes,
        rating_type, my_mr_before, my_mr_after, mr_delta,
        my_lp_before, my_lp_after, lp_delta, my_rank_code,
        opp_cfn_id, opp_name_snapshot, opp_char_id, opp_control_type,
        opp_mr, opp_lp, opp_rank_code, raw_source, ingested_at
      ) VALUES (
        ?1, ?2, ?3, ?4, ?5, ?6,
        ?7, ?8, ?9, ?10,
        ?11, ?12, ?13, ?14,
        ?15, ?16, ?17, ?18,
        ?19, ?20, ?21, ?22,
        ?23, ?24, ?25, ?26,
        ?27, ?28, ?29, ?30, ?31
      )`,
    );
    const updatePhaseWatermarkStmt = db.query<unknown, [number, number, number, number]>(
      "UPDATE phases SET starting_mr = ?1, peak_mr = ?2, ending_mr = ?3 WHERE phase_id = ?4",
    );

    const insertAll = db.transaction(() => {
      for (const p of reconstructed.players) {
        insertPlayerStmt.run(p.cfnId, p.latestName, p.firstSeenAt, p.lastSeenAt);
      }
      for (const s of reconstructed.sessions) {
        insertSessionStmt.run(
          s.sessionId,
          s.phaseId,
          s.startedAt,
          s.endedAt,
          s.matchesPlayed,
          s.wins,
          s.losses,
          s.startMr,
          s.endMr,
          s.peakMr,
          s.lowMr,
          s.mrDelta,
        );
      }
      for (const t of reconstructed.sets) {
        insertSetStmt.run(
          t.setId,
          t.phaseId,
          t.sessionId,
          t.playedAt,
          t.myCharId,
          t.oppCfnId,
          t.oppCharId,
          t.oppControlType,
          classifySetOutcome(t),
          t.gamesWon,
          t.gamesLost,
          t.netMrDelta,
          t.netLpDelta,
        );
      }
      for (const row of reconstructed.enrichedMatches) {
        const m = row.match;
        insertMatchStmt.run(
          m.replay_id,
          m.played_at,
          m.phase_id,
          row.sessionId,
          row.setId,
          row.gameInSet,
          m.my_cfn_id,
          m.my_char_id,
          m.my_control_type,
          m.my_side,
          m.result,
          m.rounds_won,
          m.rounds_lost,
          row.roundFinishesJson,
          m.rating_type,
          row.myMrBefore,
          row.myMrAfter,
          row.mrDelta,
          row.myLpBefore,
          row.myLpAfter,
          row.lpDelta,
          m.my_rank_code,
          m.opp_cfn_id,
          m.opp_name,
          m.opp_char_id,
          m.opp_control_type,
          m.opp_mr,
          m.opp_lp,
          m.opp_rank_code,
          m.raw_source,
          m.ingested_at,
        );
      }
      for (const wm of reconstructed.phaseWatermarks) {
        updatePhaseWatermarkStmt.run(wm.startingMr, wm.peakMr, wm.endingMr, wm.phaseId);
      }
    });

    insertAll();
  }

  const notesApplied = applyPrivateNotesToDatabase(db, privateNotes);
  // Gather query-planner statistics before truncating WAL frames into the main DB file.
  db.exec("ANALYZE;");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");

  return { phasesSeeded, notesApplied };
}

async function assertPathNotDirectory(targetPath: string, label: string): Promise<void> {
  try {
    const info = await lstat(targetPath);
    if (info.isDirectory()) {
      throw new Error(`${label} cannot be a directory: ${targetPath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

async function safeRemoveCleanupPath(
  pathToRemove: string,
  swapped: boolean,
  cleanupWarnings: string[],
): Promise<void> {
  try {
    await rm(pathToRemove, { force: true });
  } catch (error) {
    if (swapped) {
      cleanupWarnings.push(
        `Failed to remove ${pathToRemove} after database publication: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

async function acquireRebuildLock(lockPath: string): Promise<Database> {
  // Create the lock file exclusively as owner-only when absent; never open/close an existing
  // lock inode via raw FD since POSIX close() drops fcntl locks held in the same process.
  try {
    const handle = await open(
      lockPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR,
      0o600,
    );
    await handle.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }

  const lockDb = new Database(lockPath, { create: true });
  try {
    lockDb.exec("PRAGMA busy_timeout = 0;");
    lockDb.exec("PRAGMA journal_mode = DELETE;");
    lockDb.exec("PRAGMA locking_mode = EXCLUSIVE;");
    lockDb.exec("BEGIN EXCLUSIVE;");
    return lockDb;
  } catch (error) {
    lockDb.close();
    const message =
      error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    if (message.includes("locked") || message.includes("busy")) {
      throw new Error(`Rebuild already in progress (lock held at ${lockPath})`, {
        cause: error,
      });
    }
    throw error;
  }
}

function releaseRebuildLock(lockDb: Database): void {
  try {
    lockDb.exec("ROLLBACK;");
  } catch {
    // Ignore rollback error if transaction was already closed.
  } finally {
    lockDb.close();
  }
}

async function prepareRebuildData(params: {
  archiveDir: string;
  notesPath: string;
  phasesConfigPath: string;
  trackedCfnId: number;
  primaryCharId: string;
}): Promise<{
  phases: PhaseDefinition[];
  reconstructed: ReturnType<typeof reconstructArchiveState>;
  reconciliation: ReturnType<typeof reconcileSessionNotes>;
}> {
  const [rawPhases, privateNotes, archiveMatches] = await Promise.all([
    loadPhaseDefinitions(params.phasesConfigPath),
    loadPrivateNotes(params.notesPath),
    readArchiveMatches(params.archiveDir),
  ]);
  const phases = validatePhaseDefinitions(rawPhases);
  const reconstructed = reconstructArchiveState(archiveMatches, {
    trackedCfnId: params.trackedCfnId,
    primaryCharId: params.primaryCharId,
  });
  const reconciliation = reconcileSessionNotes(
    privateNotes,
    reconstructed.sessions,
    reconstructed.enrichedMatches,
  );
  return { phases, reconstructed, reconciliation };
}

function restoreWalModeAfterFailure(
  db: Database,
  switchedFromWal: boolean,
  primaryError: unknown,
): Error {
  const baseError = primaryError instanceof Error ? primaryError : new Error(String(primaryError));
  try {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Transaction may already be inactive.
    }
    db.exec("PRAGMA locking_mode = NORMAL;");
    if (switchedFromWal) {
      db.exec("PRAGMA busy_timeout = 250;");
      const restored = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL").get();
      if (restored?.journal_mode.toLowerCase() !== "wal") {
        throw new Error("Failed to restore WAL journal mode after aborted publication");
      }
    }
    return baseError;
  } catch (restoreError) {
    const restMsg = restoreError instanceof Error ? restoreError.message : String(restoreError);
    return new Error(`${baseError.message} (also failed to restore WAL mode: ${restMsg})`, {
      cause: primaryError,
    });
  }
}

/**
 * Quiesces the existing destination database, holds an exclusive SQLite lock through `rename()`,
 * clears stale pre-rename sidecars, and restores WAL mode on the original inode if publication fails.
 */
export async function publishStagedDatabase(params: {
  stagingDbPath: string;
  resolvedDbPath: string;
  dbPath: string;
  existingMode: number | null;
  renameFn?: (from: string, to: string) => Promise<void>;
  afterJournalSwitchFn?: () => void;
}): Promise<void> {
  const {
    stagingDbPath,
    resolvedDbPath,
    dbPath,
    existingMode,
    renameFn = rename,
    afterJournalSwitchFn,
  } = params;
  let existingDb: Database | null = null;
  let switchedFromWal = false;

  if (existingMode === null) {
    try {
      await lstat(resolvedDbPath);
      throw new Error(
        `Cannot rebuild ${dbPath}: destination database was created concurrently during rebuild`,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  } else {
    const candidateDb = new Database(resolvedDbPath);
    try {
      candidateDb.exec("PRAGMA busy_timeout = 0;");
      candidateDb.exec("PRAGMA locking_mode = EXCLUSIVE;");
      const modeRow = candidateDb
        .query<{ journal_mode: string }, []>("PRAGMA journal_mode")
        .get();
      const previousMode = modeRow?.journal_mode.toLowerCase();
      candidateDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      if (previousMode === "wal") {
        const switchedRow = candidateDb
          .query<{ journal_mode: string }, []>("PRAGMA journal_mode = DELETE")
          .get();
        switchedFromWal = switchedRow?.journal_mode.toLowerCase() !== "wal";
      }
      afterJournalSwitchFn?.();
      candidateDb.exec("BEGIN EXCLUSIVE;");
      existingDb = candidateDb;
    } catch (error) {
      const message =
        error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
      if (!switchedFromWal && (message.includes("not a database") || message.includes("malformed"))) {
        candidateDb.close();
      } else {
        const primaryError =
          message.includes("locked") || message.includes("busy")
            ? new Error(`Cannot rebuild ${dbPath}: database is in use by another connection`, {
                cause: error,
              })
            : error;
        try {
          throw restoreWalModeAfterFailure(candidateDb, switchedFromWal, primaryError);
        } finally {
          candidateDb.close();
        }
      }
    }
  }

  try {
    await Promise.all([
      rm(`${resolvedDbPath}-wal`, { force: true }),
      rm(`${resolvedDbPath}-shm`, { force: true }),
    ]);
    await renameFn(stagingDbPath, resolvedDbPath);
  } catch (publishError) {
    if (existingDb !== null) {
      try {
        throw restoreWalModeAfterFailure(existingDb, switchedFromWal, publishError);
      } finally {
        existingDb.close();
        existingDb = null;
      }
    }
    throw publishError;
  } finally {
    if (existingDb !== null) {
      try {
        existingDb.exec("ROLLBACK;");
      } catch {
        // Ignore rollback errors on closed/unlinked inode after successful swap.
      } finally {
        existingDb.close();
        existingDb = null;
      }
    }
  }
}

/**
 * Deterministically rebuilds `sf6_stats.db` into a private sibling staging file (`0o600` or
 * existing DB permissions, restricted to owner-only when private notes apply) and atomically swaps
 * it into place under an OS-scoped exclusive rebuild lock.
 */
export async function rebuildDatabase(options: RebuildOptions = {}): Promise<RebuildResult> {
  const startedAtMs = performance.now();

  for (const [label, optVal] of [
    ["dbPath", options.dbPath],
    ["archiveDir", options.archiveDir],
    ["notesPath", options.notesPath],
    ["phasesConfigPath", options.phasesConfigPath],
  ] as const) {
    if (optVal !== undefined && optVal.trim().length === 0) {
      throw new Error(`${label} cannot be empty`);
    }
  }

  const dbPath = options.dbPath ?? DEFAULT_DB_PATH;
  const archiveDir = options.archiveDir ?? DEFAULT_ARCHIVE_DIR;
  const notesPath = options.notesPath ?? DEFAULT_PRIVATE_NOTES_PATH;
  const phasesConfigPath = options.phasesConfigPath ?? DEFAULT_PHASES_CONFIG_PATH;
  const trackedCfnId = options.trackedCfnId ?? DEFAULT_CFN_ID;
  const primaryCharId = options.primaryCharId ?? DEFAULT_MAIN_CHAR;

  if (dbPath.startsWith("file:")) {
    throw new Error(
      "SQLite file: URI targets are not supported by rebuild; pass a filesystem path or :memory:",
    );
  }

  const trailingSepPattern = process.platform === "win32" ? /[\\/]$/ : /\/$/;
  if (dbPath !== ":memory:" && trailingSepPattern.test(dbPath)) {
    throw new Error(`Database path cannot end with a path separator: ${dbPath}`);
  }

  let archiveInfo;
  try {
    archiveInfo = await stat(archiveDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Archive directory does not exist: ${archiveDir}`, { cause: error });
    }
    throw error;
  }
  if (!archiveInfo.isDirectory()) {
    throw new Error(`Archive path is not a directory: ${archiveDir}`);
  }

  const isFileBackedDb = dbPath !== ":memory:";
  let resolvedDbPath = dbPath;

  if (isFileBackedDb) {
    const [canonDb, canonNotes, canonPhases, canonArchive] = await Promise.all([
      resolveCanonicalPath(dbPath),
      resolveCanonicalPath(notesPath),
      resolveCanonicalPath(phasesConfigPath),
      resolveCanonicalPath(archiveDir),
    ]);
    resolvedDbPath = canonDb;

    const lockPath = `${resolvedDbPath}.rebuild.lock`;
    for (const target of [
      resolvedDbPath,
      `${resolvedDbPath}-wal`,
      `${resolvedDbPath}-shm`,
      lockPath,
      `${lockPath}-journal`,
    ]) {
      if (target === canonNotes) {
        throw new Error(`Database path (${dbPath}) cannot overlap notes path (${notesPath})`);
      }
      if (target === canonPhases) {
        throw new Error(
          `Database path (${dbPath}) cannot overlap phases config (${phasesConfigPath})`,
        );
      }
      const relToArchive = relative(canonArchive, target);
      if (
        relToArchive === "" ||
        (relToArchive !== ".." &&
          !relToArchive.startsWith(`..${sep}`) &&
          !relToArchive.startsWith("../") &&
          !isAbsolute(relToArchive))
      ) {
        throw new Error(`Database path (${dbPath}) cannot overlap archive directory (${archiveDir})`);
      }
    }

    await assertPathNotDirectory(lockPath, "Rebuild lock path");
  }

  let phasesSeeded = 0;
  let notesApplied: ApplyPrivateNotesResult = {
    playersUpdated: 0,
    sessionsUpdated: 0,
    matchesUpdated: 0,
  };
  let dbBytes = 0;
  const cleanupWarnings: string[] = [];
  let playersInserted = 0;
  let sessionsInserted = 0;
  let setsInserted = 0;
  let matchesInserted = 0;
  let reconciledSessionNotes: Record<string, string> = {};
  let unmatchedSessionNotes: string[] = [];

  if (!isFileBackedDb) {
    const prepared = await prepareRebuildData({
      archiveDir,
      notesPath,
      phasesConfigPath,
      trackedCfnId,
      primaryCharId,
    });
    playersInserted = prepared.reconstructed.players.length;
    sessionsInserted = prepared.reconstructed.sessions.length;
    setsInserted = prepared.reconstructed.sets.length;
    matchesInserted = prepared.reconstructed.enrichedMatches.length;
    reconciledSessionNotes = prepared.reconciliation.reconciledSessionNotes;
    unmatchedSessionNotes = prepared.reconciliation.unmatchedSessionNotes;

    const db = openDatabase({ path: dbPath, applySchema: true });
    try {
      const populated = populateRebuiltDatabase(
        db,
        prepared.phases,
        prepared.reconstructed,
        prepared.reconciliation.resolvedNotes,
      );
      phasesSeeded = populated.phasesSeeded;
      notesApplied = populated.notesApplied;
    } finally {
      db.close();
    }
  } else {
    await mkdir(dirname(resolvedDbPath), { recursive: true });
    const lockPath = `${resolvedDbPath}.rebuild.lock`;
    const lockDb = await acquireRebuildLock(lockPath);

    const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const stagingDbPath = join(
      dirname(resolvedDbPath),
      `.${basename(resolvedDbPath)}.rebuild-${suffix}.tmp`,
    );
    let swapped = false;

    try {
      // Read destination existence, permissions, and sidecar status strictly under the rebuild lock.
      let existingMode: number | null = null;
      try {
        const dbInfo = await lstat(resolvedDbPath);
        if (dbInfo.isDirectory()) {
          throw new Error(`Database path is a directory: ${dbPath}`);
        }
        existingMode = dbInfo.mode & 0o777;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }

      await assertPathNotDirectory(`${resolvedDbPath}-wal`, "SQLite WAL sidecar path");
      await assertPathNotDirectory(`${resolvedDbPath}-shm`, "SQLite SHM sidecar path");

      const prepared = await prepareRebuildData({
        archiveDir,
        notesPath,
        phasesConfigPath,
        trackedCfnId,
        primaryCharId,
      });
      playersInserted = prepared.reconstructed.players.length;
      sessionsInserted = prepared.reconstructed.sessions.length;
      setsInserted = prepared.reconstructed.sets.length;
      matchesInserted = prepared.reconstructed.enrichedMatches.length;
      reconciledSessionNotes = prepared.reconciliation.reconciledSessionNotes;
      unmatchedSessionNotes = prepared.reconciliation.unmatchedSessionNotes;

      // Create staging DB strictly with 0600 before writing private notes (CWE-732).
      const stagingHandle = await open(
        stagingDbPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR,
        0o600,
      );
      await stagingHandle.close();

      const db = openDatabase({ path: stagingDbPath, applySchema: true });
      try {
        const populated = populateRebuiltDatabase(
          db,
          prepared.phases,
          prepared.reconstructed,
          prepared.reconciliation.resolvedNotes,
        );
        phasesSeeded = populated.phasesSeeded;
        notesApplied = populated.notesApplied;
      } finally {
        db.close();
      }

      dbBytes = (await stat(stagingDbPath)).size;

      // Keep DBs containing private notes owner-only even if prior destination was broader (CWE-732).
      const hasAppliedPrivateNotes =
        notesApplied.playersUpdated + notesApplied.sessionsUpdated + notesApplied.matchesUpdated > 0;
      const publishedMode = hasAppliedPrivateNotes
        ? existingMode !== null
          ? existingMode & 0o600
          : 0o600
        : (existingMode ?? 0o600);
      await chmod(stagingDbPath, publishedMode);

      await publishStagedDatabase({
        stagingDbPath,
        resolvedDbPath,
        dbPath,
        existingMode,
      });
      swapped = true;
    } finally {
      if (!swapped) {
        await safeRemoveCleanupPath(stagingDbPath, false, cleanupWarnings);
      }
      await safeRemoveCleanupPath(`${stagingDbPath}-wal`, swapped, cleanupWarnings);
      await safeRemoveCleanupPath(`${stagingDbPath}-shm`, swapped, cleanupWarnings);
      releaseRebuildLock(lockDb);
    }
  }

  const durationMs = performance.now() - startedAtMs;

  return {
    dbPath,
    phasesSeeded,
    playersInserted,
    sessionsInserted,
    setsInserted,
    matchesInserted,
    notesApplied,
    reconciledSessionNotes,
    unmatchedSessionNotes,
    cleanupWarnings,
    durationMs,
    dbBytes,
  };
}

/** CLI handler for `bun run sf6 rebuild [--db <path>] [--archive <dir>] [--notes <path>] [--phases <path>]`. */
export async function runRebuildCommand(args: readonly string[]): Promise<number> {
  const options: RebuildOptions = {};

  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const value = args[i + 1];
    switch (flag) {
      case "--db":
        if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
          console.error("Missing or invalid value for --db");
          return 1;
        }
        options.dbPath = value;
        i += 1;
        break;
      case "--archive":
        if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
          console.error("Missing or invalid value for --archive");
          return 1;
        }
        options.archiveDir = value;
        i += 1;
        break;
      case "--notes":
        if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
          console.error("Missing or invalid value for --notes");
          return 1;
        }
        options.notesPath = value;
        i += 1;
        break;
      case "--phases":
        if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
          console.error("Missing or invalid value for --phases");
          return 1;
        }
        options.phasesConfigPath = value;
        i += 1;
        break;
      default:
        console.error(`Unknown flag for rebuild: ${flag}`);
        return 1;
    }
  }

  try {
    const result = await rebuildDatabase(options);
    const sizeMb = (result.dbBytes / (1024 * 1024)).toFixed(2);
    console.log(
      [
        `Rebuilt ${result.dbPath} in ${result.durationMs.toFixed(1)} ms (${sizeMb} MB)`,
        `Phases: ${result.phasesSeeded} | Players: ${result.playersInserted} | Sessions: ${result.sessionsInserted} | Sets: ${result.setsInserted} | Matches: ${result.matchesInserted}`,
        `Private notes merged -> players: ${result.notesApplied.playersUpdated}, sessions: ${result.notesApplied.sessionsUpdated}, matches: ${result.notesApplied.matchesUpdated}`,
      ].join("\n"),
    );
    const reconciledEntries = Object.entries(result.reconciledSessionNotes);
    if (reconciledEntries.length > 0) {
      console.log(`Reconciled ${reconciledEntries.length} session note key(s) across backfill.`);
    }
    if (result.unmatchedSessionNotes.length > 0) {
      console.warn(
        `Warning: ${result.unmatchedSessionNotes.length} unmatched session note key(s): ${result.unmatchedSessionNotes.join(", ")}`,
      );
    }
    for (const warning of result.cleanupWarnings) {
      console.warn(`Cleanup warning: ${warning}`);
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
