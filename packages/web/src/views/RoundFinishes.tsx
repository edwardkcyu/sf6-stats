import { useId, useMemo, useState } from "react";
import type { EChartsCoreOption } from "echarts/core";
import { escapeHtml, formatPct } from "../analytics/math";
import { EChart, usePrefersDarkMode } from "../components/EChart";
import type { RoundFinishCategory, RoundFinishesData } from "../types";

export interface RoundFinishesProps {
  data: RoundFinishesData | null;
  loading: boolean;
}

type DisplayMode = "pct" | "count";

export function RoundFinishes({ data, loading }: RoundFinishesProps) {
  const [mode, setMode] = useState<DisplayMode>("pct");
  const isDark = usePrefersDarkMode();
  const captionId = useId();

  const reversedCategories = useMemo(
    () => (data ? [...data.categories].reverse() : []),
    [data],
  );

  const option = useMemo<EChartsCoreOption>(() => {
    const textColor = isDark ? "#cbd5e1" : "#334155";
    const splitLineColor = isDark ? "rgba(148, 163, 184, 0.14)" : "rgba(15, 23, 42, 0.08)";
    const tooltipBg = isDark ? "#0f172a" : "#ffffff";
    const tooltipBorder = isDark ? "#334155" : "#cbd5e1";

    return {
      animation: true,
      grid: { top: 40, right: 28, bottom: 28, left: 120 },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        backgroundColor: tooltipBg,
        borderColor: tooltipBorder,
        textStyle: { color: textColor, fontSize: 12 },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [];
          const first = list[0] as { data?: { meta?: RoundFinishCategory } } | undefined;
          const cat = first?.data?.meta;
          if (!cat) return "";
          return [
            `<strong>${escapeHtml(cat.label)}</strong>`,
            `My Round Wins: <strong>${cat.wonCount}</strong> (${formatPct(cat.wonSharePct)})`,
            `Rounds Lost: <strong>${cat.lostCount}</strong> (${formatPct(cat.lostSharePct)})`,
          ].join("<br/>");
        },
      },
      legend: {
        top: 4,
        textStyle: { color: textColor },
        data: ["My Round Wins", "Rounds Lost"],
      },
      xAxis: {
        type: "value",
        axisLabel: {
          color: textColor,
          formatter: mode === "pct" ? "{value}%" : "{value}",
        },
        splitLine: { lineStyle: { color: splitLineColor } },
      },
      yAxis: {
        type: "category",
        data: reversedCategories.map((c) => c.label),
        axisLabel: { color: textColor },
        axisLine: { lineStyle: { color: splitLineColor } },
      },
      series: [
        {
          name: "My Round Wins",
          type: "bar",
          barMaxWidth: 16,
          itemStyle: { color: "#22c55e", borderRadius: [0, 4, 4, 0] },
          data: reversedCategories.map((c) => ({
            value: mode === "pct" ? (c.wonSharePct ?? 0) : c.wonCount,
            meta: c,
          })),
        },
        {
          name: "Rounds Lost",
          type: "bar",
          barMaxWidth: 16,
          itemStyle: { color: "#ef4444", borderRadius: [0, 4, 4, 0] },
          data: reversedCategories.map((c) => ({
            value: mode === "pct" ? (c.lostSharePct ?? 0) : c.lostCount,
            meta: c,
          })),
        },
      ],
    };
  }, [isDark, mode, reversedCategories]);

  const perfectCat = data?.categories.find((c) => c.id === "p");
  const chipToCount =
    (data?.categories.find((c) => c.id === "chip")?.wonCount ?? 0) +
    (data?.categories.find((c) => c.id === "to")?.wonCount ?? 0);
  const hasRounds = data !== null && data.totalWonRounds + data.totalLostRounds > 0;

  return (
    <section aria-label="Round Finish and Meter Cash-Out Profile" className="panel">
      <div className="panel-header">
        <div>
          <h2>Round Finish &amp; Meter Cash-Out Profile</h2>
          <p className="panel-subtitle">
            Tracks how rounds are closed (SA3/CA, SA1/SA2, OD, Perfect KO, Chip/Burnout, Time Over)
            across {data?.matchesWithFinishes ?? 0} matches.
          </p>
        </div>

        <div className="panel-controls">
          <div className="segmented-buttons" role="group" aria-label="Finish Display Mode">
            <button
              type="button"
              className={mode === "pct" ? "active" : ""}
              aria-pressed={mode === "pct"}
              onClick={() => setMode("pct")}
            >
              % of Rounds
            </button>
            <button
              type="button"
              className={mode === "count" ? "active" : ""}
              aria-pressed={mode === "count"}
              onClick={() => setMode("count")}
            >
              Raw Count
            </button>
          </div>
        </div>
      </div>

      {loading && !data ? (
        <div className="empty-state">Loading round finish profile…</div>
      ) : !hasRounds ? (
        <div className="empty-state">
          No round-finish telemetry found for the current filters.
        </div>
      ) : (
        <>
          <div className="stat-grid">
            <article className="kpi-card">
              <div className="kpi-label">My SA3 / CA Cash-Out</div>
              <div className="kpi-value tabular-nums">{formatPct(data.sa3CaWonRatePct)}</div>
              <div className="kpi-sub tabular-nums">
                {data.sa3Won} SA3 + {data.caWon} CA · Opp: {formatPct(data.sa3CaLostRatePct)} (
                {data.sa3Lost + data.caLost})
              </div>
            </article>

            <article className="kpi-card">
              <div className="kpi-label">Metered Close Rate</div>
              <div className="kpi-value tabular-nums">{formatPct(data.meteredWonRatePct)}</div>
              <div className="kpi-sub tabular-nums">
                OD + SA1/2/3/CA out of {data.totalWonRounds} won rounds
              </div>
            </article>

            <article className="kpi-card">
              <div className="kpi-label">Perfect KOs &amp; Chip/TO</div>
              <div className="kpi-value tabular-nums">
                {perfectCat?.wonCount ?? 0}W / {perfectCat?.lostCount ?? 0}L
              </div>
              <div className="kpi-sub tabular-nums">
                Perfect KOs · {chipToCount} Chip/Time-Over wins
              </div>
            </article>
          </div>

          <EChart
            option={option}
            height={320}
            ariaLabel="Horizontal bar chart of round finish categories comparing won rounds and lost rounds"
          />

          <div tabIndex={0} role="region" aria-labelledby={captionId} className="table-wrapper">
            <table className="matchup-table">
              <caption id={captionId} className="sr-only">
                Round Finish Breakdown by Finish Type
              </caption>
              <thead>
                <tr>
                  <th scope="col">Finish Type</th>
                  <th scope="col" className="num-col">
                    Won Rounds
                  </th>
                  <th scope="col" className="num-col">
                    Won Share
                  </th>
                  <th scope="col" className="num-col">
                    Lost Rounds
                  </th>
                  <th scope="col" className="num-col">
                    Lost Share
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.categories.map((cat) => (
                  <tr key={cat.id}>
                    <th scope="row" className="opp-cell">
                      {cat.label}
                    </th>
                    <td className="num-col tabular-nums">{cat.wonCount}</td>
                    <td className="num-col tabular-nums">{formatPct(cat.wonSharePct)}</td>
                    <td className="num-col tabular-nums">{cat.lostCount}</td>
                    <td className="num-col tabular-nums">{formatPct(cat.lostSharePct)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
