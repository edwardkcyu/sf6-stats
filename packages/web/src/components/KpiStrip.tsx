import { getRankLabel } from "@sf6-stats/shared";
import { formatPct, formatSigned, formatUnixDateTime, getNextMilestone } from "../analytics/math";
import type { LatestProfileRating, OverviewKpis } from "../types";

export interface KpiStripProps {
  kpis: OverviewKpis | null;
  loading?: boolean;
  latestProfileMr?: LatestProfileRating | null;
}

export function KpiStrip({ kpis, loading = false, latestProfileMr = null }: KpiStripProps) {
  const milestone = getNextMilestone(kpis?.currentMr ?? null);
  const rankLabel =
    kpis?.currentRankCode !== null && kpis?.currentRankCode !== undefined
      ? getRankLabel(kpis.currentRankCode)
      : "Master League";

  const netMrTone =
    kpis?.netMr === null || kpis?.netMr === undefined || kpis.netMr === 0
      ? ""
      : kpis.netMr > 0
        ? "tone-win"
        : "tone-loss";

  const showUnlinkedBadge =
    latestProfileMr !== null &&
    !latestProfileMr.linkedToLatestMatch &&
    latestProfileMr.masterRating !== kpis?.currentMr;

  const mrSpread =
    kpis?.peakMr !== null &&
    kpis?.peakMr !== undefined &&
    kpis?.lowMr !== null &&
    kpis?.lowMr !== undefined
      ? kpis.peakMr - kpis.lowMr
      : null;

  return (
    <section aria-label="Key Performance Indicators" className="kpi-grid">
      <article className="kpi-card">
        <div className="kpi-label">Current MR</div>
        <div className="kpi-value tabular-nums">
          {kpis?.currentMr !== null && kpis?.currentMr !== undefined
            ? `${kpis.currentMr} MR`
            : loading
              ? "…"
              : "—"}
        </div>
        <div className="kpi-sub">
          {milestone
            ? `${rankLabel} · +${milestone.remaining} to ${milestone.target} (${milestone.label})`
            : kpis?.currentMr !== null && kpis?.currentMr !== undefined
              ? `${rankLabel} · 1800+ Ultimate Band`
              : kpis && kpis.lpMatches > 0
                ? `${kpis.lpMatches} LP matches in filter`
                : "No MR matches in filter"}
        </div>
        {showUnlinkedBadge && (
          <div
            className="kpi-profile-badge tabular-nums"
            title={`Captured from Buckler /play at ${formatUnixDateTime(latestProfileMr.capturedAt)}`}
          >
            Live /play: {latestProfileMr.masterRating} MR (unlinked)
          </div>
        )}
      </article>

      <article className="kpi-card">
        <div className="kpi-label">Net MR</div>
        <div className={`kpi-value tabular-nums ${netMrTone}`}>
          {kpis ? `${formatSigned(kpis.netMr)} MR` : loading ? "…" : "—"}
        </div>
        <div className="kpi-sub tabular-nums">
          {kpis?.startingMr !== null && kpis?.startingMr !== undefined
            ? `Start ${kpis.startingMr} → ${kpis.currentMr ?? "—"}`
            : "Phase net change"}
        </div>
      </article>

      <article className="kpi-card">
        <div className="kpi-label">Peak &amp; Low MR</div>
        <div className="kpi-value tabular-nums">
          {kpis?.peakMr !== null && kpis?.peakMr !== undefined
            ? `${kpis.peakMr} MR`
            : loading
              ? "…"
              : "—"}
        </div>
        <div className="kpi-sub tabular-nums">
          Low {kpis?.lowMr ?? "—"}
          {mrSpread !== null ? ` · Spread ${mrSpread} MR` : ""}
        </div>
      </article>

      <article className="kpi-card">
        <div className="kpi-label">Match Record</div>
        <div className="kpi-value tabular-nums">
          {kpis ? formatPct(kpis.winRatePct) : loading ? "…" : "—"}
        </div>
        <div className="kpi-sub tabular-nums">
          {kpis
            ? `${kpis.wins}W–${kpis.losses}L${kpis.draws > 0 ? `–${kpis.draws}D` : ""} (${kpis.matches} games)`
            : "Waiting for data"}
        </div>
      </article>
    </section>
  );
}
