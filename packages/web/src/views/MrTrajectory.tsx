import { useId, useMemo, useState } from "react";
import { MASTER_MR_BANDS, MATCH_RESULT } from "@sf6-stats/shared/constants";
import type { EChartsCoreOption } from "echarts/core";
import {
  computeEmaSeries,
  computeLpEmaSeries,
  computeLpYAxisBounds,
  computeMrYAxisBounds,
  escapeHtml,
  formatCharacterName,
  formatSigned,
  formatUnixDate,
  formatUnixDateTime,
} from "../analytics/math";
import { EChart, usePrefersDarkMode } from "../components/EChart";
import type { LpTrajectoryPoint, MrTrajectoryPoint } from "../types";

export interface MrTrajectoryProps {
  points: readonly MrTrajectoryPoint[];
  lpPoints: readonly LpTrajectoryPoint[];
  loading: boolean;
  initialLoaded: boolean;
}

type XAxisMode = "match" | "date";
type ChartMetric = "mr" | "lp";

function buildSegmentedValues(
  series: ReadonlyArray<{ phaseId?: number; myCharId: string }>,
  pick: (idx: number) => number,
  splitOnPhase: boolean,
): Array<number | null> {
  const out: Array<number | null> = [];
  for (let i = 0; i < series.length; i += 1) {
    const curr = series[i]!;
    const prev = i > 0 ? series[i - 1]! : null;
    if (
      prev &&
      (curr.myCharId !== prev.myCharId || (splitOnPhase && curr.phaseId !== prev.phaseId))
    ) {
      out.push(null);
    }
    out.push(pick(i));
  }
  return out;
}

export function MrTrajectory({ points, lpPoints, loading, initialLoaded }: MrTrajectoryProps) {
  const [xAxisMode, setXAxisMode] = useState<XAxisMode>("match");
  const [metricChoice, setMetricChoice] = useState<ChartMetric>("mr");
  const [showAllMasterBands, setShowAllMasterBands] = useState(false);
  const bandCheckboxId = useId();
  const isDark = usePrefersDarkMode();

  const hasMr = points.length > 0;
  const hasLp = lpPoints.length > 0;
  const activeMetric: ChartMetric =
    metricChoice === "lp" && hasLp ? "lp" : !hasMr && hasLp ? "lp" : "mr";

  const enrichedMr = useMemo(() => computeEmaSeries(points, 25, 100), [points]);
  const enrichedLp = useMemo(() => computeLpEmaSeries(lpPoints, 25), [lpPoints]);

  const peakMr = useMemo(() => {
    let peak = -Infinity;
    for (const p of enrichedMr) {
      if (p.mr > peak) peak = p.mr;
    }
    return Number.isFinite(peak) ? peak : null;
  }, [enrichedMr]);

  const peakLp = useMemo(() => {
    let peak = -Infinity;
    for (const p of enrichedLp) {
      if (p.lp > peak) peak = p.lp;
    }
    return Number.isFinite(peak) ? peak : null;
  }, [enrichedLp]);

  const mrYBounds = useMemo(
    () =>
      computeMrYAxisBounds(
        enrichedMr.map((p) => p.mr),
        showAllMasterBands,
      ),
    [enrichedMr, showAllMasterBands],
  );

  const lpYBounds = useMemo(
    () => computeLpYAxisBounds(enrichedLp.map((p) => p.lp)),
    [enrichedLp],
  );

  const mrOption = useMemo<EChartsCoreOption>(() => {
    const textColor = isDark ? "#cbd5e1" : "#334155";
    const splitLineColor = isDark ? "rgba(148, 163, 184, 0.14)" : "rgba(15, 23, 42, 0.08)";
    const tooltipBg = isDark ? "#0f172a" : "#ffffff";
    const tooltipBorder = isDark ? "#334155" : "#cbd5e1";

    const xLabels: string[] = [];
    const pointMeta: Array<(typeof enrichedMr)[number] | null> = [];
    for (let i = 0; i < enrichedMr.length; i += 1) {
      const pt = enrichedMr[i]!;
      const prev = i > 0 ? enrichedMr[i - 1]! : null;
      if (prev && (pt.phaseId !== prev.phaseId || pt.myCharId !== prev.myCharId)) {
        xLabels.push(pt.phaseId !== prev.phaseId ? "Phase Reset" : "Character Switch");
        pointMeta.push(null);
      }
      xLabels.push(xAxisMode === "match" ? `#${pt.matchIndex}` : formatUnixDate(pt.playedAt));
      pointMeta.push(pt);
    }

    const mrValues = buildSegmentedValues(enrichedMr, (i) => enrichedMr[i]!.mr, true);
    const ema25Values = buildSegmentedValues(enrichedMr, (i) => enrichedMr[i]!.ema25, true);
    const ema100Values = buildSegmentedValues(enrichedMr, (i) => enrichedMr[i]!.ema100, true);

    const milestoneLines: Array<{
      yAxis: number;
      name: string;
      lineStyle: { color: string; type: "dashed" | "dotted"; width: number };
      label: { formatter: string; color: string; position: "insideEndTop" };
    }> = [
      {
        yAxis: MASTER_MR_BANDS.MASTER,
        name: "Master",
        lineStyle: { color: "#64748b", type: "dashed", width: 1 },
        label: { formatter: "1500 Master", color: textColor, position: "insideEndTop" },
      },
      {
        yAxis: MASTER_MR_BANDS.HIGH_MASTER,
        name: "High Master",
        lineStyle: { color: "#38bdf8", type: "dashed", width: 1 },
        label: { formatter: "1600 High Master", color: textColor, position: "insideEndTop" },
      },
      {
        yAxis: MASTER_MR_BANDS.GRAND_MASTER,
        name: "Grand Master",
        lineStyle: { color: "#a855f7", type: "dashed", width: 1 },
        label: { formatter: "1700 Grand Master", color: textColor, position: "insideEndTop" },
      },
      {
        yAxis: MASTER_MR_BANDS.ULTIMATE_MASTER,
        name: "Ultimate Master",
        lineStyle: { color: "#f59e0b", type: "dashed", width: 1.5 },
        label: { formatter: "1800 Ultimate", color: textColor, position: "insideEndTop" },
      },
    ];

    if (peakMr !== null) {
      milestoneLines.push({
        yAxis: peakMr,
        name: "Peak MR",
        lineStyle: { color: "#22c55e", type: "dotted", width: 1.5 },
        label: { formatter: `Peak ${peakMr}`, color: "#22c55e", position: "insideEndTop" },
      });
    }

    const useSlider = enrichedMr.length > 40;

    return {
      animation: enrichedMr.length <= 500,
      grid: {
        top: 44,
        right: 24,
        bottom: useSlider ? 68 : 36,
        left: 56,
      },
      tooltip: {
        trigger: "axis",
        backgroundColor: tooltipBg,
        borderColor: tooltipBorder,
        textStyle: { color: textColor, fontSize: 12 },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [];
          const first = list[0] as { dataIndex?: number } | undefined;
          const idx = first?.dataIndex ?? -1;
          const pt = idx >= 0 ? pointMeta[idx] : null;
          if (!pt) {
            return "Phase boundary";
          }
          const resLabel =
            pt.result === MATCH_RESULT.WIN
              ? "WIN"
              : pt.result === MATCH_RESULT.LOSS
                ? "LOSS"
                : "DRAW";
          const myChar = escapeHtml(formatCharacterName(pt.myCharId));
          const phaseName = escapeHtml(pt.phaseName);
          const patchVersion = escapeHtml(pt.patchVersion);
          const oppLabel = `${escapeHtml(formatCharacterName(pt.oppCharId))} (${escapeHtml(pt.oppControlType)})`;
          return [
            `<strong>Match #${pt.matchIndex}</strong> · ${escapeHtml(formatUnixDateTime(pt.playedAt))}`,
            `${myChar} · ${phaseName} (Patch ${patchVersion})`,
            `MR: <strong>${pt.mr}</strong> (${escapeHtml(formatSigned(pt.mrDelta))}) · ${resLabel}`,
            `vs ${oppLabel}${pt.oppMr !== null ? ` · ${pt.oppMr} MR` : ""}`,
            `25-EMA: ${pt.ema25.toFixed(1)} · 100-EMA: ${pt.ema100.toFixed(1)}`,
          ].join("<br/>");
        },
      },
      legend: {
        top: 4,
        textStyle: { color: textColor },
        data: ["Match MR", "25-Match EMA", "100-Match EMA"],
      },
      xAxis: {
        type: "category",
        data: xLabels,
        axisLabel: { color: textColor },
        axisLine: { lineStyle: { color: splitLineColor } },
      },
      yAxis: {
        type: "value",
        min: mrYBounds.min,
        max: mrYBounds.max,
        axisLabel: { color: textColor },
        splitLine: { lineStyle: { color: splitLineColor } },
      },
      dataZoom: useSlider
        ? [
            { type: "inside", start: 0, end: 100 },
            { type: "slider", height: 22, bottom: 10, start: 0, end: 100 },
          ]
        : [{ type: "inside", start: 0, end: 100 }],
      series: [
        {
          name: "Match MR",
          type: "line",
          data: mrValues,
          showSymbol: enrichedMr.length <= 60,
          symbolSize: 5,
          connectNulls: false,
          lineStyle: { width: 2, color: "#3b82f6" },
          itemStyle: { color: "#3b82f6" },
          markLine: {
            silent: true,
            symbol: "none",
            data: milestoneLines,
          },
          markArea: {
            silent: true,
            itemStyle: {
              color: isDark ? "rgba(245, 158, 11, 0.05)" : "rgba(245, 158, 11, 0.07)",
            },
            data: [[{ yAxis: MASTER_MR_BANDS.ULTIMATE_MASTER }, { yAxis: 2500 }]],
          },
        },
        {
          name: "25-Match EMA",
          type: "line",
          data: ema25Values,
          showSymbol: false,
          connectNulls: false,
          smooth: 0.2,
          lineStyle: { width: 2, color: "#f97316" },
          itemStyle: { color: "#f97316" },
        },
        {
          name: "100-Match EMA",
          type: "line",
          data: ema100Values,
          showSymbol: false,
          connectNulls: false,
          smooth: 0.2,
          lineStyle: { width: 2, type: "dashed", color: "#14b8a6" },
          itemStyle: { color: "#14b8a6" },
        },
      ],
    };
  }, [enrichedMr, isDark, mrYBounds, peakMr, xAxisMode]);

  const lpOption = useMemo<EChartsCoreOption>(() => {
    const textColor = isDark ? "#cbd5e1" : "#334155";
    const splitLineColor = isDark ? "rgba(148, 163, 184, 0.14)" : "rgba(15, 23, 42, 0.08)";
    const tooltipBg = isDark ? "#0f172a" : "#ffffff";
    const tooltipBorder = isDark ? "#334155" : "#cbd5e1";

    const xLabels: string[] = [];
    const pointMeta: Array<(typeof enrichedLp)[number] | null> = [];
    for (let i = 0; i < enrichedLp.length; i += 1) {
      const pt = enrichedLp[i]!;
      const prev = i > 0 ? enrichedLp[i - 1]! : null;
      if (prev && pt.myCharId !== prev.myCharId) {
        xLabels.push("Character Switch");
        pointMeta.push(null);
      }
      xLabels.push(xAxisMode === "match" ? `#${pt.matchIndex}` : formatUnixDate(pt.playedAt));
      pointMeta.push(pt);
    }

    const lpValues = buildSegmentedValues(enrichedLp, (i) => enrichedLp[i]!.lp, false);
    const ema25Values = buildSegmentedValues(enrichedLp, (i) => enrichedLp[i]!.ema25, false);
    const useSlider = enrichedLp.length > 40;

    return {
      animation: enrichedLp.length <= 500,
      grid: {
        top: 44,
        right: 24,
        bottom: useSlider ? 68 : 36,
        left: 64,
      },
      tooltip: {
        trigger: "axis",
        backgroundColor: tooltipBg,
        borderColor: tooltipBorder,
        textStyle: { color: textColor, fontSize: 12 },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [];
          const first = list[0] as { dataIndex?: number } | undefined;
          const idx = first?.dataIndex ?? -1;
          const pt = idx >= 0 ? pointMeta[idx] : null;
          if (!pt) {
            return "Character switch";
          }
          const resLabel =
            pt.result === MATCH_RESULT.WIN
              ? "WIN"
              : pt.result === MATCH_RESULT.LOSS
                ? "LOSS"
                : "DRAW";
          const myChar = escapeHtml(formatCharacterName(pt.myCharId));
          const phaseName = escapeHtml(pt.phaseName);
          const patchVersion = escapeHtml(pt.patchVersion);
          const oppLabel = `${escapeHtml(formatCharacterName(pt.oppCharId))} (${escapeHtml(pt.oppControlType)})`;
          return [
            `<strong>Match #${pt.matchIndex}</strong> · ${escapeHtml(formatUnixDateTime(pt.playedAt))}`,
            `${myChar} · ${phaseName} (Patch ${patchVersion})`,
            `LP: <strong>${pt.lp.toLocaleString()}</strong> (${escapeHtml(formatSigned(pt.lpDelta))}) · ${resLabel}`,
            `vs ${oppLabel}${pt.oppLp !== null ? ` · ${pt.oppLp.toLocaleString()} LP` : ""}`,
            `25-EMA: ${pt.ema25.toLocaleString(undefined, { maximumFractionDigits: 1 })}`,
          ].join("<br/>");
        },
      },
      legend: {
        top: 4,
        textStyle: { color: textColor },
        data: ["Match LP", "25-Match EMA"],
      },
      xAxis: {
        type: "category",
        data: xLabels,
        axisLabel: { color: textColor },
        axisLine: { lineStyle: { color: splitLineColor } },
      },
      yAxis: {
        type: "value",
        min: lpYBounds.min,
        max: lpYBounds.max,
        axisLabel: { color: textColor },
        splitLine: { lineStyle: { color: splitLineColor } },
      },
      dataZoom: useSlider
        ? [
            { type: "inside", start: 0, end: 100 },
            { type: "slider", height: 22, bottom: 10, start: 0, end: 100 },
          ]
        : [{ type: "inside", start: 0, end: 100 }],
      series: [
        {
          name: "Match LP",
          type: "line",
          data: lpValues,
          showSymbol: enrichedLp.length <= 60,
          symbolSize: 5,
          connectNulls: false,
          lineStyle: { width: 2, color: "#8b5cf6" },
          itemStyle: { color: "#8b5cf6" },
          ...(peakLp !== null
            ? {
                markLine: {
                  silent: true,
                  symbol: "none",
                  data: [
                    {
                      yAxis: peakLp,
                      name: "Peak LP",
                      lineStyle: { color: "#22c55e", type: "dotted", width: 1.5 },
                      label: {
                        formatter: `Peak ${peakLp.toLocaleString()}`,
                        color: "#22c55e",
                        position: "insideEndTop",
                      },
                    },
                  ],
                },
              }
            : {}),
        },
        {
          name: "25-Match EMA",
          type: "line",
          data: ema25Values,
          showSymbol: false,
          connectNulls: false,
          smooth: 0.2,
          lineStyle: { width: 2, color: "#f97316" },
          itemStyle: { color: "#f97316" },
        },
      ],
    };
  }, [enrichedLp, isDark, lpYBounds, peakLp, xAxisMode]);

  const activeCount = activeMetric === "mr" ? enrichedMr.length : enrichedLp.length;

  return (
    <section aria-label="MR and LP Score Trajectory" className="panel">
      <div className="panel-header">
        <div>
          <h2>MR / LP Score Trajectory</h2>
          <p className="panel-subtitle">
            {activeMetric === "mr"
              ? "Chronological Master Rate with intra-phase 25-match & 100-match EMAs and Master League tiers."
              : "Chronological League Points (LP) with 25-match EMA."}
          </p>
        </div>

        <div className="panel-controls">
          {hasMr && hasLp && (
            <div className="segmented-buttons" role="group" aria-label="Chart Metric">
              <button
                type="button"
                className={activeMetric === "mr" ? "active" : ""}
                aria-pressed={activeMetric === "mr"}
                onClick={() => setMetricChoice("mr")}
              >
                MR
              </button>
              <button
                type="button"
                className={activeMetric === "lp" ? "active" : ""}
                aria-pressed={activeMetric === "lp"}
                onClick={() => setMetricChoice("lp")}
              >
                LP
              </button>
            </div>
          )}

          <div className="segmented-buttons" role="group" aria-label="X-Axis Scale">
            <button
              type="button"
              className={xAxisMode === "match" ? "active" : ""}
              aria-pressed={xAxisMode === "match"}
              onClick={() => setXAxisMode("match")}
            >
              Match #
            </button>
            <button
              type="button"
              className={xAxisMode === "date" ? "active" : ""}
              aria-pressed={xAxisMode === "date"}
              onClick={() => setXAxisMode("date")}
            >
              Date
            </button>
          </div>

          {activeMetric === "mr" && (
            <label htmlFor={bandCheckboxId} className="checkbox-inline">
              <input
                id={bandCheckboxId}
                type="checkbox"
                checked={showAllMasterBands}
                onChange={(e) => setShowAllMasterBands(e.target.checked)}
              />
              <span>Show 1500–1800 bands</span>
            </label>
          )}
        </div>
      </div>

      {!initialLoaded && loading ? (
        <div className="empty-state">Loading score trajectory from Worker API…</div>
      ) : activeCount === 0 ? (
        <div className="empty-state">
          No Master Rate (MR) or League Point (LP) matches found for the current filters. Try
          clearing filters or syncing matches via the Chrome extension.
        </div>
      ) : (
        <EChart
          option={activeMetric === "mr" ? mrOption : lpOption}
          height={390}
          ariaLabel={`${activeMetric.toUpperCase()} score trajectory chart across ${activeCount} matches`}
        />
      )}
    </section>
  );
}
