import type { Database } from "bun:sqlite";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_MAIN_CHAR,
  MATCH_RESULT,
  eloAdjustedEdge,
  expectedWinRate,
  normalizeCharacterSlug,
  type ControlType,
  type MatchResult,
  type SetOutcome,
} from "@sf6-stats/shared";
import { DEFAULT_DB_PATH, openDatabase } from "../db";
import { loadPlayerConfig } from "../index";

/** Default output directory for `< 1,000`-row Google Sheets summary CSV exports. */
export const DEFAULT_SHEETS_EXPORT_DIR = Bun.fileURLToPath(
  new URL("../../../../data/export/sheets", import.meta.url),
);

/** Hard cap enforcing `< 1,000` total summary rows across all Sheets tabs. */
export const MAX_SHEETS_TOTAL_ROWS = 999 as const;

/** Default tab names used when pushing summary tables to Google Sheets API v4. */
export const SHEETS_TAB_NAMES = {
  phaseRollups: "Phase Rollups",
  dailySummary: "Daily Summary",
  matchupMatrix: "Matchup Matrix",
} as const;

/** Default Google Sheets API v4 base URL. */
export const GOOGLE_SHEETS_API_BASE = "https://sheets.googleapis.com" as const;

const SPREADSHEET_ID_PATTERN = /^[A-Za-z0-9_-]{10,128}$/;

/** Per-phase, per-character rollup row for Google Sheets. */
export interface PhaseRollupRow {
  phaseId: number;
  season: number;
  phaseName: string;
  patchVersion: string;
  myCharId: string;
  matches: number;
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

/** Per-UTC-day, per-phase, per-character rollup row for Google Sheets. */
export interface DailySummaryRow {
  dateUtc: string;
  phaseId: number;
  myCharId: string;
  matches: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  startMr: number | null;
  endMr: number | null;
  peakMr: number | null;
  netMr: number | null;
}

/** Per-matchup rollup row for Google Sheets. */
export interface MatchupMatrixRow {
  phaseId: number | null;
  myCharId: string;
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

/** Sanitized `< 1,000`-row summary bundle ready for CSV export or Google Sheets API push. */
export interface SheetsSummaryBundle {
  v: 1;
  generatedAt: string;
  charScope: string;
  matchupPhaseId: number | null;
  maxTotalRows: number;
  totalRows: number;
  truncated: boolean;
  phaseRollups: PhaseRollupRow[];
  dailySummary: DailySummaryRow[];
  matchupMatrix: MatchupMatrixRow[];
}

/** Options configuring `buildSheetsSummary`. */
export interface BuildSheetsSummaryOptions {
  charId?: string;
  phaseId?: number;
  allPhases?: boolean;
  maxTotalRows?: number;
  generatedAt?: string;
}

/** Result returned by `writeSheetsCsvExport`. */
export interface SheetsCsvWriteResult {
  outDir: string;
  filesWritten: string[];
  phaseRollupsPath: string;
  dailySummaryPath: string;
  matchupMatrixPath: string;
}

/** Options configuring `pushSummaryToGoogleSheets`. */
export interface PushGoogleSheetsOptions {
  spreadsheetId: string;
  accessToken?: string;
  apiBaseUrl?: string;
  fetchFn?: typeof fetch;
}

/** Result returned by `pushSummaryToGoogleSheets`. */
export interface PushGoogleSheetsResult {
  spreadsheetId: string;
  updatedTabs: string[];
  totalRowsPushed: number;
  updatedCells: number;
}

interface PublicSheetsMatchRow {
  played_at: number;
  phase_id: number;
  season: number;
  phase_name: string;
  patch_version: string;
  set_id: string;
  set_outcome: SetOutcome;
  my_char_id: string;
  result: MatchResult;
  rating_type: "MR" | "LP";
  my_mr_before: number | null;
  my_mr_after: number | null;
  mr_delta: number | null;
  opp_char_id: string;
  opp_control_type: ControlType;
  opp_mr: number | null;
}

function calcPct(numerator: number, denominator: number): number | null {
  if (denominator <= 0) {
    return null;
  }
  return Math.round((numerator / denominator) * 1000) / 10;
}

function formatUtcDate(unixSec: number): string {
  return new Date(unixSec * 1000).toISOString().slice(0, 10);
}

function normalizeCharFilter(rawChar?: string): string {
  const trimmed = rawChar?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return DEFAULT_MAIN_CHAR;
  }
  if (trimmed.toLowerCase() === "all") {
    return "all";
  }
  return normalizeCharacterSlug(trimmed) ?? trimmed.toLowerCase();
}

function validateMaxTotalRows(maxTotalRows: number | undefined): number {
  const value = maxTotalRows ?? MAX_SHEETS_TOTAL_ROWS;
  if (!Number.isInteger(value) || value < 1 || value > MAX_SHEETS_TOTAL_ROWS) {
    throw new RangeError(
      `maxTotalRows must be an integer between 1 and ${MAX_SHEETS_TOTAL_ROWS} (< 1,000 rows), got ${value}`,
    );
  }
  return value;
}

/**
 * Queries SQLite strictly using public match/phase/set columns and aggregates
 * Phase Rollups, Daily Summary, and Matchup Matrix capped below 1,000 total rows.
 */
export function buildSheetsSummary(
  db: Database,
  options: BuildSheetsSummaryOptions = {},
): SheetsSummaryBundle {
  const maxTotalRows = validateMaxTotalRows(options.maxTotalRows);
  const charScope = normalizeCharFilter(options.charId);
  const generatedAt = options.generatedAt ?? new Date().toISOString();

  const whereClauses: string[] = [];
  const params: Array<string | number> = [];

  if (charScope !== "all") {
    whereClauses.push("m.my_char_id = ?");
    params.push(charScope);
  }
  if (options.phaseId !== undefined) {
    whereClauses.push("m.phase_id = ?");
    params.push(options.phaseId);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
  const rows = db
    .query<PublicSheetsMatchRow, Array<string | number>>(
      `SELECT
         m.played_at,
         m.phase_id,
         ph.season,
         ph.name AS phase_name,
         ph.patch_version,
         m.set_id,
         st.set_outcome,
         m.my_char_id,
         m.result,
         m.rating_type,
         m.my_mr_before,
         m.my_mr_after,
         m.mr_delta,
         m.opp_char_id,
         m.opp_control_type,
         m.opp_mr
       FROM matches m
       JOIN phases ph ON ph.phase_id = m.phase_id
       JOIN sets st ON st.set_id = m.set_id
       ${whereSql}
       ORDER BY m.played_at ASC, m.replay_id ASC`,
    )
    .all(...params);

  interface PhaseAcc {
    phaseId: number;
    season: number;
    phaseName: string;
    patchVersion: string;
    myCharId: string;
    matches: number;
    wins: number;
    losses: number;
    draws: number;
    startingMr: number | null;
    currentMr: number | null;
    peakMr: number | null;
    lowMr: number | null;
    netMrSum: number;
    hasMrDelta: boolean;
  }

  interface DailyAcc {
    dateUtc: string;
    phaseId: number;
    myCharId: string;
    matches: number;
    wins: number;
    losses: number;
    draws: number;
    startMr: number | null;
    endMr: number | null;
    peakMr: number | null;
    netMrSum: number;
    hasMrDelta: boolean;
  }

  const phaseAccMap = new Map<string, PhaseAcc>();
  const dailyAccMap = new Map<string, DailyAcc>();
  let latestPhaseId: number | null = null;

  for (const r of rows) {
    if (latestPhaseId === null || r.phase_id > latestPhaseId) {
      latestPhaseId = r.phase_id;
    }

    const phaseKey = `${r.phase_id}:${r.my_char_id}`;
    let pAcc = phaseAccMap.get(phaseKey);
    if (pAcc === undefined) {
      pAcc = {
        phaseId: r.phase_id,
        season: r.season,
        phaseName: r.phase_name,
        patchVersion: r.patch_version,
        myCharId: r.my_char_id,
        matches: 0,
        wins: 0,
        losses: 0,
        draws: 0,
        startingMr: null,
        currentMr: null,
        peakMr: null,
        lowMr: null,
        netMrSum: 0,
        hasMrDelta: false,
      };
      phaseAccMap.set(phaseKey, pAcc);
    }

    const dateUtc = formatUtcDate(r.played_at);
    const dailyKey = `${dateUtc}:${r.phase_id}:${r.my_char_id}`;
    let dAcc = dailyAccMap.get(dailyKey);
    if (dAcc === undefined) {
      dAcc = {
        dateUtc,
        phaseId: r.phase_id,
        myCharId: r.my_char_id,
        matches: 0,
        wins: 0,
        losses: 0,
        draws: 0,
        startMr: null,
        endMr: null,
        peakMr: null,
        netMrSum: 0,
        hasMrDelta: false,
      };
      dailyAccMap.set(dailyKey, dAcc);
    }

    pAcc.matches += 1;
    dAcc.matches += 1;
    if (r.result === MATCH_RESULT.WIN) {
      pAcc.wins += 1;
      dAcc.wins += 1;
    } else if (r.result === MATCH_RESULT.LOSS) {
      pAcc.losses += 1;
      dAcc.losses += 1;
    } else {
      pAcc.draws += 1;
      dAcc.draws += 1;
    }

    if (r.rating_type === "MR") {
      const startCandidate = r.my_mr_before ?? r.my_mr_after;
      if (pAcc.startingMr === null && startCandidate !== null) {
        pAcc.startingMr = startCandidate;
      }
      if (dAcc.startMr === null && startCandidate !== null) {
        dAcc.startMr = startCandidate;
      }

      const endCandidate = r.my_mr_after ?? r.my_mr_before;
      if (endCandidate !== null) {
        pAcc.currentMr = endCandidate;
        dAcc.endMr = endCandidate;
      }

      for (const mrVal of [r.my_mr_before, r.my_mr_after]) {
        if (mrVal !== null) {
          pAcc.peakMr = pAcc.peakMr === null ? mrVal : Math.max(pAcc.peakMr, mrVal);
          pAcc.lowMr = pAcc.lowMr === null ? mrVal : Math.min(pAcc.lowMr, mrVal);
          dAcc.peakMr = dAcc.peakMr === null ? mrVal : Math.max(dAcc.peakMr, mrVal);
        }
      }

      if (r.mr_delta !== null) {
        pAcc.netMrSum += r.mr_delta;
        pAcc.hasMrDelta = true;
        dAcc.netMrSum += r.mr_delta;
        dAcc.hasMrDelta = true;
      }
    }
  }

  const allPhaseRollups: PhaseRollupRow[] = Array.from(phaseAccMap.values())
    .map((p) => ({
      phaseId: p.phaseId,
      season: p.season,
      phaseName: p.phaseName,
      patchVersion: p.patchVersion,
      myCharId: p.myCharId,
      matches: p.matches,
      wins: p.wins,
      losses: p.losses,
      draws: p.draws,
      winRatePct: calcPct(p.wins, p.matches),
      startingMr: p.startingMr,
      currentMr: p.currentMr,
      peakMr: p.peakMr,
      lowMr: p.lowMr,
      netMr: p.hasMrDelta ? p.netMrSum : null,
    }))
    .sort((a, b) => b.phaseId - a.phaseId || a.myCharId.localeCompare(b.myCharId));

  const allDailySummary: DailySummaryRow[] = Array.from(dailyAccMap.values())
    .map((d) => ({
      dateUtc: d.dateUtc,
      phaseId: d.phaseId,
      myCharId: d.myCharId,
      matches: d.matches,
      wins: d.wins,
      losses: d.losses,
      draws: d.draws,
      winRatePct: calcPct(d.wins, d.matches),
      startMr: d.startMr,
      endMr: d.endMr,
      peakMr: d.peakMr,
      netMr: d.hasMrDelta ? d.netMrSum : null,
    }))
    .sort(
      (a, b) =>
        b.dateUtc.localeCompare(a.dateUtc) ||
        b.phaseId - a.phaseId ||
        a.myCharId.localeCompare(b.myCharId),
    );

  const matchupPhaseId = options.allPhases === true ? null : (options.phaseId ?? latestPhaseId);
  const matchupSourceRows =
    matchupPhaseId !== null ? rows.filter((r) => r.phase_id === matchupPhaseId) : rows;

  interface MatchupAcc {
    myCharId: string;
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
    setIds: Map<string, SetOutcome>;
  }

  const matchupMap = new Map<string, MatchupAcc>();
  for (const r of matchupSourceRows) {
    const key = `${r.my_char_id}:${r.opp_char_id}:${r.opp_control_type}`;
    let acc = matchupMap.get(key);
    if (acc === undefined) {
      acc = {
        myCharId: r.my_char_id,
        oppCharId: r.opp_char_id,
        oppControlType: r.opp_control_type,
        games: 0,
        wins: 0,
        losses: 0,
        draws: 0,
        netMr: 0,
        eloScoreSum: 0,
        eloExpectedSum: 0,
        eloSamples: 0,
        setIds: new Map(),
      };
      matchupMap.set(key, acc);
    }

    acc.games += 1;
    if (r.result === MATCH_RESULT.WIN) {
      acc.wins += 1;
    } else if (r.result === MATCH_RESULT.LOSS) {
      acc.losses += 1;
    } else {
      acc.draws += 1;
    }
    acc.netMr += r.mr_delta ?? 0;
    acc.setIds.set(r.set_id, r.set_outcome);

    const myMrForElo = r.my_mr_before ?? r.my_mr_after;
    if (r.rating_type === "MR" && myMrForElo !== null && r.opp_mr !== null && r.opp_mr > 0) {
      const score = r.result === MATCH_RESULT.WIN ? 1 : r.result === MATCH_RESULT.LOSS ? 0 : 0.5;
      acc.eloScoreSum += score;
      acc.eloExpectedSum += expectedWinRate(myMrForElo, r.opp_mr);
      acc.eloSamples += 1;
    }
  }

  const allMatchupMatrix: MatchupMatrixRow[] = Array.from(matchupMap.values())
    .map((m) => {
      let completedSets = 0;
      let setsWon = 0;
      for (const outcome of m.setIds.values()) {
        if (outcome === "WIN" || outcome === "LOSS") {
          completedSets += 1;
          if (outcome === "WIN") {
            setsWon += 1;
          }
        }
      }
      let eloEdgePct: number | null = null;
      if (m.eloSamples > 0) {
        const actualRate = m.eloScoreSum / m.eloSamples;
        const expectedRate = m.eloExpectedSum / m.eloSamples;
        eloEdgePct = Math.round(eloAdjustedEdge(actualRate, expectedRate) * 1000) / 10;
      }
      return {
        phaseId: matchupPhaseId,
        myCharId: m.myCharId,
        oppCharId: m.oppCharId,
        oppControlType: m.oppControlType,
        games: m.games,
        wins: m.wins,
        losses: m.losses,
        draws: m.draws,
        winRatePct: calcPct(m.wins, m.games),
        completedSets,
        setsWon,
        setWinRatePct: calcPct(setsWon, completedSets),
        netMr: m.netMr,
        eloEdgePct,
      };
    })
    .sort(
      (a, b) =>
        b.games - a.games ||
        a.myCharId.localeCompare(b.myCharId) ||
        a.oppCharId.localeCompare(b.oppCharId) ||
        a.oppControlType.localeCompare(b.oppControlType),
    );

  // Enforce strict < 1,000 total row budget: Phase Rollups -> Matchup Matrix -> newest Daily rows.
  let remaining = maxTotalRows;
  const phaseRollups = allPhaseRollups.slice(0, remaining);
  remaining -= phaseRollups.length;

  const matchupMatrix = allMatchupMatrix.slice(0, remaining);
  remaining -= matchupMatrix.length;

  const dailySummary = allDailySummary.slice(0, remaining);
  const totalRows = phaseRollups.length + matchupMatrix.length + dailySummary.length;
  const rawTotal = allPhaseRollups.length + allMatchupMatrix.length + allDailySummary.length;

  return {
    v: 1,
    generatedAt,
    charScope,
    matchupPhaseId,
    maxTotalRows,
    totalRows,
    truncated: totalRows < rawTotal,
    phaseRollups,
    dailySummary,
    matchupMatrix,
  };
}

const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

function formatCsvCell(value: string | number | null): string {
  if (value === null) {
    return "";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }
  const safeValue = FORMULA_PREFIX_RE.test(value) ? `'${value}` : value;
  if (
    safeValue.includes(",") ||
    safeValue.includes('"') ||
    safeValue.includes("\n") ||
    safeValue.includes("\r")
  ) {
    return `"${safeValue.replaceAll('"', '""')}"`;
  }
  return safeValue;
}

/**
 * Serializes tabular rows into RFC 4180 CSV with formula-injection neutralization
 * on string cells while keeping numeric values (including negative deltas) unquoted.
 */
export function serializeCsv(
  headers: readonly string[],
  rows: readonly (readonly (string | number | null)[])[],
): string {
  const lines = [headers.map((h) => formatCsvCell(h)).join(",")];
  for (const row of rows) {
    lines.push(row.map((cell) => formatCsvCell(cell)).join(","));
  }
  return `${lines.join("\n")}\n`;
}

function buildTabTables(bundle: SheetsSummaryBundle): {
  phaseRollups: {
    headers: string[];
    rows: Array<Array<string | number | null>>;
  };
  dailySummary: {
    headers: string[];
    rows: Array<Array<string | number | null>>;
  };
  matchupMatrix: {
    headers: string[];
    rows: Array<Array<string | number | null>>;
  };
} {
  return {
    phaseRollups: {
      headers: [
        "phase_id",
        "season",
        "phase_name",
        "patch_version",
        "my_char_id",
        "matches",
        "wins",
        "losses",
        "draws",
        "win_rate_pct",
        "starting_mr",
        "current_mr",
        "peak_mr",
        "low_mr",
        "net_mr",
      ],
      rows: bundle.phaseRollups.map((r) => [
        r.phaseId,
        r.season,
        r.phaseName,
        r.patchVersion,
        r.myCharId,
        r.matches,
        r.wins,
        r.losses,
        r.draws,
        r.winRatePct,
        r.startingMr,
        r.currentMr,
        r.peakMr,
        r.lowMr,
        r.netMr,
      ]),
    },
    dailySummary: {
      headers: [
        "date_utc",
        "phase_id",
        "my_char_id",
        "matches",
        "wins",
        "losses",
        "draws",
        "win_rate_pct",
        "start_mr",
        "end_mr",
        "peak_mr",
        "net_mr",
      ],
      rows: bundle.dailySummary.map((r) => [
        r.dateUtc,
        r.phaseId,
        r.myCharId,
        r.matches,
        r.wins,
        r.losses,
        r.draws,
        r.winRatePct,
        r.startMr,
        r.endMr,
        r.peakMr,
        r.netMr,
      ]),
    },
    matchupMatrix: {
      headers: [
        "phase_id",
        "my_char_id",
        "opp_char_id",
        "opp_control_type",
        "games",
        "wins",
        "losses",
        "draws",
        "win_rate_pct",
        "completed_sets",
        "sets_won",
        "set_win_rate_pct",
        "net_mr",
        "elo_edge_pct",
      ],
      rows: bundle.matchupMatrix.map((r) => [
        r.phaseId,
        r.myCharId,
        r.oppCharId,
        r.oppControlType,
        r.games,
        r.wins,
        r.losses,
        r.draws,
        r.winRatePct,
        r.completedSets,
        r.setsWon,
        r.setWinRatePct,
        r.netMr,
        r.eloEdgePct,
      ]),
    },
  };
}

async function atomicWriteText(targetPath: string, content: string): Promise<void> {
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const tmpPath = `${targetPath}.${suffix}.tmp`;
  try {
    await Bun.write(tmpPath, content);
    await rename(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Atomically writes `phase_rollups.csv`, `daily_summary.csv`, and `matchup_matrix.csv`
 * into `outDir` (default `data/export/sheets/`).
 */
export async function writeSheetsCsvExport(
  bundle: SheetsSummaryBundle,
  outDir: string = DEFAULT_SHEETS_EXPORT_DIR,
): Promise<SheetsCsvWriteResult> {
  if (outDir.trim().length === 0) {
    throw new Error("Sheets CSV output directory cannot be empty");
  }
  await mkdir(outDir, { recursive: true });

  const tables = buildTabTables(bundle);
  const phaseRollupsPath = join(outDir, "phase_rollups.csv");
  const dailySummaryPath = join(outDir, "daily_summary.csv");
  const matchupMatrixPath = join(outDir, "matchup_matrix.csv");

  await Promise.all([
    atomicWriteText(
      phaseRollupsPath,
      serializeCsv(tables.phaseRollups.headers, tables.phaseRollups.rows),
    ),
    atomicWriteText(
      dailySummaryPath,
      serializeCsv(tables.dailySummary.headers, tables.dailySummary.rows),
    ),
    atomicWriteText(
      matchupMatrixPath,
      serializeCsv(tables.matchupMatrix.headers, tables.matchupMatrix.rows),
    ),
  ]);

  return {
    outDir,
    filesWritten: [phaseRollupsPath, dailySummaryPath, matchupMatrixPath],
    phaseRollupsPath,
    dailySummaryPath,
    matchupMatrixPath,
  };
}

function validateApiBaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const isLoopback =
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "localhost" ||
    parsed.hostname === "::1" ||
    parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(
      `Refusing non-HTTPS Google Sheets API URL '${rawUrl}'. Use https:// or a loopback http:// test server.`,
    );
  }
  return rawUrl.replace(/\/+$/, "");
}

function formatSheetsRange(tabName: string): string {
  const escaped = tabName.replaceAll("'", "''");
  return `'${escaped}'!A1`;
}

function toSheetsApiValues(
  headers: readonly string[],
  rows: readonly (readonly (string | number | null)[])[],
): Array<Array<string | number>> {
  const out: Array<Array<string | number>> = [[...headers]];
  for (const row of rows) {
    out.push(
      row.map((cell) => {
        if (cell === null) {
          return "";
        }
        if (typeof cell === "string" && FORMULA_PREFIX_RE.test(cell)) {
          return `'${cell}`;
        }
        return cell;
      }),
    );
  }
  return out;
}

/**
 * Clears and writes the 3 summary tabs (`Phase Rollups`, `Daily Summary`, `Matchup Matrix`)
 * to a Google Spreadsheet via the Sheets v4 `batchClear` + `batchUpdate` REST endpoints.
 */
export async function pushSummaryToGoogleSheets(
  bundle: SheetsSummaryBundle,
  options: PushGoogleSheetsOptions,
): Promise<PushGoogleSheetsResult> {
  const spreadsheetId = options.spreadsheetId.trim();
  if (!SPREADSHEET_ID_PATTERN.test(spreadsheetId)) {
    throw new Error(`Invalid Google Spreadsheet ID: '${options.spreadsheetId}'`);
  }

  const token =
    options.accessToken?.trim() ||
    process.env.SF6_GOOGLE_SHEETS_TOKEN?.trim() ||
    process.env.GOOGLE_SHEETS_ACCESS_TOKEN?.trim();
  if (!token) {
    throw new Error(
      "Missing Google Sheets OAuth access token. Set SF6_GOOGLE_SHEETS_TOKEN or GOOGLE_SHEETS_ACCESS_TOKEN.",
    );
  }

  const baseUrl = validateApiBaseUrl(options.apiBaseUrl ?? GOOGLE_SHEETS_API_BASE);
  const fetchImpl = options.fetchFn ?? fetch;
  const tables = buildTabTables(bundle);

  function columnCountToA1Letter(count: number): string {
    let n = Math.max(1, count);
    let out = "";
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  }

  const tabPayloads = [
    {
      tabName: SHEETS_TAB_NAMES.phaseRollups,
      colCount: tables.phaseRollups.headers.length,
      values: toSheetsApiValues(tables.phaseRollups.headers, tables.phaseRollups.rows),
    },
    {
      tabName: SHEETS_TAB_NAMES.dailySummary,
      colCount: tables.dailySummary.headers.length,
      values: toSheetsApiValues(tables.dailySummary.headers, tables.dailySummary.rows),
    },
    {
      tabName: SHEETS_TAB_NAMES.matchupMatrix,
      colCount: tables.matchupMatrix.headers.length,
      values: toSheetsApiValues(tables.matchupMatrix.headers, tables.matchupMatrix.rows),
    },
  ];

  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json; charset=utf-8",
  };

  const clearUrl = `${baseUrl}/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values:batchClear`;
  const clearRes = await fetchImpl(clearUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ranges: tabPayloads.map(
        (t) => `'${t.tabName.replaceAll("'", "''")}'!A:${columnCountToA1Letter(t.colCount)}`,
      ),
    }),
  });
  if (!clearRes.ok) {
    const bodyText = await clearRes.text().catch(() => "");
    const tabHint =
      clearRes.status === 400
        ? ` (ensure tabs '${SHEETS_TAB_NAMES.phaseRollups}', '${SHEETS_TAB_NAMES.dailySummary}', and '${SHEETS_TAB_NAMES.matchupMatrix}' exist)`
        : "";
    throw new Error(
      `Google Sheets batchClear failed with HTTP ${clearRes.status}${tabHint}${bodyText ? `: ${bodyText.slice(0, 200)}` : ""}`,
    );
  }

  const updateUrl = `${baseUrl}/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`;
  const updateRes = await fetchImpl(updateUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      valueInputOption: "RAW",
      data: tabPayloads.map((t) => ({
        range: formatSheetsRange(t.tabName),
        majorDimension: "ROWS",
        values: t.values,
      })),
    }),
  });
  if (!updateRes.ok) {
    const bodyText = await updateRes.text().catch(() => "");
    throw new Error(
      `Google Sheets batchUpdate failed with HTTP ${updateRes.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ""}`,
    );
  }

  let updatedCells = 0;
  try {
    const parsed = (await updateRes.json()) as { totalUpdatedCells?: unknown };
    if (typeof parsed.totalUpdatedCells === "number") {
      updatedCells = parsed.totalUpdatedCells;
    }
  } catch {
    // Fallback to computed cell count if response body is empty.
  }
  if (updatedCells === 0) {
    updatedCells = tabPayloads.reduce(
      (sum, tab) => sum + tab.values.reduce((rowSum, row) => rowSum + row.length, 0),
      0,
    );
  }

  return {
    spreadsheetId,
    updatedTabs: tabPayloads.map((t) => t.tabName),
    totalRowsPushed: bundle.totalRows,
    updatedCells,
  };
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

function formatExportSheetsHelp(): string {
  return [
    "Usage: bun run sf6 export:sheets [options]",
    "",
    "Options:",
    "  --db <path>              SQLite database path (default: data/sf6_stats.db)",
    "  --out <dir>              CSV output directory (default: data/export/sheets)",
    "  --char <slug|all>        Character filter (default: config/player.json mainChar)",
    "  --phase <id>             Restrict all tabs to a specific phase_id",
    "  --all-phases             Include all phases in Matchup Matrix",
    `  --max-rows <1..${MAX_SHEETS_TOTAL_ROWS}>      Max total summary rows across tabs (default: ${MAX_SHEETS_TOTAL_ROWS})`,
    "  --spreadsheet-id <id>    Push to Google Sheets API v4 (requires tabs: Phase Rollups, Daily Summary, Matchup Matrix)",
    "  --no-csv                 Skip writing local CSV files",
    "  --json                   Output structured JSON result",
    "  --help, -h               Show help for export:sheets",
  ].join("\n");
}

/** CLI handler for `bun run sf6 export:sheets`. */
export async function runExportSheetsCommand(args: readonly string[]): Promise<number> {
  let dbPath = DEFAULT_DB_PATH;
  let outDir = DEFAULT_SHEETS_EXPORT_DIR;
  let charOverride: string | undefined;
  let phaseId: number | undefined;
  let allPhases = false;
  let maxTotalRows: number = MAX_SHEETS_TOTAL_ROWS;
  let spreadsheetId: string | undefined;
  let writeCsv = true;
  let jsonOutput = false;

  try {
    for (let i = 0; i < args.length; i += 1) {
      const flag = args[i];
      const value = args[i + 1];
      switch (flag) {
        case "--help":
        case "-h":
          console.log(formatExportSheetsHelp());
          return 0;
        case "--db":
          dbPath = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--out":
          outDir = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--char":
          charOverride = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--phase":
          phaseId = parseIntFlag(value, flag);
          if (phaseId < 0) {
            throw new Error(`--phase must be non-negative, got ${phaseId}`);
          }
          i += 1;
          break;
        case "--all-phases":
          allPhases = true;
          break;
        case "--max-rows":
          maxTotalRows = validateMaxTotalRows(parseIntFlag(value, flag));
          i += 1;
          break;
        case "--spreadsheet-id":
          spreadsheetId = parseFlagValue(value, flag);
          i += 1;
          break;
        case "--no-csv":
          writeCsv = false;
          break;
        case "--json":
          jsonOutput = true;
          break;
        default:
          throw new Error(`Unknown flag for export:sheets: ${flag}`);
      }
    }

    if (dbPath !== ":memory:" && !(await Bun.file(dbPath).exists())) {
      console.error(
        `Database not found at ${dbPath}. Run 'bun run sf6 ingest' or 'bun run sf6 rebuild' first.`,
      );
      return 1;
    }

    let mainChar: string = DEFAULT_MAIN_CHAR;
    try {
      const playerConfig = await loadPlayerConfig();
      mainChar = playerConfig.mainChar;
    } catch {
      // Fallback to default main character when config/player.json is absent.
    }

    const db = openDatabase({ path: dbPath, applySchema: false });
    try {
      const bundle = buildSheetsSummary(db, {
        charId: charOverride ?? mainChar,
        phaseId,
        allPhases,
        maxTotalRows,
      });

      const csvResult = writeCsv ? await writeSheetsCsvExport(bundle, outDir) : null;
      const pushResult =
        spreadsheetId !== undefined
          ? await pushSummaryToGoogleSheets(bundle, { spreadsheetId })
          : null;

      if (jsonOutput) {
        console.log(
          JSON.stringify(
            {
              bundle,
              csv: csvResult,
              googleSheets: pushResult,
            },
            null,
            2,
          ),
        );
      } else {
        const lines = [
          `Sheets summary (${bundle.charScope}): ${bundle.totalRows}/${bundle.maxTotalRows} rows (phases: ${bundle.phaseRollups.length}, matchups: ${bundle.matchupMatrix.length}, daily: ${bundle.dailySummary.length})`,
        ];
        if (bundle.truncated) {
          lines.push("  Note: Summary rows capped below 1,000 rows; older daily rows omitted.");
        }
        if (csvResult !== null) {
          lines.push(`  CSV Dir: ${csvResult.outDir}`);
        }
        if (pushResult !== null) {
          lines.push(
            `  Google Sheets: pushed ${pushResult.totalRowsPushed} rows (${pushResult.updatedCells} cells) to ${pushResult.spreadsheetId}`,
          );
        }
        console.log(lines.join("\n"));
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
