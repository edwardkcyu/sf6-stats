import { useMemo } from "react";
import type { EChartsCoreOption } from "echarts/core";
import {
  detectFatigueCliff,
  escapeHtml,
  formatPct,
  formatSigned,
  formatSignedFloat,
} from "../analytics/math";
import { EChart, usePrefersDarkMode } from "../components/EChart";
import type { SessionStaminaData, StaminaBucket } from "../types";

export interface SessionStaminaProps {
  data: SessionStaminaData | null;
  loading: boolean;
}

export function SessionStamina({ data, loading }: SessionStaminaProps) {
  const isDark = usePrefersDarkMode();

  const cliff = useMemo(
    () => (data ? detectFatigueCliff(data.buckets, 5, 5) : null),
    [data],
  );

  const option = useMemo<EChartsCoreOption>(() => {
    const textColor = isDark ? "#cbd5e1" : "#334155";
    const splitLineColor = isDark ? "rgba(148, 163, 184, 0.14)" : "rgba(15, 23, 42, 0.08)";
    const tooltipBg = isDark ? "#0f172a" : "#ffffff";
    const tooltipBorder = isDark ? "#334155" : "#cbd5e1";

    const buckets = data?.buckets ?? [];

    return {
      animation: true,
      grid: { top: 44, right: 52, bottom: 32, left: 48 },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        backgroundColor: tooltipBg,
        borderColor: tooltipBorder,
        textStyle: { color: textColor, fontSize: 12 },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [];
          const first = list[0] as { data?: { meta?: StaminaBucket } } | undefined;
          const b = first?.data?.meta;
          if (!b) return "";
          return [
            `<strong>${escapeHtml(b.label)}</strong>`,
            `Win%: <strong>${formatPct(b.winRatePct)}</strong> (${b.wins}W–${b.losses}L · ${b.games}g)`,
            `Avg MR/Game: <strong>${formatSignedFloat(b.avgMrDelta)}</strong> (Net ${formatSigned(b.netMr)} MR)`,
            `Sessions reaching bucket: ${b.sessionsReached}`,
          ].join("<br/>");
        },
      },
      legend: {
        top: 4,
        textStyle: { color: textColor },
        data: ["Win%", "Avg MR / Game"],
      },
      xAxis: {
        type: "category",
        data: buckets.map((b) => b.label),
        axisLabel: { color: textColor },
        axisLine: { lineStyle: { color: splitLineColor } },
      },
      yAxis: [
        {
          type: "value",
          name: "Win%",
          min: 0,
          max: 100,
          axisLabel: { color: textColor, formatter: "{value}%" },
          splitLine: { lineStyle: { color: splitLineColor } },
        },
        {
          type: "value",
          name: "Avg MR",
          axisLabel: { color: textColor },
          splitLine: { show: false },
        },
      ],
      series: [
        {
          name: "Win%",
          type: "bar",
          yAxisIndex: 0,
          barMaxWidth: 44,
          data: buckets.map((b) => {
            const pct = b.winRatePct ?? 0;
            const color =
              b.games === 0
                ? "#64748b"
                : pct >= 50
                  ? "#22c55e"
                  : "#3b82f6";
            return {
              value: pct,
              itemStyle: { color, borderRadius: [4, 4, 0, 0] },
              meta: b,
            };
          }),
          markLine: {
            silent: true,
            symbol: "none",
            lineStyle: { color: "#64748b", type: "dashed", width: 1 },
            label: { formatter: "50%", color: textColor, position: "insideEndTop" },
            data: [{ yAxis: 50 }],
          },
        },
        {
          name: "Avg MR / Game",
          type: "line",
          yAxisIndex: 1,
          symbolSize: 8,
          lineStyle: { width: 2.5, color: "#f97316" },
          itemStyle: { color: "#f97316" },
          data: buckets.map((b) => ({
            value: b.avgMrDelta,
            meta: b,
          })),
        },
      ],
    };
  }, [data, isDark]);

  const tiltDrop =
    data &&
    data.after3Losses.winRatePct !== null &&
    data.baseline.winRatePct !== null
      ? Math.round((data.after3Losses.winRatePct - data.baseline.winRatePct) * 10) / 10
      : null;

  return (
    <section aria-label="Session Stamina and Tilt Guardrail" className="panel">
      <div className="panel-header">
        <div>
          <h2>Session Stamina &amp; Tilt Guardrail</h2>
          <p className="panel-subtitle">
            Win% and Avg MR/Game across session depth (45-min clustering) plus performance after 3
            consecutive losses.
          </p>
        </div>

        {cliff && (
          <div className="insight-callout tone-loss tabular-nums">
            <span>Fatigue Cliff:</span>{" "}
            <strong>
              {cliff.bucketLabel} (−{cliff.dropPct.toFixed(1)} pp vs Games 1–10)
            </strong>
          </div>
        )}
      </div>

      {loading && !data ? (
        <div className="empty-state">Loading session stamina profile…</div>
      ) : !data || data.totalGames === 0 ? (
        <div className="empty-state">No session matches found for the current filters.</div>
      ) : (
        <>
          <div className="stat-grid">
            <article className="kpi-card">
              <div className="kpi-label">Sessions Played</div>
              <div className="kpi-value tabular-nums">{data.totalSessions}</div>
              <div className="kpi-sub tabular-nums">{data.totalGames} total matches</div>
            </article>

            <article className="kpi-card">
              <div className="kpi-label">Avg Session Length</div>
              <div className="kpi-value tabular-nums">
                {data.avgMatchesPerSession !== null ? `${data.avgMatchesPerSession}g` : "—"}
              </div>
              <div className="kpi-sub tabular-nums">
                Longest marathon: {data.longestSessionGames} games
              </div>
            </article>

            <article className="kpi-card">
              <div className="kpi-label">After 3-Loss Streak</div>
              <div
                className={`kpi-value tabular-nums ${
                  tiltDrop !== null && tiltDrop < 0 ? "tone-loss" : ""
                }`}
              >
                {formatPct(data.after3Losses.winRatePct)}
              </div>
              <div className="kpi-sub tabular-nums">
                {data.after3Losses.games > 0
                  ? `${data.after3Losses.wins}W–${data.after3Losses.losses}L (${formatSignedFloat(data.after3Losses.avgMrDelta)} MR/g)`
                  : "No 3-loss streaks in filter"}
              </div>
            </article>
          </div>

          <EChart
            option={option}
            height={310}
            ariaLabel="Dual-axis chart showing Win percentage and average MR delta across session game buckets"
          />

          <div className="tilt-grid">
            <article className="kpi-card">
              <div className="kpi-label">After 3 Consecutive Losses</div>
              <div className="kpi-value tabular-nums">
                {formatPct(data.after3Losses.winRatePct)}
              </div>
              <div className="kpi-sub tabular-nums">
                {data.after3Losses.wins}W–{data.after3Losses.losses}L ({data.after3Losses.games}g)
                · Net {formatSigned(data.after3Losses.netMr)} MR (
                {formatSignedFloat(data.after3Losses.avgMrDelta)} MR/g)
              </div>
            </article>

            <article className="kpi-card">
              <div className="kpi-label">Non-Tilt Baseline</div>
              <div className="kpi-value tabular-nums">{formatPct(data.baseline.winRatePct)}</div>
              <div className="kpi-sub tabular-nums">
                {data.baseline.wins}W–{data.baseline.losses}L ({data.baseline.games}g) · Net{" "}
                {formatSigned(data.baseline.netMr)} MR (
                {formatSignedFloat(data.baseline.avgMrDelta)} MR/g)
              </div>
            </article>
          </div>
        </>
      )}
    </section>
  );
}
