import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHARACTER_SLUGS,
  MATCH_RESULT,
  RANK_CODE,
  estimatedMrDelta,
  resolveMasterRankCode,
  type ArchiveMatch,
  type ControlType,
  type MatchResult,
  type RankedControlType,
} from "@sf6-stats/shared";
import { rebuildDatabase, type RebuildResult } from "../commands/rebuild";
import { getPhaseArchivePath, openDatabase } from "../db";

/** Default synthetic benchmark scale matching spec Section 9 PR #4. */
export const BENCH_DEFAULT_MATCH_COUNT = 100_000 as const;

/** Maximum allowed SQLite database size at 100k records (< 45 MB). */
export const BENCH_MAX_DB_BYTES = 45 * 1024 * 1024;

/** Maximum allowed full 100k rebuild duration (< 5s). */
export const BENCH_MAX_REBUILD_MS = 5_000 as const;

/** Maximum allowed indexed analytical query latency (< 10 ms). */
export const BENCH_MAX_QUERY_MS = 10 as const;

/** Result of benchmarking a single analytical SQLite query. */
export interface QueryBenchmarkResult {
  name: string;
  durationMs: number;
  rowCount: number;
  queryPlan: string;
  usesIndex: boolean;
  hasFullTableScan: boolean;
}

/** Options configuring `runBenchmark` and `sf6 bench:100k`. */
export interface BenchmarkOptions {
  matchCount?: number;
  seed?: number;
  workDir?: string;
  keepArtifacts?: boolean;
  maxDbBytes?: number;
  maxRebuildMs?: number;
  maxQueryMs?: number;
}

/** Complete report returned by `runBenchmark`. */
export interface BenchmarkReport {
  matchCount: number;
  generateMs: number;
  rebuild: RebuildResult;
  queries: QueryBenchmarkResult[];
  passed: boolean;
  failures: string[];
}

/** Threshold overrides accepted by `evaluateBenchmarkVerdict`. */
export interface BenchmarkThresholds {
  maxDbBytes?: number;
  maxRebuildMs?: number;
  maxQueryMs?: number;
}

const PHASE_START_TIMESTAMPS: Readonly<Record<number, number>> = {
  5: 1722470400,
  6: 1730419200,
  7: 1738713600,
  8: 1746057600,
  9: 1754006400,
  10: 1761955200,
  11: 1769904000,
  12: 1777593600,
  13: 1785542400,
  14: 1793491200,
};

const BENCH_PHASES = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14] as const;
const SECONDARY_CHARS = ["ken", "akuma", "luke"] as const;
const WIN_FINISH_PATTERNS = [
  ["W:KO", "W:KO"],
  ["W:KO", "L:OD", "W:SA3"],
  ["L:KO", "W:KO", "W:CA"],
  ["W:P", "W:OD"],
  ["W:SA1", "L:CHIP", "W:SA3"],
] as const;
const LOSS_FINISH_PATTERNS = [
  ["L:KO", "L:KO"],
  ["W:KO", "L:SA3", "L:KO"],
  ["L:OD", "W:KO", "L:CA"],
] as const;

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministically generates `matchCount` realistic SF6 Ryu Ranked matches across
 * Phases 5..14 with session bursts, FT2 sets, recurring rivals, and phase-isolated MR resets.
 */
export function generateSyntheticMatches(matchCount: number, seed = 20261202): ArchiveMatch[] {
  if (!Number.isInteger(matchCount) || matchCount < 0) {
    throw new RangeError(`matchCount must be a non-negative integer, received ${matchCount}`);
  }
  if (matchCount === 0) {
    return [];
  }

  const rng = createMulberry32(seed);
  const matches: ArchiveMatch[] = [];
  const totalPhases = BENCH_PHASES.length;

  const mrByChar = new Map<string, number>();
  const lpByChar = new Map<string, number>();
  let globalIndex = 0;

  for (let pIdx = 0; pIdx < totalPhases && globalIndex < matchCount; pIdx += 1) {
    const phaseId = BENCH_PHASES[pIdx] ?? 14;
    const baseCount = Math.floor(matchCount / totalPhases);
    const remainder = matchCount % totalPhases;
    const targetForPhase = baseCount + (pIdx < remainder ? 1 : 0);
    if (targetForPhase === 0) {
      continue;
    }

    // Soft MR reset at each Phase boundary applied independently per character stream
    if (pIdx > 0) {
      for (const [charId, mr] of mrByChar.entries()) {
        mrByChar.set(charId, Math.round(1500 + (mr - 1500) * 0.3));
      }
    }

    let cursorTime = (PHASE_START_TIMESTAMPS[phaseId] ?? 1793491200) + 120;
    let phaseProduced = 0;
    let sessionRemaining = 14 + Math.floor(rng() * 20);

    while (phaseProduced < targetForPhase) {
      // Pick opponent: ~12% recurring regional rival (30 rivals), ~88% broad Master pool (~25k opponents)
      const isRival = rng() < 0.12;
      const oppBucket = isRival ? 1 + Math.floor(rng() * 30) : 31 + Math.floor(rng() * 25_000);
      const oppCfnId = 2_000_000_000 + oppBucket;
      const oppName = isRival ? `Rival_${oppBucket}` : `Fighter_${oppBucket}`;
      const oppCharId = CHARACTER_SLUGS[Math.floor(rng() * CHARACTER_SLUGS.length)] ?? "ken";
      const oppControlType: ControlType = rng() < 0.78 ? "classic" : "modern";

      const isMainRyu = rng() < 0.95;
      const myCharId = isMainRyu
        ? "ryu"
        : (SECONDARY_CHARS[Math.floor(rng() * SECONDARY_CHARS.length)] ?? "ken");
      const myControlType: RankedControlType = "classic";

      // FT2 set length: 1..3 games clamped to session/phase bounds
      const maxGamesInSet = Math.min(3, targetForPhase - phaseProduced, sessionRemaining);
      const isOneAndDone = rng() < 0.14;
      const plannedGames = isOneAndDone ? 1 : maxGamesInSet;

      let myGamesWon = 0;
      let oppGamesWon = 0;

      for (let g = 0; g < plannedGames; g += 1) {
        if (myGamesWon === 2 || oppGamesWon === 2) {
          break;
        }

        let charMr = mrByChar.get(myCharId) ?? (myCharId === "ryu" ? 1520 : 1500);
        let charLp = lpByChar.get(myCharId) ?? (myCharId === "ryu" ? 22800 : 22000);

        const isEarlyLp = phaseId === 5 && phaseProduced < Math.floor(targetForPhase * 0.25);
        const oppMr = isEarlyLp
          ? null
          : Math.max(1250, Math.min(2200, charMr + Math.round((rng() - 0.5) * 160)));
        const oppLp = isEarlyLp ? charLp + Math.round((rng() - 0.4) * 1200) : null;

        const winProb = oppMr === null ? 0.54 : 1 / (1 + 10 ** ((oppMr - charMr) / 400));
        const won = rng() < winProb;
        const result: MatchResult = won ? MATCH_RESULT.WIN : MATCH_RESULT.LOSS;

        if (won) {
          myGamesWon += 1;
        } else {
          oppGamesWon += 1;
        }

        if (isEarlyLp) {
          charLp = Math.max(20_000, charLp + (won ? 50 : -40));
          lpByChar.set(myCharId, charLp);
        } else if (oppMr !== null) {
          const delta = estimatedMrDelta(charMr, oppMr, result);
          charMr = Math.max(1200, Math.min(2300, charMr + delta));
          mrByChar.set(myCharId, charMr);
        }

        const finishList = won
          ? (WIN_FINISH_PATTERNS[Math.floor(rng() * WIN_FINISH_PATTERNS.length)] ?? [
              "W:KO",
              "W:KO",
            ])
          : (LOSS_FINISH_PATTERNS[Math.floor(rng() * LOSS_FINISH_PATTERNS.length)] ?? [
              "L:KO",
              "L:KO",
            ]);
        const roundsWon = finishList.filter((tag) => tag.startsWith("W:")).length;
        const roundsLost = finishList.filter((tag) => tag.startsWith("L:")).length;
        const mySide = rng() < 0.5 ? 1 : 2;

        matches.push({
          v: 1,
          replay_id: `R${phaseId.toString(36)}_${globalIndex.toString(36)}`,
          played_at: cursorTime,
          phase_id: phaseId,
          my_cfn_id: 1155748759,
          my_char_id: myCharId,
          my_control_type: myControlType,
          my_side: mySide,
          result,
          rounds_won: roundsWon,
          rounds_lost: roundsLost,
          round_finishes: [...finishList],
          rating_type: isEarlyLp ? "LP" : "MR",
          my_mr_reported: isEarlyLp ? null : charMr,
          my_lp_reported: isEarlyLp ? charLp : null,
          my_rank_code: isEarlyLp ? RANK_CODE.DIAMOND_5 : resolveMasterRankCode(charMr),
          opp_cfn_id: oppCfnId,
          opp_name: oppName,
          opp_char_id: oppCharId,
          opp_control_type: oppControlType,
          opp_mr: oppMr,
          opp_lp: oppLp,
          opp_rank_code: oppMr === null ? RANK_CODE.DIAMOND_5 : resolveMasterRankCode(oppMr),
          raw_source: "buckler-ext",
          ingested_at: cursorTime + 30,
        });

        globalIndex += 1;
        phaseProduced += 1;
        sessionRemaining -= 1;

        if (sessionRemaining <= 0) {
          // Cross 45-minute inactivity threshold to start a new session
          cursorTime += 3600 + Math.floor(rng() * 10_800);
          sessionRemaining = 14 + Math.floor(rng() * 20);
        } else {
          // Stay inside 10-minute FT2 set window between games in the same set
          cursorTime += 140 + Math.floor(rng() * 80);
        }
      }

      // Brief matchmaking queue pause between different opponents inside a session
      if (sessionRemaining > 0) {
        cursorTime += 40 + Math.floor(rng() * 90);
      }
    }
  }

  return matches;
}

/** Writes synthetic matches directly into phase-partitioned `phase_XX.jsonl` files. */
export async function writeSyntheticArchive(
  archiveDir: string,
  matches: readonly ArchiveMatch[],
): Promise<string[]> {
  await mkdir(archiveDir, { recursive: true });
  const byPhase = new Map<number, string[]>();

  for (const match of matches) {
    const line = JSON.stringify(match);
    const bucket = byPhase.get(match.phase_id);
    if (bucket !== undefined) {
      bucket.push(line);
    } else {
      byPhase.set(match.phase_id, [line]);
    }
  }

  const paths: string[] = [];
  const sortedPhases = Array.from(byPhase.keys()).sort((a, b) => a - b);
  for (const phaseId of sortedPhases) {
    const lines = byPhase.get(phaseId);
    if (lines === undefined || lines.length === 0) {
      continue;
    }
    const targetPath = getPhaseArchivePath(phaseId, archiveDir);
    await Bun.write(targetPath, `${lines.join("\n")}\n`);
    paths.push(targetPath);
  }

  return paths;
}

interface AnalyticalQuerySpec {
  name: string;
  targetTables: ReadonlyArray<"matches" | "sets">;
  sql: string;
  params: Array<string | number>;
}

function buildAnalyticalQueries(
  activePhaseId: number,
  topRivalCfnId: number,
): AnalyticalQuerySpec[] {
  return [
    {
      name: "1_phase_mr_trajectory",
      targetTables: ["matches"],
      sql: `
        SELECT played_at, my_mr_after, mr_delta
        FROM matches
        WHERE my_char_id = ?1 AND phase_id = ?2 AND my_mr_after IS NOT NULL
        ORDER BY played_at DESC
      `,
      params: ["ryu", activePhaseId],
    },
    {
      name: "2_matchup_matrix",
      targetTables: ["matches", "sets"],
      sql: `
        WITH match_stats AS (
          SELECT
            opp_char_id,
            opp_control_type,
            COUNT(*) AS games,
            SUM(CASE WHEN result = 1 THEN 1 ELSE 0 END) AS wins
          FROM matches
          WHERE my_char_id = ?1 AND phase_id = ?2
          GROUP BY opp_char_id, opp_control_type
        ),
        set_stats AS (
          SELECT
            opp_char_id,
            opp_control_type,
            COUNT(*) AS sets_played,
            SUM(CASE WHEN set_outcome IN ('WIN', 'LOSS') THEN 1 ELSE 0 END) AS completed_sets,
            SUM(CASE WHEN set_outcome = 'WIN' THEN 1 ELSE 0 END) AS sets_won,
            SUM(net_mr_delta) AS net_mr
          FROM sets
          WHERE my_char_id = ?1 AND phase_id = ?2
          GROUP BY opp_char_id, opp_control_type
        )
        SELECT
          m.opp_char_id,
          m.opp_control_type,
          m.games,
          m.wins,
          COALESCE(s.sets_played, 0) AS sets_played,
          COALESCE(s.completed_sets, 0) AS completed_sets,
          COALESCE(s.sets_won, 0) AS sets_won,
          COALESCE(s.net_mr, 0) AS net_mr
        FROM match_stats m
        LEFT JOIN set_stats s
          ON m.opp_char_id = s.opp_char_id AND m.opp_control_type = s.opp_control_type
      `,
      params: ["ryu", activePhaseId],
    },
    {
      name: "3_ft2_set_adaptation",
      targetTables: ["matches"],
      sql: `
        WITH set_games AS (
          SELECT
            set_id,
            MAX(CASE WHEN game_in_set = 1 THEN result END) AS g1_result,
            MAX(CASE WHEN game_in_set = 2 THEN result END) AS g2_result,
            MAX(CASE WHEN game_in_set = 3 THEN result END) AS g3_result
          FROM matches
          WHERE my_char_id = ?1 AND phase_id = ?2
          GROUP BY set_id
        )
        SELECT
          COUNT(CASE WHEN g1_result IS NOT NULL THEN 1 END) AS g1_games,
          SUM(CASE WHEN g1_result = 1 THEN 1 ELSE 0 END) AS g1_wins,
          ROUND(100.0 * SUM(CASE WHEN g1_result = 1 THEN 1 ELSE 0 END) / NULLIF(COUNT(CASE WHEN g1_result IS NOT NULL THEN 1 END), 0), 2) AS g1_win_pct,
          COUNT(CASE WHEN g1_result = 1 AND g2_result IS NOT NULL THEN 1 END) AS g2_after_win_games,
          SUM(CASE WHEN g1_result = 1 AND g2_result = 1 THEN 1 ELSE 0 END) AS g2_after_win_wins,
          ROUND(100.0 * SUM(CASE WHEN g1_result = 1 AND g2_result = 1 THEN 1 ELSE 0 END) / NULLIF(COUNT(CASE WHEN g1_result = 1 AND g2_result IS NOT NULL THEN 1 END), 0), 2) AS g2_after_win_pct,
          COUNT(CASE WHEN g1_result = 0 AND g2_result IS NOT NULL THEN 1 END) AS g2_after_loss_games,
          SUM(CASE WHEN g1_result = 0 AND g2_result = 1 THEN 1 ELSE 0 END) AS g2_after_loss_wins,
          ROUND(100.0 * SUM(CASE WHEN g1_result = 0 AND g2_result = 1 THEN 1 ELSE 0 END) / NULLIF(COUNT(CASE WHEN g1_result = 0 AND g2_result IS NOT NULL THEN 1 END), 0), 2) AS g2_adaptation_pct,
          COUNT(CASE WHEN g3_result IS NOT NULL THEN 1 END) AS g3_games,
          SUM(CASE WHEN g3_result = 1 THEN 1 ELSE 0 END) AS g3_wins,
          ROUND(100.0 * SUM(CASE WHEN g3_result = 1 THEN 1 ELSE 0 END) / NULLIF(COUNT(CASE WHEN g3_result IS NOT NULL THEN 1 END), 0), 2) AS g3_clutch_win_pct
        FROM set_games
      `,
      params: ["ryu", activePhaseId],
    },
    {
      name: "4_side_execution_audit",
      targetTables: ["matches"],
      sql: `
        SELECT
          my_side,
          COUNT(*) AS games,
          SUM(CASE WHEN result = 1 THEN 1 ELSE 0 END) AS wins
        FROM matches
        WHERE my_char_id = ?1 AND phase_id = ?2 AND my_side IS NOT NULL
        GROUP BY my_side
      `,
      params: ["ryu", activePhaseId],
    },
    {
      name: "5_round_finish_profile",
      targetTables: ["matches"],
      sql: `
        SELECT
          COUNT(*) AS total_matches,
          SUM(CASE WHEN round_finishes LIKE '%W:SA3%' THEN 1 ELSE 0 END) AS sa3_wins,
          SUM(CASE WHEN round_finishes LIKE '%W:CA%' THEN 1 ELSE 0 END) AS ca_wins,
          SUM(CASE WHEN round_finishes LIKE '%W:OD%' THEN 1 ELSE 0 END) AS od_wins
        FROM matches
        WHERE my_char_id = ?1 AND phase_id = ?2
      `,
      params: ["ryu", activePhaseId],
    },
    {
      name: "6_session_stamina",
      targetTables: ["matches"],
      sql: `
        WITH rep_sessions AS (
          SELECT s.session_id
          FROM sessions s
          WHERE s.phase_id = ?2
            AND EXISTS (
              SELECT 1
              FROM matches m
              WHERE m.session_id = s.session_id AND m.my_char_id = ?1
            )
          ORDER BY s.started_at DESC
          LIMIT 50
        ),
        ordered AS (
          SELECT
            session_id,
            result,
            mr_delta,
            ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY played_at ASC, replay_id ASC) AS match_idx,
            LAG(result, 1) OVER (PARTITION BY session_id ORDER BY played_at ASC, replay_id ASC) AS prev1,
            LAG(result, 2) OVER (PARTITION BY session_id ORDER BY played_at ASC, replay_id ASC) AS prev2,
            LAG(result, 3) OVER (PARTITION BY session_id ORDER BY played_at ASC, replay_id ASC) AS prev3
          FROM matches
          WHERE session_id IN (SELECT session_id FROM rep_sessions) AND my_char_id = ?1
        )
        SELECT
          CASE
            WHEN match_idx <= 10 THEN '1-10'
            WHEN match_idx <= 20 THEN '11-20'
            WHEN match_idx <= 30 THEN '21-30'
            ELSE '31+'
          END AS stamina_bucket,
          COUNT(*) AS games,
          SUM(CASE WHEN result = 1 THEN 1 ELSE 0 END) AS wins,
          ROUND(AVG(mr_delta), 2) AS avg_mr_delta,
          SUM(CASE WHEN prev1 = 0 AND prev2 = 0 AND prev3 = 0 THEN 1 ELSE 0 END) AS after_3_losses_games,
          SUM(CASE WHEN prev1 = 0 AND prev2 = 0 AND prev3 = 0 AND result = 1 THEN 1 ELSE 0 END) AS after_3_losses_wins
        FROM ordered
        GROUP BY stamina_bucket
      `,
      params: ["ryu", activePhaseId],
    },
    {
      name: "7_regional_rival_lookup",
      targetTables: ["matches"],
      sql: `
        WITH rival_all AS (
          SELECT played_at, phase_id, opp_name_snapshot, opp_char_id, result, mr_delta
          FROM matches
          WHERE opp_cfn_id = ?1
        ),
        agg AS (
          SELECT
            COUNT(*) AS lifetime_games,
            SUM(CASE WHEN result = 1 THEN 1 ELSE 0 END) AS lifetime_wins,
            SUM(CASE WHEN result = 0 THEN 1 ELSE 0 END) AS lifetime_losses,
            COALESCE(SUM(mr_delta), 0) AS lifetime_net_mr,
            SUM(CASE WHEN phase_id = ?2 THEN 1 ELSE 0 END) AS phase_games,
            SUM(CASE WHEN phase_id = ?2 AND result = 1 THEN 1 ELSE 0 END) AS phase_wins,
            SUM(CASE WHEN phase_id = ?2 AND result = 0 THEN 1 ELSE 0 END) AS phase_losses,
            COALESCE(SUM(CASE WHEN phase_id = ?2 THEN mr_delta ELSE 0 END), 0) AS phase_net_mr
          FROM rival_all
        ),
        recent AS (
          SELECT played_at, phase_id, opp_name_snapshot, opp_char_id, result, mr_delta
          FROM rival_all
          ORDER BY played_at DESC
          LIMIT 50
        )
        SELECT
          r.played_at,
          r.phase_id,
          r.opp_name_snapshot,
          r.opp_char_id,
          r.result,
          r.mr_delta,
          a.lifetime_games,
          a.lifetime_wins,
          a.lifetime_losses,
          a.lifetime_net_mr,
          a.phase_games,
          a.phase_wins,
          a.phase_losses,
          a.phase_net_mr
        FROM recent r
        CROSS JOIN agg a
      `,
      params: [topRivalCfnId, activePhaseId],
    },
  ];
}

/** Evaluates benchmark metrics and query plans against strict DB size, rebuild, and latency budgets. */
export function evaluateBenchmarkVerdict(
  input: {
    matchCount: number;
    matchesInserted: number;
    dbBytes: number;
    durationMs: number;
    queries: readonly QueryBenchmarkResult[];
  },
  thresholds: BenchmarkThresholds = {},
): { passed: boolean; failures: string[] } {
  const maxDbBytes = thresholds.maxDbBytes ?? BENCH_MAX_DB_BYTES;
  const maxRebuildMs = thresholds.maxRebuildMs ?? BENCH_MAX_REBUILD_MS;
  const maxQueryMs = thresholds.maxQueryMs ?? BENCH_MAX_QUERY_MS;

  const failures: string[] = [];
  if (input.matchesInserted !== input.matchCount) {
    failures.push(`Expected ${input.matchCount} rebuilt matches, got ${input.matchesInserted}`);
  }
  if (input.dbBytes >= maxDbBytes) {
    failures.push(
      `DB size ${(input.dbBytes / (1024 * 1024)).toFixed(2)} MB exceeds ${(maxDbBytes / (1024 * 1024)).toFixed(2)} MB limit`,
    );
  }
  if (input.durationMs >= maxRebuildMs) {
    failures.push(
      `Rebuild time ${input.durationMs.toFixed(1)} ms exceeds ${maxRebuildMs} ms limit`,
    );
  }
  for (const q of input.queries) {
    if (q.hasFullTableScan || !q.usesIndex) {
      failures.push(`Query ${q.name} did not use index (${q.queryPlan})`);
    }
    if (q.durationMs >= maxQueryMs) {
      failures.push(`Query ${q.name} took ${q.durationMs.toFixed(2)} ms (>= ${maxQueryMs} ms)`);
    }
  }

  return {
    passed: failures.length === 0,
    failures,
  };
}

/**
 * Executes the full synthetic archive generation, `sf6 rebuild`, `EXPLAIN QUERY PLAN`
 * verification, and 7-query latency benchmark inside a fresh isolated run directory.
 */
export async function runBenchmark(options: BenchmarkOptions = {}): Promise<BenchmarkReport> {
  const matchCount = options.matchCount ?? BENCH_DEFAULT_MATCH_COUNT;
  const seed = options.seed ?? 20261202;

  let runDir: string;
  if (options.workDir !== undefined) {
    await mkdir(options.workDir, { recursive: true });
    runDir = await mkdtemp(join(options.workDir, "bench-run-"));
  } else {
    runDir = await mkdtemp(join(tmpdir(), "sf6-stats-bench-"));
  }
  const archiveDir = join(runDir, "archive");
  const notesPath = join(runDir, "private", "notes.json");
  const dbPath = join(runDir, "sf6_stats.db");

  try {
    const genStartMs = performance.now();
    const matches = generateSyntheticMatches(matchCount, seed);
    await writeSyntheticArchive(archiveDir, matches);

    const lastMatch = matches[matches.length - 1];
    if (lastMatch !== undefined) {
      await mkdir(join(runDir, "private"), { recursive: true });
      await Bun.write(
        notesPath,
        JSON.stringify({
          v: 1,
          players: {
            [String(lastMatch.opp_cfn_id)]: {
              is_rival: true,
              notes: "Benchmark rival note",
            },
          },
          sessions: {},
          matches: {
            [lastMatch.replay_id]: {
              tags: ["bench-tag"],
              notes: "Benchmark match note",
            },
          },
        }),
      );
    }
    const generateMs = performance.now() - genStartMs;

    const rebuild = await rebuildDatabase({
      dbPath,
      archiveDir,
      notesPath,
    });

    const queries: QueryBenchmarkResult[] = [];
    const db = openDatabase({ path: dbPath, applySchema: false });
    try {
      const sample = db
        .query<{ phase_id: number; session_id: string; opp_cfn_id: number }, []>(
          `SELECT phase_id, session_id, opp_cfn_id
           FROM matches
           WHERE my_char_id = 'ryu'
           ORDER BY phase_id DESC, played_at DESC
           LIMIT 1`,
        )
        .get();

      const activePhaseId = sample?.phase_id ?? 14;
      const topRivalRow = db
        .query<{ opp_cfn_id: number }, []>(
          "SELECT opp_cfn_id FROM matches GROUP BY opp_cfn_id ORDER BY COUNT(*) DESC LIMIT 1",
        )
        .get();
      const topRivalCfnId = topRivalRow?.opp_cfn_id ?? sample?.opp_cfn_id ?? 2_000_000_001;

      const specs = buildAnalyticalQueries(activePhaseId, topRivalCfnId);

      for (const spec of specs) {
        const planRows = db
          .query<{ detail: string }, Array<string | number>>(`EXPLAIN QUERY PLAN ${spec.sql}`)
          .all(...spec.params);
        const queryPlan = planRows.map((row) => row.detail).join(" | ");
        const usesIndex = spec.targetTables.every((table) =>
          new RegExp(`\\bSEARCH ${table} USING\\b`).test(queryPlan),
        );
        const hasFullTableScan = spec.targetTables.some((table) =>
          new RegExp(`\\bSCAN ${table}\\b`).test(queryPlan),
        );

        const stmt = db.query<Record<string, unknown>, Array<string | number>>(spec.sql);
        const t0 = performance.now();
        const rows = stmt.all(...spec.params);
        const durationMs = performance.now() - t0;

        queries.push({
          name: spec.name,
          durationMs,
          rowCount: rows.length,
          queryPlan,
          usesIndex,
          hasFullTableScan,
        });
      }
    } finally {
      db.close();
    }

    const verdict = evaluateBenchmarkVerdict(
      {
        matchCount,
        matchesInserted: rebuild.matchesInserted,
        dbBytes: rebuild.dbBytes,
        durationMs: rebuild.durationMs,
        queries,
      },
      {
        maxDbBytes: options.maxDbBytes,
        maxRebuildMs: options.maxRebuildMs,
        maxQueryMs: options.maxQueryMs,
      },
    );

    return {
      matchCount,
      generateMs,
      rebuild,
      queries,
      passed: verdict.passed,
      failures: verdict.failures,
    };
  } finally {
    if (options.keepArtifacts !== true) {
      await rm(runDir, { recursive: true, force: true });
    }
  }
}

/** CLI handler for `bun run sf6 bench:100k [--count <N>] [--seed <N>] [--keep]`. */
export async function runBench100kCommand(args: readonly string[]): Promise<number> {
  const options: BenchmarkOptions = {};

  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const value = args[i + 1];
    switch (flag) {
      case "--count": {
        if (value === undefined || !/^\d+$/.test(value)) {
          console.error(`Invalid --count value: ${String(value)}`);
          return 1;
        }
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          console.error(`Invalid --count value: ${String(value)}`);
          return 1;
        }
        options.matchCount = parsed;
        i += 1;
        break;
      }
      case "--seed": {
        if (value === undefined || !/^-?\d+$/.test(value)) {
          console.error(`Invalid --seed value: ${String(value)}`);
          return 1;
        }
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed)) {
          console.error(`Invalid --seed value: ${String(value)}`);
          return 1;
        }
        options.seed = parsed;
        i += 1;
        break;
      }
      case "--keep":
        options.keepArtifacts = true;
        break;
      default:
        console.error(`Unknown flag for bench:100k: ${flag}`);
        return 1;
    }
  }

  const report = await runBenchmark(options);
  const sizeMb = (report.rebuild.dbBytes / (1024 * 1024)).toFixed(2);
  console.log(`=== SF6-Stats ${report.matchCount.toLocaleString("en-US")}-Match Benchmark ===`);
  console.log(
    `Synthetic archive generated in ${report.generateMs.toFixed(1)} ms | Rebuild: ${report.rebuild.durationMs.toFixed(1)} ms | DB size: ${sizeMb} MB`,
  );
  console.log(
    `Rows -> Phases: ${report.rebuild.phasesSeeded}, Players: ${report.rebuild.playersInserted}, Sessions: ${report.rebuild.sessionsInserted}, Sets: ${report.rebuild.setsInserted}, Matches: ${report.rebuild.matchesInserted}`,
  );
  for (const q of report.queries) {
    const status =
      !q.hasFullTableScan && q.usesIndex && q.durationMs < BENCH_MAX_QUERY_MS ? "PASS" : "FAIL";
    console.log(
      `  [${status}] ${q.name.padEnd(26)} ${q.durationMs.toFixed(2).padStart(6)} ms | rows=${String(q.rowCount).padStart(5)} | ${q.queryPlan}`,
    );
  }

  if (options.keepArtifacts === true) {
    console.log(`Retained artifacts: ${report.rebuild.dbPath}`);
  }

  if (!report.passed) {
    for (const failure of report.failures) {
      console.error(`BENCHMARK FAILURE: ${failure}`);
    }
    return 1;
  }

  console.log("Benchmark verdict: PASS (DB < 45 MB, rebuild < 5s, all 7 queries < 10 ms)");
  return 0;
}
