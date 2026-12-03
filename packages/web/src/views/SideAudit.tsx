import { useMemo } from "react";
import type { EChartsCoreOption } from "echarts/core";
import { formatPct, formatSigned, formatSignedFloat } from "../analytics/math";
import { EChart, usePrefersDarkMode } from "../components/EChart";
import type { SideAuditData } from "../types";

export interface SideAuditProps {
  data: SideAuditData | null;
  loading: boolean;
}

export function SideAudit({ data, loading }: SideAuditProps) {
  const isDark = usePrefersDarkMode();

  const option = useMemo<EChartsCoreOption>(() => {
    const textColor = isDark ? "#cbd5e1" : "#334155";
    const splitLineColor = isDark ? "rgba(148, 163, 184, 0.14)" : "rgba(15, 23, 42, 0.08)";
    const tooltipBg = isDark ? "#0f172a" : "#ffffff";
    const tooltipBorder = isDark ? "#334155" : "#cbd5e1";

    const s1 = data?.side1;
    const s2 = data?.side2;

    return {
      animation: true,
      grid: { top: 40, right: 24, bottom: 32, left: 48 },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        backgroundColor: tooltipBg,
        borderColor: tooltipBorder,
        textStyle: { color: textColor, fontSize: 12 },
        valueFormatter: (val: unknown) => (typeof val === "number" ? `${val.toFixed(1)}%` : "—"),
      },
      legend: {
        top: 4,
        textStyle: { color: textColor },
        data: ["1P (Left)", "2P (Right)"],
      },
      xAxis: {
        type: "category",
        data: ["Match Win%", "Round Win%", "SA3/CA Cash-Out%"],
        axisLabel: { color: textColor },
        axisLine: { lineStyle: { color: splitLineColor } },
      },
      yAxis: {
        type: "value",
        min: 0,
        max: 100,
        axisLabel: { color: textColor, formatter: "{value}%" },
        splitLine: { lineStyle: { color: splitLineColor } },
      },
      series: [
        {
          name: "1P (Left)",
          type: "bar",
          barMaxWidth: 36,
          itemStyle: { color: "#3b82f6", borderRadius: [4, 4, 0, 0] },
          data: [
            s1?.winRatePct ?? 0,
            s1?.roundWinRatePct ?? 0,
            s1?.sa3CaRatePct ?? 0,
          ],
        },
        {
          name: "2P (Right)",
          type: "bar",
          barMaxWidth: 36,
          itemStyle: { color: "#f97316", borderRadius: [4, 4, 0, 0] },
          data: [
            s2?.winRatePct ?? 0,
            s2?.roundWinRatePct ?? 0,
            s2?.sa3CaRatePct ?? 0,
          ],
        },
      ],
    };
  }, [data, isDark]);

  const totalAssigned = (data?.side1.games ?? 0) + (data?.side2.games ?? 0);

  return (
    <section aria-label="1P vs 2P Execution Audit" className="panel">
      <div className="panel-header">
        <div>
          <h2>1P (Left) vs. 2P (Right) Execution Audit</h2>
          <p className="panel-subtitle">
            Directional execution check comparing P1 vs P2 match win%, round win%, and SA3/CA
            cash-out rate.
          </p>
        </div>

        {data?.winRateGapPct !== null && data?.winRateGapPct !== undefined && (
          <div className="insight-callout tabular-nums">
            <span>1P − 2P Gap:</span>{" "}
            <strong>{formatSignedFloat(data.winRateGapPct)} pp</strong>
          </div>
        )}
      </div>

      {loading && !data ? (
        <div className="empty-state">Loading 1P vs 2P execution audit…</div>
      ) : totalAssigned === 0 ? (
        <div className="empty-state">No side-assigned matches found for the current filters.</div>
      ) : (
        <>
          <div className="side-compare-grid">
            {[
              { label: "1P (Left Side)", stats: data!.side1 },
              { label: "2P (Right Side)", stats: data!.side2 },
            ].map(({ label, stats }) => (
              <article key={label} className="kpi-card">
                <div className="kpi-label">{label}</div>
                <div className="kpi-value tabular-nums">{formatPct(stats.winRatePct)}</div>
                <div className="kpi-sub tabular-nums">
                  {stats.wins}W–{stats.losses}L
                  {stats.draws > 0 ? `–${stats.draws}D` : ""} ({stats.games} games) · Net{" "}
                  <span
                    className={
                      stats.netMr > 0 ? "tone-win" : stats.netMr < 0 ? "tone-loss" : ""
                    }
                  >
                    {formatSigned(stats.netMr)} MR
                  </span>
                </div>
                <div className="kpi-sub tabular-nums">
                  Rounds: {stats.roundsWon}–{stats.roundsLost} (
                  {formatPct(stats.roundWinRatePct)}) · SA3/CA: {stats.sa3CaFinishes} (
                  {formatPct(stats.sa3CaRatePct)})
                </div>
              </article>
            ))}
          </div>

          <EChart
            option={option}
            height={300}
            ariaLabel="Grouped bar chart comparing 1P Left and 2P Right match win rate, round win rate, and SA3/CA cash-out rate"
          />

          {data!.unknownSideGames > 0 && (
            <p className="panel-subtitle tabular-nums">
              Note: {data!.unknownSideGames} manual/legacy matches have no assigned side.
            </p>
          )}
        </>
      )}
    </section>
  );
}
