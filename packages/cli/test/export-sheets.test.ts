import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CFN_ID,
  MATCH_RESULT,
  RANK_CODE,
  type ArchiveMatch,
  type PhaseDefinition,
} from "@sf6-stats/shared";
import { runCli } from "../src";
import {
  MAX_SHEETS_TOTAL_ROWS,
  buildSheetsSummary,
  pushSummaryToGoogleSheets,
  runExportSheetsCommand,
  serializeCsv,
  writeSheetsCsvExport,
} from "../src/commands/export-sheets";
import { openDatabase, seedPhases } from "../src/db";
import { reconstructDatabase } from "../src/engine";

const TEST_PHASES: PhaseDefinition[] = [
  {
    phaseId: 13,
    season: 4,
    name: "Phase 13",
    patchVersion: "4.01",
    startsAt: 1785456000,
    endsAt: 1793491200,
    startsAtIso: "2026-08-01T00:00:00Z",
    endsAtIso: "2026-11-01T00:00:00Z",
  },
  {
    phaseId: 14,
    season: 4,
    name: "Phase 14",
    patchVersion: "4.02",
    startsAt: 1793491200,
    endsAt: null,
    startsAtIso: "2026-11-01T00:00:00Z",
    endsAtIso: null,
  },
];

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sf6-sheets-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function makeMatch(overrides: Partial<ArchiveMatch> = {}): ArchiveMatch {
  return {
    v: 1,
    replay_id: "SH_RPL_001",
    played_at: 1795730400,
    phase_id: 14,
    my_cfn_id: DEFAULT_CFN_ID,
    my_char_id: "ryu",
    my_control_type: "classic",
    my_side: 1,
    result: MATCH_RESULT.WIN,
    rounds_won: 2,
    rounds_lost: 1,
    round_finishes: ["W:KO", "L:OD", "W:SA3"],
    rating_type: "MR",
    my_mr_reported: 1650,
    my_lp_reported: null,
    my_rank_code: RANK_CODE.HIGH_MASTER,
    opp_cfn_id: 2948103741,
    opp_name: "KenMainJP",
    opp_char_id: "ken",
    opp_control_type: "classic",
    opp_mr: 1675,
    opp_lp: null,
    opp_rank_code: RANK_CODE.HIGH_MASTER,
    raw_source: "buckler-ext",
    ingested_at: 1795731000,
    ...overrides,
  };
}

describe("Google Sheets < 1,000-row summary exporter", () => {
  test("aggregates Phase Rollups, Daily Summary, and Matchup Matrix without private notes", () => {
    const db = openDatabase({ path: ":memory:" });
    try {
      seedPhases(db, TEST_PHASES);
      reconstructDatabase(db, {
        additionalMatches: [
          makeMatch({
            replay_id: "SH_P13_1",
            played_at: 1790000000,
            phase_id: 13,
            my_mr_reported: 1580,
            result: MATCH_RESULT.WIN,
            opp_char_id: "guile",
          }),
          makeMatch({
            replay_id: "SH_P14_1",
            played_at: 1795730400,
            phase_id: 14,
            my_mr_reported: 1650,
            result: MATCH_RESULT.WIN,
            opp_char_id: "ken",
          }),
          makeMatch({
            replay_id: "SH_P14_2",
            played_at: 1795730600,
            phase_id: 14,
            my_mr_reported: 1658,
            result: MATCH_RESULT.WIN,
            opp_char_id: "ken",
          }),
        ],
      });

      db.query("UPDATE players SET notes = 'PRIVATE_RIVAL_NOTE'").run();
      db.query(
        "UPDATE sessions SET focus_goal = 'PRIVATE_GOAL', notes = 'PRIVATE_SESS_NOTE'",
      ).run();
      db.query("UPDATE matches SET notes = 'PRIVATE_MATCH_NOTE'").run();

      const bundle = buildSheetsSummary(db, { charId: "ryu" });
      expect(bundle.phaseRollups).toHaveLength(2);
      expect(bundle.phaseRollups[0]?.phaseId).toBe(14);
      expect(bundle.phaseRollups[0]?.matches).toBe(2);
      expect(bundle.dailySummary).toHaveLength(2);
      expect(bundle.matchupMatrix).toHaveLength(1);
      expect(bundle.matchupMatrix[0]?.oppCharId).toBe("ken");
      expect(bundle.matchupMatrix[0]?.completedSets).toBe(1);
      expect(bundle.matchupMatrix[0]?.setsWon).toBe(1);
      expect(bundle.totalRows).toBe(5);
      expect(bundle.truncated).toBe(false);

      const jsonText = JSON.stringify(bundle);
      expect(jsonText).not.toContain("PRIVATE_RIVAL_NOTE");
      expect(jsonText).not.toContain("PRIVATE_GOAL");
      expect(jsonText).not.toContain("PRIVATE_SESS_NOTE");
      expect(jsonText).not.toContain("PRIVATE_MATCH_NOTE");
    } finally {
      db.close();
    }
  });

  test("enforces strict < 1,000 total row cap and rejects maxTotalRows >= 1000", () => {
    const db = openDatabase({ path: ":memory:" });
    try {
      seedPhases(db, TEST_PHASES);
      expect(() => buildSheetsSummary(db, { maxTotalRows: 1000 })).toThrow();

      // Seed 1,050 distinct UTC days in Phase 14.
      const baseDay = 1793491200;
      const matches: ArchiveMatch[] = [];
      for (let i = 0; i < 1050; i += 1) {
        matches.push(
          makeMatch({
            replay_id: `SH_CAP_${String(i).padStart(4, "0")}`,
            played_at: baseDay + i * 86400,
            my_mr_reported: 1600 + (i % 50),
          }),
        );
      }
      reconstructDatabase(db, { additionalMatches: matches });

      const bundle = buildSheetsSummary(db, { charId: "ryu" });
      expect(bundle.totalRows).toBe(MAX_SHEETS_TOTAL_ROWS);
      expect(bundle.totalRows).toBeLessThan(1000);
      expect(bundle.truncated).toBe(true);
      // Priority keeps Phase Rollups (1) + Matchup Matrix (1) + newest Daily Summary (997).
      expect(bundle.phaseRollups).toHaveLength(1);
      expect(bundle.matchupMatrix).toHaveLength(1);
      expect(bundle.dailySummary).toHaveLength(997);
    } finally {
      db.close();
    }
  });

  test("serializeCsv neutralizes formula injection on text while preserving negative numbers", () => {
    const csv = serializeCsv(
      ["name", "delta", "note"],
      [
        ["=CMD()", -16, 'ok, "quoted"'],
        ["+1", 0, "@SUM(A1:A2)"],
      ],
    );
    expect(csv).toContain('\'=CMD(),-16,"ok, ""quoted"""');
    expect(csv).toContain("'+1,0,'@SUM(A1:A2)");
  });

  test("writeSheetsCsvExport writes 3 CSVs and pushSummaryToGoogleSheets calls batchClear + batchUpdate", async () => {
    const dir = await makeTempDir();
    const db = openDatabase({ path: ":memory:" });
    try {
      seedPhases(db, TEST_PHASES);
      reconstructDatabase(db, {
        additionalMatches: [makeMatch({ replay_id: "SH_PUSH_1" })],
      });
      const bundle = buildSheetsSummary(db, { charId: "ryu" });
      const csvRes = await writeSheetsCsvExport(bundle, dir);
      expect(csvRes.filesWritten).toHaveLength(3);
      expect(await Bun.file(csvRes.phaseRollupsPath).text()).toContain(
        "phase_id,season,phase_name",
      );
      expect(await Bun.file(csvRes.dailySummaryPath).text()).toContain("date_utc,phase_id");
      expect(await Bun.file(csvRes.matchupMatrixPath).text()).toContain(
        "opp_char_id,opp_control_type",
      );

      const calls: Array<{ url: string; auth: string | null; body: unknown }> = [];
      const mockFetch: typeof fetch = (async (input, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(input),
          auth: headers.get("authorization"),
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return new Response(JSON.stringify({ totalUpdatedCells: 42 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      const pushRes = await pushSummaryToGoogleSheets(bundle, {
        spreadsheetId: "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms",
        accessToken: "test-oauth-token-secret",
        fetchFn: mockFetch,
      });

      expect(pushRes.updatedTabs).toEqual(["Phase Rollups", "Daily Summary", "Matchup Matrix"]);
      expect(pushRes.updatedCells).toBe(42);
      expect(calls).toHaveLength(2);
      expect(calls[0]?.url).toContain(":batchClear");
      expect(calls[0]?.body).toEqual({
        ranges: ["'Phase Rollups'!A:O", "'Daily Summary'!A:L", "'Matchup Matrix'!A:N"],
      });
      expect(calls[1]?.url).toContain(":batchUpdate");
      expect(calls[0]?.auth).toBe("Bearer test-oauth-token-secret");

      await expect(
        pushSummaryToGoogleSheets(bundle, {
          spreadsheetId: "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms",
          accessToken: "test-oauth-token-secret",
          apiBaseUrl: "http://evil.example.com",
          fetchFn: mockFetch,
        }),
      ).rejects.toThrow("Refusing non-HTTPS");
    } finally {
      db.close();
    }
  });

  test("runExportSheetsCommand and CLI dispatch work end-to-end", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "sf6_stats.db");
    const outDir = join(dir, "sheets");

    const db = openDatabase({ path: dbPath });
    try {
      seedPhases(db, TEST_PHASES);
      reconstructDatabase(db, {
        additionalMatches: [makeMatch({ replay_id: "SH_CLI_1" })],
      });
    } finally {
      db.close();
    }

    const exitCode = await runExportSheetsCommand([
      "--db",
      dbPath,
      "--out",
      outDir,
      "--char",
      "ryu",
    ]);
    expect(exitCode).toBe(0);
    expect(await Bun.file(join(outDir, "phase_rollups.csv")).exists()).toBe(true);
    expect(await runCli(["export:sheets", "--help"])).toBe(0);
  });
});
