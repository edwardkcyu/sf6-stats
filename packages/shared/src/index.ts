/** Package version shared across CLI, extension, and web packages. */
export const SF6_STATS_VERSION = "0.1.0";

/** Target player profile configuration stored in config/player.json. */
export interface PlayerConfig {
  cfnId: number;
  mainChar: string;
  mainCharId: number;
  defaultControlType: "classic" | "modern";
  locale: string;
  bucklerProfileUrl: string;
}

/** SF6 Ranked Phase boundary definition stored in config/phases.json. */
export interface PhaseDefinition {
  phaseId: number;
  season: number;
  name: string;
  patchVersion: string;
  startsAt: number;
  endsAt: number | null;
  startsAtIso: string;
  endsAtIso: string | null;
}

/**
 * Resolves a Unix UTC match timestamp (seconds) to its enclosing SF6 Ranked Phase.
 * Returns null if the timestamp predates the first defined phase.
 */
export function resolvePhaseForTimestamp(
  phases: readonly PhaseDefinition[],
  playedAtSec: number,
): PhaseDefinition | null {
  for (const phase of phases) {
    const afterStart = playedAtSec >= phase.startsAt;
    const beforeEnd = phase.endsAt === null || playedAtSec < phase.endsAt;
    if (afterStart && beforeEnd) {
      return phase;
    }
  }
  return null;
}

export * from "./constants";
export * from "./schemas";
export * from "./elo";
