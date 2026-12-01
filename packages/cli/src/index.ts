#!/usr/bin/env bun
import { SF6_STATS_VERSION, type PlayerConfig } from "@sf6-stats/shared";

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
    "  bun run sf6 --version   Print CLI version and configured CFN profile",
    "  bun run sf6 --help      Show this help message",
  ].join("\n");
}

/** Runs the sf6 CLI entrypoint and returns a POSIX exit code. */
export async function runCli(args: readonly string[]): Promise<number> {
  const player = await loadPlayerConfig();
  const cmd = args[0];

  if (cmd === "--version" || cmd === "-v") {
    console.log(
      `sf6-stats v${SF6_STATS_VERSION} (CFN ${player.cfnId}, main: ${player.mainChar})`,
    );
    return 0;
  }

  if (cmd === undefined || cmd === "--help" || cmd === "-h") {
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
