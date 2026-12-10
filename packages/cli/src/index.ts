#!/usr/bin/env bun
import { SF6_STATS_VERSION, type PlayerConfig } from "@sf6-stats/shared";
import { runBench100kCommand } from "./bench/seed100k";
import { runExportCommand } from "./commands/export";
import { runExportSheetsCommand } from "./commands/export-sheets";
import { runLogCommand } from "./commands/log";
import { runPullCommand } from "./commands/pull";
import { runRebuildCommand } from "./commands/rebuild";
import { runRecapCommand } from "./commands/recap";
import { runRivalsCommand } from "./commands/rivals";
import { runSyncCommand } from "./commands/sync";
import { runIngestCommand, runListenCommand } from "./ingest";

const DEFAULT_PLAYER_CONFIG_URL = new URL("../../../config/player.json", import.meta.url);

/** Loads the target player profile configuration from disk. */
export async function loadPlayerConfig(
  configLocation: URL | string = DEFAULT_PLAYER_CONFIG_URL,
): Promise<PlayerConfig> {
  const file = Bun.file(configLocation);
  const parsed = (await file.json()) as PlayerConfig;
  return parsed;
}

function formatHelp(player: PlayerConfig): string {
  return [
    `sf6-stats CLI v${SF6_STATS_VERSION}`,
    `Profile: CFN ${player.cfnId} | Main: ${player.mainChar} (${player.defaultControlType})`,
    "",
    "Usage:",
    "  bun run sf6 ingest       Ingest Buckler JSON files from data/inbox/ (supports --watch)",
    "  bun run sf6 listen       Start local Bun.serve() ingest server + /overlay OBS widget",
    "  bun run sf6 log          Manually log a ranked match via flags or --interactive",
    "  bun run sf6 recap        Print post-session summary card (MR, matchups, FT2, 1P/2P)",
    "  bun run sf6 rivals       Look up lifetime & current-phase H2H records by CFN ID",
    "  bun run sf6 export       Export sanitized matches.parquet and summary.json to data/export/",
    "  bun run sf6 export:sheets Export < 1,000-row summary CSVs or push to Google Sheets API",
    "  bun run sf6 sync         Ingest inbox, export Parquet/summary.json, and optionally --push via PR",
    "  bun run sf6 pull         Pull portable JSONL backups from Cloudflare Worker into data/archive/",
    "  bun run sf6 rebuild      Rebuild sf6_stats.db from data/archive/*.jsonl",
    "  bun run sf6 bench:100k   Run 100,000-match synthetic rebuild & query benchmark",
    "  bun run sf6 --version    Print CLI version and configured CFN profile",
    "  bun run sf6 --help       Show this help message",
  ].join("\n");
}

/** Runs the sf6 CLI entrypoint and returns a POSIX exit code. */
export async function runCli(args: readonly string[]): Promise<number> {
  const cmd = args[0];

  if (cmd === "ingest") {
    return runIngestCommand(args.slice(1));
  }

  if (cmd === "listen") {
    return runListenCommand(args.slice(1));
  }

  if (cmd === "log") {
    return runLogCommand(args.slice(1));
  }

  if (cmd === "recap") {
    return runRecapCommand(args.slice(1));
  }

  if (cmd === "rivals") {
    return runRivalsCommand(args.slice(1));
  }

  if (cmd === "export") {
    return runExportCommand(args.slice(1));
  }

  if (cmd === "export:sheets" || cmd === "export-sheets") {
    return runExportSheetsCommand(args.slice(1));
  }

  if (cmd === "sync") {
    return runSyncCommand(args.slice(1));
  }

  if (cmd === "pull") {
    return runPullCommand(args.slice(1));
  }

  if (cmd === "rebuild") {
    return runRebuildCommand(args.slice(1));
  }

  if (cmd === "bench:100k") {
    return runBench100kCommand(args.slice(1));
  }

  if (cmd === "--version" || cmd === "-v") {
    const player = await loadPlayerConfig();
    console.log(
      `sf6-stats v${SF6_STATS_VERSION} (CFN ${player.cfnId}, main: ${player.mainChar})`,
    );
    return 0;
  }

  if (cmd === undefined || cmd === "--help" || cmd === "-h") {
    const player = await loadPlayerConfig();
    console.log(formatHelp(player));
    return 0;
  }

  console.error(`Unknown command or flag: ${cmd}`);
  console.error("Run `bun run sf6 --help` for available options.");
  return 1;
}

if (import.meta.main) {
  const exitCode = await runCli(Bun.argv.slice(2));
  process.exit(exitCode);
}
