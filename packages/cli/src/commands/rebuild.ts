import { rm, stat } from "node:fs/promises";
import {
  MATCH_RESULT,
  SESSION_GAP_SECONDS,
  SET_MAX_GAP_SECONDS,
  type ArchiveMatch,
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

/** Options controlling `sf6 rebuild` paths. */
export interface RebuildOptions {
  dbPath?: string;
  archiveDir?: string;
  notesPath?: string;
  phasesConfigPath?: string;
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

function reconstructArchiveState(matches: readonly ArchiveMatch[]): {
  players: PlayerAggregate[];
  sessions: SessionAggregate[];
  sets: SetAggregate[];
  enrichedMatches: EnrichedMatchRow[];
  phaseWatermarks: PhaseWatermark[];
} {
  const sorted = [...matches].sort(
    (a, b) => a.played_at - b.played_at || a.replay_id.localeCompare(b.replay_id),
  );

  const playersMap = new Map<number, PlayerAggregate>();
  const sessions: SessionAggregate[] = [];
  const sets: SetAggregate[] = [];
  const enrichedMatches: EnrichedMatchRow[] = [];

  const sessionStateByChar = new Map<string, CharacterSessionState>();
  const lastPhaseMr = new Map<string, number>();
  const lastCharLp = new Map<string, number>();
  const phaseWatermarks = new Map<number, PhaseWatermark>();

  let sessionSeq = 0;
  let setSeq = 0;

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
      sessionSeq += 1;
      const newSession: SessionAggregate = {
        sessionId: `s_p${match.phase_id}_${sessionSeq}`,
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
      match.played_at - prevSet.lastPlayedAt <= SET_MAX_GAP_SECONDS &&
      prevSet.gamesWon < 2 &&
      prevSet.gamesLost < 2 &&
      prevSet.gamesCount < 3;

    let activeSet: SetAggregate;
    if (canContinueSet && prevSet !== null) {
      activeSet = prevSet;
    } else {
      setSeq += 1;
      activeSet = {
        setId: `t_${sessionSeq}_${setSeq}`,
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

async function measureSqliteFilesBytes(dbPath: string): Promise<number> {
  if (dbPath === ":memory:" || dbPath.startsWith("file:")) {
    return 0;
  }

  let total = 0;
  for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      const info = await stat(candidate);
      total += info.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
  return total;
}

/**
 * Deterministically drops and rebuilds `sf6_stats.db` inside a single `db.transaction()`
 * from phase-partitioned `data/archive/*.jsonl` and optional `data/private/notes.json`.
 */
export async function rebuildDatabase(options: RebuildOptions = {}): Promise<RebuildResult> {
  const startedAtMs = performance.now();
  const dbPath = options.dbPath ?? DEFAULT_DB_PATH;
  const archiveDir = options.archiveDir ?? DEFAULT_ARCHIVE_DIR;
  const notesPath = options.notesPath ?? DEFAULT_PRIVATE_NOTES_PATH;
  const phasesConfigPath = options.phasesConfigPath ?? DEFAULT_PHASES_CONFIG_PATH;

  const [phases, privateNotes, archiveMatches] = await Promise.all([
    loadPhaseDefinitions(phasesConfigPath),
    loadPrivateNotes(notesPath),
    readArchiveMatches(archiveDir),
  ]);

  if (dbPath !== ":memory:" && !dbPath.startsWith("file:")) {
    await Promise.all([
      rm(dbPath, { force: true }),
      rm(`${dbPath}-wal`, { force: true }),
      rm(`${dbPath}-shm`, { force: true }),
    ]);
  }

  const reconstructed = reconstructArchiveState(archiveMatches);
  let phasesSeeded = 0;
  let notesApplied: ApplyPrivateNotesResult = {
    playersUpdated: 0,
    sessionsUpdated: 0,
    matchesUpdated: 0,
  };

  const db = openDatabase({ path: dbPath, applySchema: true });
  try {
    phasesSeeded = seedPhases(db, phases);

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

    notesApplied = applyPrivateNotesToDatabase(db, privateNotes);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    db.exec("ANALYZE;");
  } finally {
    db.close();
  }

  const dbBytes = await measureSqliteFilesBytes(dbPath);
  const durationMs = performance.now() - startedAtMs;

  return {
    dbPath,
    phasesSeeded,
    playersInserted: reconstructed.players.length,
    sessionsInserted: reconstructed.sessions.length,
    setsInserted: reconstructed.sets.length,
    matchesInserted: reconstructed.enrichedMatches.length,
    notesApplied,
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
        if (value === undefined || value.startsWith("--")) {
          console.error("Missing value for --db");
          return 1;
        }
        options.dbPath = value;
        i += 1;
        break;
      case "--archive":
        if (value === undefined || value.startsWith("--")) {
          console.error("Missing value for --archive");
          return 1;
        }
        options.archiveDir = value;
        i += 1;
        break;
      case "--notes":
        if (value === undefined || value.startsWith("--")) {
          console.error("Missing value for --notes");
          return 1;
        }
        options.notesPath = value;
        i += 1;
        break;
      case "--phases":
        if (value === undefined || value.startsWith("--")) {
          console.error("Missing value for --phases");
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

  const result = await rebuildDatabase(options);
  const sizeMb = (result.dbBytes / (1024 * 1024)).toFixed(2);
  console.log(
    [
      `Rebuilt ${result.dbPath} in ${result.durationMs.toFixed(1)} ms (${sizeMb} MB)`,
      `Phases: ${result.phasesSeeded} | Players: ${result.playersInserted} | Sessions: ${result.sessionsInserted} | Sets: ${result.setsInserted} | Matches: ${result.matchesInserted}`,
      `Private notes merged -> players: ${result.notesApplied.playersUpdated}, sessions: ${result.notesApplied.sessionsUpdated}, matches: ${result.notesApplied.matchesUpdated}`,
    ].join("\n"),
  );
  return 0;
}
