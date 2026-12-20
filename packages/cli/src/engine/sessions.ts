import {
  MATCH_RESULT,
  SESSION_GAP_SECONDS,
  type ArchiveMatch,
  type PrivateNotes,
} from "@sf6-stats/shared";
import type { MatchRatingDelta } from "./ratings";

/** Reconstructed play session summary matching the `sessions` SQLite table. */
export interface SessionAggregate {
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

/** Options configuring 45-minute inactivity session clustering. */
export interface ClusterSessionsOptions {
  sessionGapSeconds?: number;
}

/** Output of `clusterSessions` with `matchSessionIds` index-aligned to `sortedMatches`. */
export interface ClusterSessionsResult {
  sessions: SessionAggregate[];
  matchSessionIds: string[];
}

/** Result of reconciling private session notes when earlier backfills shift session openers. */
export interface ReconcileSessionNotesResult {
  resolvedNotes: PrivateNotes;
  reconciledSessionNotes: Record<string, string>;
  unmatchedSessionNotes: string[];
}

/** Formats the UTC timestamp prefix (`sess_YYYYMMDD_HHMM`) used for session IDs. */
export function formatSessionUtcPrefix(playedAtSec: number): string {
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

/**
 * Groups chronologically sorted matches into play sessions per `(my_cfn_id, my_char_id)`.
 * Starts a new session whenever `phase_id` changes or `played_at - prev.endedAt > sessionGapSeconds`
 * (default 2700s / 45 minutes).
 */
export function clusterSessions(
  sortedMatches: readonly ArchiveMatch[],
  ratings: readonly MatchRatingDelta[],
  options: ClusterSessionsOptions = {},
): ClusterSessionsResult {
  const sessionGapSeconds = options.sessionGapSeconds ?? SESSION_GAP_SECONDS;
  if (!Number.isInteger(sessionGapSeconds) || sessionGapSeconds < 0) {
    throw new RangeError(
      `sessionGapSeconds must be a non-negative integer, received ${sessionGapSeconds}`,
    );
  }
  if (ratings.length !== sortedMatches.length) {
    throw new RangeError(
      `ratings length (${ratings.length}) must match sortedMatches length (${sortedMatches.length})`,
    );
  }

  const sessions: SessionAggregate[] = [];
  const matchSessionIds: string[] = new Array<string>(sortedMatches.length);
  const activeSessionByChar = new Map<string, SessionAggregate>();
  const usedSessionIds = new Set<string>();

  for (let i = 0; i < sortedMatches.length; i += 1) {
    const match = sortedMatches[i]!;
    const rating = ratings[i]!;
    const charKey = `${match.my_cfn_id}:${match.my_char_id}`;

    let session = activeSessionByChar.get(charKey);
    const needsNewSession =
      session === undefined ||
      match.phase_id !== session.phaseId ||
      match.played_at - session.endedAt > sessionGapSeconds;

    if (needsNewSession || session === undefined) {
      const sessionId = computeSessionId(match);
      if (usedSessionIds.has(sessionId)) {
        throw new Error(`Deterministic session ID collision detected for ${sessionId}`);
      }
      usedSessionIds.add(sessionId);

      session = {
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
      sessions.push(session);
      activeSessionByChar.set(charKey, session);
    }

    session.endedAt = match.played_at;
    session.matchesPlayed += 1;
    if (match.result === MATCH_RESULT.WIN) {
      session.wins += 1;
    } else if (match.result === MATCH_RESULT.LOSS) {
      session.losses += 1;
    }

    const effectiveMr = rating.myMrAfter ?? rating.myMrBefore;
    if (effectiveMr !== null) {
      if (session.startMr === null) {
        session.startMr = rating.myMrBefore ?? effectiveMr;
      }
      session.endMr = effectiveMr;
      session.peakMr =
        session.peakMr === null
          ? Math.max(session.startMr, effectiveMr)
          : Math.max(session.peakMr, effectiveMr);
      session.lowMr =
        session.lowMr === null
          ? Math.min(session.startMr, effectiveMr)
          : Math.min(session.lowMr, effectiveMr);
      session.mrDelta = session.endMr - session.startMr;
    }

    matchSessionIds[i] = session.sessionId;
  }

  return { sessions, matchSessionIds };
}

function compareStringsCodeUnit(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/**
 * Preserves private `data/private/notes.json` session notes when an earlier same-phase
 * backfill shifts the session's opener match and changes its deterministic `session_id`.
 */
export function reconcileSessionNotes(
  privateNotes: PrivateNotes,
  sessions: readonly SessionAggregate[],
  matches: ReadonlyArray<{ match: ArchiveMatch; sessionId: string }>,
): ReconcileSessionNotesResult {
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
    for (const row of matches) {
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

    if (
      targetId !== undefined &&
      noteEntry !== undefined &&
      !hasDirectTargetNote &&
      aliasCount === 1
    ) {
      resolvedSessions[targetId] = noteEntry;
      reconciledSessionNotes[key] = targetId;
    } else {
      unmatchedSessionNotes.push(key);
    }
  }

  unmatchedSessionNotes.sort(compareStringsCodeUnit);

  return {
    resolvedNotes: {
      ...privateNotes,
      sessions: resolvedSessions,
    },
    reconciledSessionNotes,
    unmatchedSessionNotes,
  };
}
