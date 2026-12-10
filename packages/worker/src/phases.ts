import type { PhaseDefinition } from "@sf6-stats/shared";
import phasesJson from "../../../config/phases.json";
import type { D1DatabaseLike } from "./env";

/** Bundled phase boundary definitions from `config/phases.json`. */
export const DEFAULT_PHASES: readonly PhaseDefinition[] = phasesJson as readonly PhaseDefinition[];

interface PhaseRow {
  phase_id: number;
  season: number;
  name: string;
  patch_version: string;
  starts_at: number;
  ends_at: number | null;
}

/**
 * Loads SF6 Ranked Phase definitions from D1 (`phases` table), falling back to and merging
 * with bundled `DEFAULT_PHASES` so newly deployed phases are always recognized.
 */
export async function loadPhases(db: D1DatabaseLike): Promise<PhaseDefinition[]> {
  const result = await db
    .prepare(
      "SELECT phase_id, season, name, patch_version, starts_at, ends_at FROM phases ORDER BY phase_id ASC",
    )
    .all<PhaseRow>();

  const byId = new Map<number, PhaseDefinition>();
  for (const row of result.results) {
    byId.set(row.phase_id, {
      phaseId: row.phase_id,
      season: row.season,
      name: row.name,
      patchVersion: row.patch_version,
      startsAt: row.starts_at,
      endsAt: row.ends_at,
      startsAtIso: new Date(row.starts_at * 1000).toISOString(),
      endsAtIso: row.ends_at !== null ? new Date(row.ends_at * 1000).toISOString() : null,
    });
  }

  // Bundled phase boundaries take precedence over stale D1 rows (e.g. newly closed ends_at).
  for (const phase of DEFAULT_PHASES) {
    byId.set(phase.phaseId, phase);
  }

  return Array.from(byId.values()).sort((a, b) => a.phaseId - b.phaseId);
}
