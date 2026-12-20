import { getRankLabel } from "@sf6-stats/shared/constants";
import type { DailyPerformanceRow } from "@sf6-stats/shared/daily";
import { formatSeconds, formatSignedSeconds } from "../analytics/cornerPressureView";
import { formatShortLocalDate, formatSignedDecimal } from "../analytics/dailyPerformanceView";
import { formatPct, formatSigned, formatUnixDateTime, getNextMilestone } from "../analytics/math";
import type { LatestProfileRating, OverviewKpis, PlayStatsPoint } from "../types";

export interface KpiStripProps {
  kpis: OverviewKpis | null;
  loading?: boolean;
  latestProfileMr?: LatestProfileRating | null;
  latestDay?: DailyPerformanceRow | null;
  latestDayIsToday?: boolean;
  selectedDay?: string | null;
  onSelectDay?: (date: string) => void;
  latestPlayStats?: PlayStatsPoint | null;
  playStatsLoading?: boolean;
  onFocusCornerPressure?: () => void;
}

export function KpiStrip({
  kpis,
  loading = false,
  latestProfileMr = null,
  latestDay = null,
  latestDayIsToday = false,
  selectedDay = null,
  onSelectDay,
  latestPlayStats = null,
  playStatsLoading = false,
  onFocusCornerPressure,
}: KpiStripProps) {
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

  const latestDayLabel =
    latestDay && !latestDayIsToday
      ? `Latest Day · ${formatShortLocalDate(latestDay.date)}`
      : "Today";

  let latestDayValue = loading ? "…" : "—";
  let latestDayTone = "";
  if (latestDay) {
    if (latestDay.mrMatches > 0) {
      if (latestDay.netMr !== null) {
        latestDayValue = `${formatSigned(latestDay.netMr)} MR`;
        latestDayTone = latestDay.netMr > 0 ? "tone-win" : latestDay.netMr < 0 ? "tone-loss" : "";
      } else {
        latestDayValue = "Pending";
        latestDayTone = "tone-muted";
      }
    } else if (latestDay.lpMatches > 0) {
      if (latestDay.netLp !== null) {
        latestDayValue = `${formatSigned(latestDay.netLp)} LP`;
        latestDayTone = latestDay.netLp > 0 ? "tone-win" : latestDay.netLp < 0 ? "tone-loss" : "";
      } else {
        latestDayValue = "Pending";
        latestDayTone = "tone-muted";
      }
    }
  }

  const latestDayParts: string[] = [];
  if (latestDay) {
    latestDayParts.push(
      `${latestDay.wins}W–${latestDay.losses}L${latestDay.draws > 0 ? `–${latestDay.draws}D` : ""} (${formatPct(latestDay.winRatePct)})`,
    );
    if (latestDay.eloEdgePct !== null) {
      latestDayParts.push(`Edge ${formatSignedDecimal(latestDay.eloEdgePct, "%")}`);
    }
    if (latestDay.performanceRating !== null) {
      latestDayParts.push(
        `${latestDay.performanceRating} PR${latestDay.isLowSample ? " (n<5)" : ""}`,
      );
    }
    if (latestDay.unsettledMrMatches > 0) {
      latestDayParts.push(`${latestDay.unsettledMrMatches} pending`);
    }
  }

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

      <article
        className={`kpi-card${latestDay && selectedDay === latestDay.date ? " kpi-card-active" : ""}`}
      >
        <div className="kpi-label">{latestDayLabel}</div>
        <div className={`kpi-value tabular-nums ${latestDayTone}`}>
          {latestDay && onSelectDay ? (
            <button
              type="button"
              className="kpi-day-btn"
              onClick={() => onSelectDay(latestDay.date)}
              aria-label={`${latestDayValue} — view ${latestDayLabel} matches in Game History`}
              title={`Filter Match History to ${latestDay.date}`}
            >
              {latestDayValue}
            </button>
          ) : (
            latestDayValue
          )}
        </div>
        <div className="kpi-sub tabular-nums">
          {latestDay ? latestDayParts.join(" · ") : "No daily matches in filter"}
        </div>
      </article>

      <article className="kpi-card">
        <div className="kpi-label">Corner Pressure</div>
        <div
          className={`kpi-value tabular-nums ${
            latestPlayStats
              ? latestPlayStats.cornerDiffSec > 0
                ? "tone-win"
                : latestPlayStats.cornerDiffSec < 0
                  ? "tone-loss"
                  : ""
              : ""
          }`}
        >
          {latestPlayStats ? (
            <a
              href="#corner-pressure"
              className="kpi-day-btn"
              onClick={(e) => {
                if (onFocusCornerPressure) {
                  e.preventDefault();
                  onFocusCornerPressure();
                }
              }}
              aria-label={`${formatSignedSeconds(latestPlayStats.cornerDiffSec)} — jump to Corner Pressure section`}
              title="Jump to Corner Pressure trend chart"
            >
              {formatSignedSeconds(latestPlayStats.cornerDiffSec)}
            </a>
          ) : playStatsLoading ? (
            "…"
          ) : (
            "—"
          )}
        </div>
        <div className="kpi-sub tabular-nums">
          {latestPlayStats
            ? `${formatSeconds(latestPlayStats.cornerTimeSec)} cornering · ${formatSeconds(latestPlayStats.corneredTimeSec)} cornered${
                latestPlayStats.cornerSharePct !== null
                  ? ` · ${formatPct(latestPlayStats.cornerSharePct)} share`
                  : ""
              }`
            : "Profile-wide · Last 100 matches"}
        </div>
      </article>
    </section>
  );
}
