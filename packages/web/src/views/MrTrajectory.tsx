import { useId, useMemo, useState } from "react";
import { MASTER_MR_BANDS, MATCH_RESULT } from "@sf6-stats/shared";
import type { EChartsCoreOption } from "echarts/core";
import {
  computeEmaSeries,
  computeMrYAxisBounds,
  formatCharacterName,
  formatSigned,
  formatUnixDate,
  formatUnixDateTime,
} from "../analytics/math";
import { EChart, usePrefersDarkMode } from "../components/EChart";
import type { MrTrajectoryPoint } from "../types";

export interface MrTrajectoryProps {
  points: readonly MrTrajectoryPoint[];
  loading: boolean;
  dbReady: boolean;
}

type XAxisMode = "match" | "date";

function buildSegmentedValues(
  series: ReadonlyArray<{ phaseId: number; myCharId: string }>,
  pick: (idx: number) => number,
): Array<number | null> {
  const out: Array<number | null> = [];
  for (let i = 0; i < series.length; i += 1) {
    const curr = series[i]!;
    const prev = i > 0 ? series[i - 1]! : null;
    if (prev && (curr.phaseId !== prev.phaseId || curr.myCharId !== prev.myCharId)) {
      out.push(null);
    }
    out.push(pick(i));
  }
  return out;
}

export function MrTrajectory({ points, loading, dbReady }: MrTrajectoryProps) {
  const [xAxisMode, setXAxisMode] = useState<XAxisMode>("match");
  const [showAllMasterBands, setShowAllMasterBands] = useState(false);
  const bandCheckboxId = useId();
  const isDark = usePrefersDarkMode();

  const enriched = useMemo(() => computeEmaSeries(points, 25, 100), [points]);

  const peakMr = useMemo(() => {
    let peak = -Infinity;
    for (const p of enriched) {
      if (p.mr > peak) peak = p.mr;
    }
    return Number.isFinite(peak) ? peak : null;
  }, [enriched]);

  const yBounds = useMemo(
    () =>
      computeMrYAxisBounds(
        enriched.map((p) => p.mr),
        showAllMasterBands,
      ),
    [enriched, showAllMasterBands],
  );

  const option = useMemo<EChartsCoreOption>(() => {
    const textColor = isDark ? "#cbd5e1" : "#334155";
    const splitLineColor = isDark ? "rgba(148, 163, 184, 0.14)" : "rgba(15, 23, 42, 0.08)";
    const tooltipBg = isDark ? "#0f172a" : "#ffffff";
    const tooltipBorder = isDark ? "#334155" : "#cbd5e1";

    // Build parallel display arrays inserting a null gap at phase or character boundaries so
    // lines never draw misleading bridges across 3-month MR resets or independent character ratings.
    const xLabels: string[] = [];
    const pointMeta: Array<(typeof enriched)[number] | null> = [];
    for (let i = 0; i < enriched.length; i += 1) {
      const pt = enriched[i]!;
      const prev = i > 0 ? enriched[i - 1]! : null;
      if (prev && (pt.phaseId !== prev.phaseId || pt.myCharId !== prev.myCharId)) {
        xLabels.push(pt.phaseId !== prev.phaseId ? "Phase Reset" : "Character Switch");
        pointMeta.push(null);
      }
      xLabels.push(xAxisMode === "match" ? `#${pt.matchIndex}` : formatUnixDate(pt.playedAt));
      pointMeta.push(pt);
    }

    const mrValues = buildSegmentedValues(enriched, (i) => enriched[i]!.mr);
    const ema25Values = buildSegmentedValues(enriched, (i) => enriched[i]!.ema25);
    const ema100Values = buildSegmentedValues(enriched, (i) => enriched[i]!.ema100);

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

    const useSlider = enriched.length > 40;

    return {
      animation: enriched.length <= 500,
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
          const oppLabel = `${formatCharacterName(pt.oppCharId)} (${pt.oppControlType})`;
          return [
            `<strong>Match #${pt.matchIndex}</strong> · ${formatUnixDateTime(pt.playedAt)}`,
            `${formatCharacterName(pt.myCharId)} · ${pt.phaseName} (Patch ${pt.patchVersion})`,
            `MR: <strong>${pt.mr}</strong> (${formatSigned(pt.mrDelta)}) · ${resLabel}`,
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
        min: yBounds.min,
        max: yBounds.max,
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
          showSymbol: enriched.length <= 60,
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
  }, [enriched, isDark, peakMr, xAxisMode, yBounds]);

  return (
    <section aria-label="Phase MR Trajectory" className="panel">
      <div className="panel-header">
        <div>
          <h2>Phase MR Trajectory &amp; Milestone Bands</h2>
          <p className="panel-subtitle">
            Chronological Master Rate with intra-phase 25-match &amp; 100-match EMAs and Master
            League tiers.
          </p>
        </div>

        <div className="panel-controls">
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

          <label htmlFor={bandCheckboxId} className="checkbox-inline">
            <input
              id={bandCheckboxId}
              type="checkbox"
              checked={showAllMasterBands}
              onChange={(e) => setShowAllMasterBands(e.target.checked)}
            />
            <span>Show 1500–1800 bands</span>
          </label>
        </div>
      </div>

      {!dbReady && loading ? (
        <div className="empty-state">Loading DuckDB-WASM trajectory from matches.parquet…</div>
      ) : enriched.length === 0 ? (
        <div className="empty-state">
          No Master Rate (MR) matches found for the current filters. Try clearing filters or
          exporting ranked matches via <code>bun run sf6 export</code>.
        </div>
      ) : (
        <EChart
          option={option}
          height={390}
          ariaLabel={`Phase MR trajectory chart across ${enriched.length} matches`}
        />
      )}
    </section>
  );
}
