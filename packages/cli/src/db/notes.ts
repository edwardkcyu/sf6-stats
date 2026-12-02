import type { Database } from "bun:sqlite";
import { PrivateNotesSchema, type PrivateNotes } from "@sf6-stats/shared";

/** Default local-only private rival/session/match notes overlay path (git-ignored). */
export const DEFAULT_PRIVATE_NOTES_PATH = Bun.fileURLToPath(
  new URL("../../../../data/private/notes.json", import.meta.url),
);

/** Creates an empty validated `PrivateNotes` overlay structure. */
export function createEmptyPrivateNotes(): PrivateNotes {
  return {
    v: 1,
    players: {},
    sessions: {},
    matches: {},
  };
}

/**
 * Loads and validates `data/private/notes.json`. Returns an empty overlay if the
 * file does not exist so rebuilds work seamlessly without private notes on disk.
 */
export async function loadPrivateNotes(
  notesPath: string = DEFAULT_PRIVATE_NOTES_PATH,
): Promise<PrivateNotes> {
  const file = Bun.file(notesPath);
  if (!(await file.exists())) {
    return createEmptyPrivateNotes();
  }

  const rawText = await file.text();
  const parsed: unknown = JSON.parse(rawText);
  return PrivateNotesSchema.parse(parsed);
}

/** Row counts updated in SQLite when applying a private notes overlay. */
export interface ApplyPrivateNotesResult {
  playersUpdated: number;
  sessionsUpdated: number;
  matchesUpdated: number;
}

/**
 * Merges git-ignored private notes, rival flags, focus goals, and tags strictly into
 * local SQLite tables inside a single transaction without ever touching `data/archive/`.
 */
export function applyPrivateNotesToDatabase(
  db: Database,
  notes: PrivateNotes,
): ApplyPrivateNotesResult {
  const validated = PrivateNotesSchema.parse(notes);

  const updatePlayerStmt = db.query<
    unknown,
    { $cfnId: number; $isRival: number | null; $notes: string | null }
  >(`
    UPDATE players
    SET
      is_rival = COALESCE($isRival, is_rival),
      notes = COALESCE($notes, notes)
    WHERE cfn_id = $cfnId
  `);

  const updateSessionStmt = db.query<
    unknown,
    { $sessionId: string; $focusGoal: string | null; $notes: string | null }
  >(`
    UPDATE sessions
    SET
      focus_goal = COALESCE($focusGoal, focus_goal),
      notes = COALESCE($notes, notes)
    WHERE session_id = $sessionId
  `);

  const updateMatchStmt = db.query<
    unknown,
    { $replayId: string; $tags: string | null; $notes: string | null }
  >(`
    UPDATE matches
    SET
      tags = COALESCE($tags, tags),
      notes = COALESCE($notes, notes)
    WHERE replay_id = $replayId
  `);

  const applyAll = db.transaction((): ApplyPrivateNotesResult => {
    let playersUpdated = 0;
    let sessionsUpdated = 0;
    let matchesUpdated = 0;

    for (const [rawCfnId, entry] of Object.entries(validated.players)) {
      if (entry.is_rival === undefined && entry.notes === undefined) {
        continue;
      }
      const res = updatePlayerStmt.run({
        $cfnId: Number(rawCfnId),
        $isRival: entry.is_rival === undefined ? null : entry.is_rival ? 1 : 0,
        $notes: entry.notes ?? null,
      });
      playersUpdated += res.changes;
    }

    for (const [sessionId, entry] of Object.entries(validated.sessions)) {
      if (entry.focus_goal === undefined && entry.notes === undefined) {
        continue;
      }
      const res = updateSessionStmt.run({
        $sessionId: sessionId,
        $focusGoal: entry.focus_goal ?? null,
        $notes: entry.notes ?? null,
      });
      sessionsUpdated += res.changes;
    }

    for (const [replayId, entry] of Object.entries(validated.matches)) {
      if (entry.tags === undefined && entry.notes === undefined) {
        continue;
      }
      const res = updateMatchStmt.run({
        $replayId: replayId,
        $tags: entry.tags === undefined ? null : JSON.stringify(entry.tags),
        $notes: entry.notes ?? null,
      });
      matchesUpdated += res.changes;
    }

    return {
      playersUpdated,
      sessionsUpdated,
      matchesUpdated,
    };
  });

  return applyAll();
}
