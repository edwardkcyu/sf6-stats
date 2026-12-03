import { useMemo } from "react";
import type { EChartsCoreOption } from "echarts/core";
import { escapeHtml, formatPct, formatSignedFloat } from "../analytics/math";
import { EChart, usePrefersDarkMode } from "../components/EChart";
import type { Ft2AdaptationData, Ft2StageBucket } from "../types";

export interface Ft2AdaptationProps {
  data: Ft2AdaptationData | null;
  loading: boolean;
}

interface StageEntry {
  key: string;
  label: string;
  subtitle: string;
  bucket: Ft2StageBucket;
}

export function Ft2Adaptation({ data, loading }: Ft2AdaptationProps) {
  const isDark = usePrefersDarkMode();

  const stages = useMemo<StageEntry[]>(() => {
    if (!data) {
      return [];
    }
    return [
      { key: "g1", label: "Game 1", subtitle: "Opening download", bucket: data.g1 },
      {
        key: "g2w",
        label: "G2 (after Win)",
        subtitle: "Close out 2–0",
        bucket: data.g2AfterWin,
      },
      {
        key: "g2l",
        label: "G2 (after Loss)",
        subtitle: "Adaptation check",
        bucket: data.g2AfterLoss,
      },
      { key: "g3", label: "Game 3 Clutch", subtitle: "Decider set", bucket: data.g3Clutch },
    ];
  }, [data]);

  const adaptationDelta = useMemo(() => {
    if (!data || data.g1.winRatePct === null || data.g2AfterLoss.winRatePct === null) {
      return null;
    }
    return Math.round((data.g2AfterLoss.winRatePct - data.g1.winRatePct) * 10) / 10;
  }, [data]);

  const totalCompleted = data ? data.completedWins + data.completedLosses : 0;
  const completedSetWinRate =
    data && totalCompleted > 0
      ? Math.round((data.completedWins / totalCompleted) * 1000) / 10
      : null;

  const option = useMemo<EChartsCoreOption>(() => {
    const textColor = isDark ? "#cbd5e1" : "#334155";
    const splitLineColor = isDark ? "rgba(148, 163, 184, 0.14)" : "rgba(15, 23, 42, 0.08)";
    const tooltipBg = isDark ? "#0f172a" : "#ffffff";
    const tooltipBorder = isDark ? "#334155" : "#cbd5e1";

    return {
      animation: true,
      grid: { top: 28, right: 24, bottom: 36, left: 48 },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        backgroundColor: tooltipBg,
        borderColor: tooltipBorder,
        textStyle: { color: textColor, fontSize: 12 },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [];
          const first = list[0] as { data?: { meta?: StageEntry } } | undefined;
          const entry = first?.data?.meta;
          if (!entry) return "";
          const { bucket } = entry;
          return [
            `<strong>${escapeHtml(entry.label)}</strong>`,
            `Win Rate: <strong>${formatPct(bucket.winRatePct)}</strong>`,
            `Record: ${bucket.wins}W–${bucket.losses}L (${bucket.games} games)`,
          ].join("<br/>");
        },
      },
      xAxis: {
        type: "category",
        data: stages.map((s) => s.label),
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
          name: "Win%",
          type: "bar",
          barMaxWidth: 48,
          data: stages.map((s) => {
            const pct = s.bucket.winRatePct ?? 0;
            const color =
              s.bucket.games === 0
                ? "#64748b"
                : pct >= 50
                  ? "#22c55e"
                  : "#ef4444";
            return {
              value: pct,
              itemStyle: { color, borderRadius: [4, 4, 0, 0] },
              meta: s,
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
      ],
    };
  }, [isDark, stages]);

  const hasGames =
    data !== null &&
    (data.g1.games > 0 ||
      data.completedWins +
        data.completedLosses +
        data.oneAndDoneWins +
        data.oneAndDoneLosses +
        data.setDraws >
        0);

  return (
    <section aria-label="FT2 Set Adaptation Curve" className="panel">
      <div className="panel-header">
        <div>
          <h2>FT2 Set Adaptation Curve</h2>
          <p className="panel-subtitle">
            Best-of-3 progression separating completed FT2 sets from one-and-dones and Game 2/3
            adaptation.
          </p>
        </div>
      </div>

      {loading && !data ? (
        <div className="empty-state">Loading FT2 adaptation stats…</div>
      ) : !hasGames ? (
        <div className="empty-state">No FT2 set data found for the current filters.</div>
      ) : (
        <>
          <div className="stat-grid">
            <article className="kpi-card">
              <div className="kpi-label">Completed FT2 Sets</div>
              <div className="kpi-value tabular-nums">{formatPct(completedSetWinRate)}</div>
              <div className="kpi-sub tabular-nums">
                {data.completedWins}W–{data.completedLosses}L ({totalCompleted} sets)
              </div>
            </article>

            <article className="kpi-card">
              <div className="kpi-label">One-and-Dones</div>
              <div className="kpi-value tabular-nums">
                {data.oneAndDoneWins}W–{data.oneAndDoneLosses}L
              </div>
              <div className="kpi-sub tabular-nums">
                {data.oneAndDoneWins + data.oneAndDoneLosses} single-game sets
                {data.setDraws > 0 ? ` · ${data.setDraws} draws` : ""}
              </div>
            </article>

            <article className="kpi-card">
              <div className="kpi-label">G2 Adaptation vs G1</div>
              <div
                className={`kpi-value tabular-nums ${
                  adaptationDelta === null || adaptationDelta === 0
                    ? ""
                    : adaptationDelta > 0
                      ? "tone-win"
                      : "tone-loss"
                }`}
              >
                {adaptationDelta !== null ? `${formatSignedFloat(adaptationDelta)} pp` : "—"}
              </div>
              <div className="kpi-sub">
                G2 (after Loss) {formatPct(data.g2AfterLoss.winRatePct)} vs G1{" "}
                {formatPct(data.g1.winRatePct)}
              </div>
            </article>
          </div>

          <EChart
            option={option}
            height={300}
            ariaLabel="Bar chart of FT2 adaptation win percentages across Game 1, Game 2 after Win, Game 2 after Loss, and Game 3 Clutch"
          />

          <div className="stat-grid">
            {stages.map((stage) => (
              <article key={stage.key} className="kpi-card">
                <div className="kpi-label">{stage.label}</div>
                <div className="kpi-value tabular-nums">{formatPct(stage.bucket.winRatePct)}</div>
                <div className="kpi-sub tabular-nums">
                  {stage.bucket.wins}W–{stage.bucket.losses}L ({stage.bucket.games}g) ·{" "}
                  {stage.subtitle}
                </div>
              </article>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
