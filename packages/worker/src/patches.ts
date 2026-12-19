import type { PatchDefinition } from "@sf6-stats/shared";
import patchesJson from "../../../config/patches.json";
import type { D1DatabaseLike } from "./env";

/** Bundled balance patch window definitions from `config/patches.json`. */
export const DEFAULT_PATCHES: readonly PatchDefinition[] = patchesJson as readonly PatchDefinition[];

interface PatchRow {
  patch_version: string;
  season: number;
  name: string;
  starts_at: number;
  ends_at: number | null;
}

/**
 * Loads SF6 balance patch definitions from D1 (`patches` table), falling back to and merging
 * with bundled `DEFAULT_PATCHES` so newly deployed balance patches are always recognized.
 */
export async function loadPatches(db: D1DatabaseLike): Promise<PatchDefinition[]> {
  const result = await db
    .prepare(
      "SELECT patch_version, season, name, starts_at, ends_at FROM patches ORDER BY starts_at ASC",
    )
    .all<PatchRow>();

  const byVersion = new Map<string, PatchDefinition>();
  for (const row of result.results) {
    byVersion.set(row.patch_version, {
      patchVersion: row.patch_version,
      season: row.season,
      name: row.name,
      startsAt: row.starts_at,
      endsAt: row.ends_at,
      startsAtIso: new Date(row.starts_at * 1000).toISOString(),
      endsAtIso: row.ends_at !== null ? new Date(row.ends_at * 1000).toISOString() : null,
    });
  }

  // Bundled patch boundaries take precedence over stale D1 rows (e.g. newly closed ends_at).
  for (const patch of DEFAULT_PATCHES) {
    byVersion.set(patch.patchVersion, patch);
  }

  return Array.from(byVersion.values()).sort((a, b) => a.startsAt - b.startsAt);
}
