/** SF6 balance patch window definition stored in config/patches.json. */
export interface PatchDefinition {
  patchVersion: string;
  season: number;
  name: string;
  startsAt: number;
  endsAt: number | null;
  startsAtIso: string;
  endsAtIso: string | null;
}

/**
 * Resolves a Unix UTC match timestamp (seconds) to its enclosing SF6 balance patch.
 * Returns null if the timestamp predates the first defined patch or falls in a gap.
 */
export function resolvePatchForTimestamp(
  patches: readonly PatchDefinition[],
  playedAtSec: number,
): PatchDefinition | null {
  for (const patch of patches) {
    const afterStart = playedAtSec >= patch.startsAt;
    const beforeEnd = patch.endsAt === null || playedAtSec < patch.endsAt;
    if (afterStart && beforeEnd) {
      return patch;
    }
  }
  return null;
}
