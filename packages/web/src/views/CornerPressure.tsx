import { useEffect, useMemo, useRef } from "react";
import type { EChartsCoreOption } from "echarts/core";
import {
  buildCornerTooltipHtml,
  computeCornerYAxisBounds,
  formatModeMixDeltaSummary,
  formatSeconds,
  formatSignedSeconds,
  formatSnapshotXAxisLabel,
  hasSameLocalDaySnapshots,
} from "../analytics/cornerPressureView";
import { formatPct, formatUnixDateTime } from "../analytics/math";
import { EChart, usePrefersDarkMode } from "../components/EChart";
import type { PlayStatsResponse } from "../types";

export interface CornerPressureProps {
  data: PlayStatsResponse | null;
  loading: boolean;
  initialLoaded: boolean;
  scrollSignal?: number;
}

function scrollSectionIntoView(el: HTMLElement | null): void {
  if (!el) {
    return;
  }
  const prefersReducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  el.scrollIntoView({
    behavior: prefersReducedMotion ? "auto" : "smooth",
    block: "start",
  });
}

function deltaTone(value: number | null, invertGood = false): string {
  if (value === null || value === 0) {
    return "tone-muted";
  }
  const isGood = invertGood ? value < 0 : value > 0;
  return isGood ? "tone-win" : "tone-loss";
}

export function CornerPressure({
  data,
  loading,
  initialLoaded,
  scrollSignal = 0,
}: CornerPressureProps) {
  const panelRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const isDark = usePrefersDarkMode();

  useEffect(() => {
    if (scrollSignal > 0) {
      scrollSectionIntoView(panelRef.current);
      headingRef.current?.focus({ preventScroll: true });
    }
  }, [scrollSignal]);

  const snapshots = useMemo(() => data?.snapshots ?? [], [data?.snapshots]);
  const latest = data?.latest ?? null;

  const chartOption = useMemo<EChartsCoreOption>(() => {
    const textColor = isDark ? "#cbd5e1" : "#334155";
    const splitLineColor = isDark ? "rgba(148, 163, 184, 0.14)" : "rgba(15, 23, 42, 0.08)";
    const tooltipBg = isDark ? "#0f172a" : "#ffffff";
    const tooltipBorder = isDark ? "#334155" : "#cbd5e1";
    const winColor = isDark ? "#4ade80" : "#15803d";
    const lossColor = isDark ? "#f87171" : "#b91c1c";

    const includeTime = hasSameLocalDaySnapshots(snapshots);
    const xLabels = snapshots.map((snap) => formatSnapshotXAxisLabel(snap.capturedAt, includeTime));
    const yBounds = computeCornerYAxisBounds(snapshots);
    const useSlider = snapshots.length > 35;
    const isSingle = snapshots.length === 1;

    return {
      animation: snapshots.length <= 200,
      grid: { left: 52, right: 20, top: 44, bottom: useSlider ? 66 : 36 },
      tooltip: {
        trigger: "axis",
        backgroundColor: tooltipBg,
        borderColor: tooltipBorder,
        textStyle: { color: textColor, fontSize: 12 },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [params];
          const first = list[0] as { dataIndex?: number } | undefined;
          const idx = first?.dataIndex;
          if (typeof idx !== "number" || idx < 0 || idx >= snapshots.length) {
            return "";
          }
          return buildCornerTooltipHtml(snapshots[idx]!);
        },
      },
      legend: {
        top: 4,
        textStyle: { color: textColor },
        data: ["Cornering Opponents", "Being Cornered"],
      },
      xAxis: {
        type: "category",
        data: xLabels,
        axisLabel: { color: textColor },
        axisLine: { lineStyle: { color: splitLineColor } },
      },
      yAxis: {
        type: "value",
        min: yBounds.min,
        max: yBounds.max,
        axisLabel: { color: textColor, formatter: "{value}s" },
        splitLine: { lineStyle: { color: splitLineColor } },
      },
      dataZoom: useSlider
        ? [
            { type: "inside", start: 0, end: 100 },
            { type: "slider", height: 20, bottom: 10, start: 0, end: 100 },
          ]
        : [{ type: "inside", start: 0, end: 100 }],
      series: [
        {
          name: "Cornering Opponents",
          type: "line",
          data: snapshots.map((s) => s.cornerTimeSec),
          showSymbol: isSingle || snapshots.length <= 40,
          symbolSize: isSingle ? 9 : 6,
          lineStyle: { width: 2.5, color: winColor },
          itemStyle: { color: winColor },
        },
        {
          name: "Being Cornered",
          type: "line",
          data: snapshots.map((s) => s.corneredTimeSec),
          showSymbol: isSingle || snapshots.length <= 40,
          symbolSize: isSingle ? 9 : 6,
          lineStyle: { width: 2.5, color: lossColor },
          itemStyle: { color: lossColor },
        },
      ],
    };
  }, [isDark, snapshots]);

  const subtitleText =
    latest !== null
      ? `Rolling 100-match Buckler average across Ranked, Casual, Hub, and Custom · ${snapshots.length} snapshot${snapshots.length === 1 ? "" : "s"} · Latest ${formatUnixDateTime(latest.capturedAt)}`
      : "Rolling 100-match Buckler average across Ranked, Casual, Hub, and Custom (ignores Character and Opponent Control filters).";

  const modeMixSummary = latest ? formatModeMixDeltaSummary(latest.deltas) : null;

  return (
    <section id="corner-pressure" ref={panelRef} aria-label="Corner Pressure" className="panel">
      <div className="panel-header">
        <div>
          <div className="corner-title-row">
            <h2 ref={headingRef} tabIndex={-1}>
              Corner Pressure
            </h2>
            <span className="scope-badge">Profile-wide · Last 100 matches (all modes)</span>
          </div>
          <p className="panel-subtitle tabular-nums">{subtitleText}</p>
        </div>
      </div>

      {!initialLoaded && loading ? (
        <div className="empty-state">Loading corner pressure history…</div>
      ) : snapshots.length === 0 || latest === null ? (
        <div className="empty-state">Sync Buckler once to start tracking Corner Pressure.</div>
      ) : (
        <>
          <div className="corner-summary-pills" role="list" aria-label="Latest corner summary">
            <div className="corner-pill" role="listitem">
              <span className="corner-pill-label">Cornering Opponents</span>
              <span className="corner-pill-value tabular-nums">
                {formatSeconds(latest.cornerTimeSec)}
              </span>
              {latest.deltas.cornerTimeDelta !== null && (
                <span
                  className={`corner-pill-sub tabular-nums ${deltaTone(latest.deltas.cornerTimeDelta)}`}
                >
                  {formatSignedSeconds(latest.deltas.cornerTimeDelta)} vs prior
                </span>
              )}
            </div>

            <div className="corner-pill" role="listitem">
              <span className="corner-pill-label">Being Cornered</span>
              <span className="corner-pill-value tabular-nums">
                {formatSeconds(latest.corneredTimeSec)}
              </span>
              {latest.deltas.corneredTimeDelta !== null && (
                <span
                  className={`corner-pill-sub tabular-nums ${deltaTone(latest.deltas.corneredTimeDelta, true)}`}
                >
                  {formatSignedSeconds(latest.deltas.corneredTimeDelta)} vs prior
                </span>
              )}
            </div>

            <div className="corner-pill" role="listitem">
              <span className="corner-pill-label">Net Diff</span>
              <span className={`corner-pill-value tabular-nums ${deltaTone(latest.cornerDiffSec)}`}>
                {formatSignedSeconds(latest.cornerDiffSec)}
              </span>
              <span className="corner-pill-sub">Cornering − Cornered</span>
            </div>

            <div className="corner-pill" role="listitem">
              <span className="corner-pill-label">Corner Share</span>
              <span className="corner-pill-value tabular-nums">
                {formatPct(latest.cornerSharePct)}
              </span>
              <span className="corner-pill-sub">Of total corner time</span>
            </div>

            <div className="corner-pill" role="listitem">
              <span className="corner-pill-label">vs. Previous</span>
              {latest.deltas.cornerDiffDelta !== null ? (
                <>
                  <span
                    className={`corner-pill-value tabular-nums ${deltaTone(latest.deltas.cornerDiffDelta)}`}
                  >
                    {formatSignedSeconds(latest.deltas.cornerDiffDelta)} net
                  </span>
                  <span className="corner-pill-sub tabular-nums">
                    {modeMixSummary ?? "Prior snapshot"}
                  </span>
                </>
              ) : (
                <>
                  <span className="corner-pill-value tone-muted">Baseline</span>
                  <span className="corner-pill-sub">1st captured snapshot</span>
                </>
              )}
            </div>
          </div>

          <EChart
            option={chartOption}
            height={290}
            ariaLabel={`Corner pressure trend chart across ${snapshots.length} snapshot${snapshots.length === 1 ? "" : "s"}: latest cornering ${formatSeconds(latest.cornerTimeSec)}, being cornered ${formatSeconds(latest.corneredTimeSec)}, net diff ${formatSignedSeconds(latest.cornerDiffSec)}`}
          />

          {snapshots.length === 1 && (
            <p className="corner-single-note">
              1 snapshot captured — trend line appears after your next played session.
            </p>
          )}
        </>
      )}
    </section>
  );
}
