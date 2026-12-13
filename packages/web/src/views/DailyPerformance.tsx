import { useId, useMemo, useState } from "react";
import type { DailyPerformanceResult, DailyPerformanceRow } from "@sf6-stats/shared/daily";
import type { EChartsCoreOption } from "echarts/core";
import {
  computeRollingAverage,
  formatShortLocalDate,
  formatSignedDecimal,
  formatWeekdayLocalDate,
  resolveDailyNetValue,
  sortDailyRows,
  type DailyChartMode,
  type DailyTableSortKey,
} from "../analytics/dailyPerformanceView";
import { escapeHtml, formatPct, formatSigned } from "../analytics/math";
import { EChart, usePrefersDarkMode } from "../components/EChart";
import type { SortDirection } from "../types";

export interface DailyPerformanceProps {
  data: DailyPerformanceResult;
  loading: boolean;
  initialLoaded: boolean;
  selectedDay?: string | null;
  onSelectDay?: (date: string) => void;
}

const DEFAULT_VISIBLE_DAYS = 14;

function buildDailyTooltipHtml(
  day: DailyPerformanceRow,
  isToday: boolean,
  isLpOnly: boolean,
): string {
  const header = `${escapeHtml(formatWeekdayLocalDate(day.date))} (${escapeHtml(day.date)})${isToday ? " · Today" : ""}`;
  const record = `${day.wins}W–${day.losses}L${day.draws > 0 ? `–${day.draws}D` : ""} (${formatPct(day.winRatePct)}) · ${day.matches} games`;
  const lines = [`<strong>${header}</strong>`, `Record: ${escapeHtml(record)}`];

  if (!isLpOnly && day.mrMatches > 0) {
    const netText = day.netMr !== null ? `${formatSigned(day.netMr)} MR` : "Pending";
    const perGame =
      day.netMrPerGame !== null ? ` (${formatSignedDecimal(day.netMrPerGame)}/game)` : "";
    lines.push(`Net MR: <strong>${escapeHtml(netText)}</strong>${escapeHtml(perGame)}`);
    if (day.startMr !== null && day.endMr !== null) {
      lines.push(`MR Range: ${day.startMr} → ${day.endMr}`);
    } else if (day.hasPhaseBoundary) {
      lines.push("MR Range: Phase reset boundary");
    } else if (day.hasMultiChar) {
      lines.push("MR Range: Multiple characters");
    }
  } else if (day.lpMatches > 0) {
    const lpText = day.netLp !== null ? `${formatSigned(day.netLp)} LP` : "Pending";
    lines.push(`Net LP: <strong>${escapeHtml(lpText)}</strong>`);
    if (day.startLp !== null && day.endLp !== null) {
      lines.push(`LP Range: ${day.startLp.toLocaleString()} → ${day.endLp.toLocaleString()}`);
    }
  }

  if (day.eloEdgePct !== null && day.expectedWinRatePct !== null) {
    lines.push(
      `Elo Edge: <strong>${escapeHtml(formatSignedDecimal(day.eloEdgePct, "%"))}</strong> (vs ${day.expectedWinRatePct.toFixed(1)}% exp)`,
    );
  }
  if (day.performanceRating !== null && day.avgOppMr !== null) {
    lines.push(
      `Perf Rating: <strong>${day.performanceRating}</strong> (vs ${day.avgOppMr} avg opp${day.isLowSample ? ", n<5" : ""})`,
    );
  }
  if (day.unsettledMrMatches > 0) {
    lines.push(`Pending settlement: ${day.unsettledMrMatches} match(es)`);
  }

  return lines.join("<br/>");
}

interface DailyColumnDef {
  id: string;
  label: string;
  sortKey: DailyTableSortKey;
  align: "left" | "right";
  className?: string;
}

export function DailyPerformance({
  data,
  loading,
  initialLoaded,
  selectedDay = null,
  onSelectDay,
}: DailyPerformanceProps) {
  const [chartMode, setChartMode] = useState<DailyChartMode>("net");
  const [showRollingAvg, setShowRollingAvg] = useState(true);
  const [sortKey, setSortKey] = useState<DailyTableSortKey>("date");
  const [sortDirection, setSortDirection] = useState<SortDirection>("descending");
  const [showAllDays, setShowAllDays] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");

  const rollingAvgId = useId();
  const captionId = useId();
  const isDark = usePrefersDarkMode();

  const { days, summary, todayDate, timeZone } = data;
  const isLpOnly = useMemo(
    () => days.length > 0 && days.every((d) => d.mrMatches === 0 && d.lpMatches > 0),
    [days],
  );
  const hasEloData = useMemo(() => days.some((d) => d.eloEligibleMatches > 0), [days]);
  const activeMode: DailyChartMode = !hasEloData && chartMode !== "net" ? "net" : chartMode;

  const sortedRows = useMemo(
    () => sortDailyRows(days, sortKey, sortDirection, isLpOnly),
    [days, sortKey, sortDirection, isLpOnly],
  );

  const visibleRows = showAllDays ? sortedRows : sortedRows.slice(0, DEFAULT_VISIBLE_DAYS);

  const columns = useMemo<DailyColumnDef[]>(() => {
    const netLabel = isLpOnly ? "Net LP" : "Net MR";
    const cols: DailyColumnDef[] = [
      { id: "date", label: "Date", sortKey: "date", align: "left", className: "daily-date-col" },
      { id: "matches", label: "Games", sortKey: "matches", align: "right" },
      { id: "record", label: "Record", sortKey: "winRatePct", align: "right" },
      { id: "net", label: netLabel, sortKey: "netMr", align: "right" },
    ];
    if (!isLpOnly) {
      cols.push(
        { id: "perGame", label: "MR / Game", sortKey: "netMrPerGame", align: "right" },
        { id: "eloEdge", label: "Elo Edge", sortKey: "eloEdgePct", align: "right" },
        { id: "perfRating", label: "Perf Rating", sortKey: "performanceRating", align: "right" },
      );
    }
    return cols;
  }, [isLpOnly]);

  const chartOption = useMemo<EChartsCoreOption>(() => {
    const textColor = isDark ? "#cbd5e1" : "#334155";
    const splitLineColor = isDark ? "rgba(148, 163, 184, 0.14)" : "rgba(15, 23, 42, 0.08)";
    const tooltipBg = isDark ? "#0f172a" : "#ffffff";
    const tooltipBorder = isDark ? "#334155" : "#cbd5e1";
    const winColor = isDark ? "#4ade80" : "#15803d";
    const lossColor = isDark ? "#f87171" : "#b91c1c";
    const neutralColor = isDark ? "#64748b" : "#94a3b8";

    const xLabels = days.map((d) => formatShortLocalDate(d.date));
    const useSlider = days.length > 35;
    const gridBottom = useSlider ? 66 : 36;

    const baseTooltip = {
      trigger: "axis" as const,
      axisPointer: { type: activeMode === "pr" ? ("cross" as const) : ("shadow" as const) },
      backgroundColor: tooltipBg,
      borderColor: tooltipBorder,
      textStyle: { color: textColor },
      formatter: (params: unknown) => {
        const list = Array.isArray(params) ? params : [params];
        const first = list[0] as { dataIndex?: number } | undefined;
        const idx = first?.dataIndex;
        if (typeof idx !== "number" || idx < 0 || idx >= days.length) {
          return "";
        }
        const day = days[idx]!;
        return buildDailyTooltipHtml(day, day.date === todayDate, isLpOnly);
      },
    };

    const dataZoom = useSlider
      ? [
          { type: "inside", start: 0, end: 100 },
          { type: "slider", height: 20, bottom: 10, start: 0, end: 100 },
        ]
      : [{ type: "inside", start: 0, end: 100 }];

    if (activeMode === "net") {
      const netValues = days.map((d) => resolveDailyNetValue(d, isLpOnly));
      const rollingValues = showRollingAvg ? computeRollingAverage(netValues, 7) : [];
      const netSeriesName = isLpOnly ? "Daily Net LP" : "Daily Net MR";

      return {
        animation: false,
        grid: { left: 54, right: 20, top: 44, bottom: gridBottom },
        tooltip: baseTooltip,
        legend: {
          top: 4,
          textStyle: { color: textColor },
          data: showRollingAvg && days.length >= 2 ? [netSeriesName, "7-Day Avg"] : [netSeriesName],
        },
        xAxis: {
          type: "category",
          data: xLabels,
          axisLabel: { color: textColor },
          axisLine: { lineStyle: { color: splitLineColor } },
        },
        yAxis: {
          type: "value",
          axisLabel: { color: textColor },
          splitLine: { lineStyle: { color: splitLineColor } },
        },
        dataZoom,
        series: [
          {
            name: netSeriesName,
            type: "bar",
            barMaxWidth: 32,
            data: netValues.map((val, idx) => {
              const isSelected = selectedDay !== null && days[idx]?.date === selectedDay;
              const color =
                val === null || val === 0 ? neutralColor : val > 0 ? winColor : lossColor;
              return {
                value: val,
                itemStyle: {
                  color,
                  borderRadius: val !== null && val >= 0 ? [3, 3, 0, 0] : [0, 0, 3, 3],
                  ...(isSelected ? { borderColor: "#f59e0b", borderWidth: 2 } : {}),
                },
              };
            }),
            markLine: {
              silent: true,
              symbol: "none",
              data: [
                {
                  yAxis: 0,
                  lineStyle: { color: neutralColor, type: "dashed", width: 1 },
                  label: { show: false },
                },
              ],
            },
          },
          ...(showRollingAvg && days.length >= 2
            ? [
                {
                  name: "7-Day Avg",
                  type: "line",
                  data: rollingValues,
                  showSymbol: false,
                  connectNulls: true,
                  smooth: 0.2,
                  lineStyle: { width: 2, color: "#f97316" },
                  itemStyle: { color: "#f97316" },
                },
              ]
            : []),
        ],
      };
    }

    if (activeMode === "edge") {
      return {
        animation: false,
        grid: { left: 54, right: 20, top: 44, bottom: gridBottom },
        tooltip: baseTooltip,
        legend: {
          top: 4,
          textStyle: { color: textColor },
          data: ["Elo Edge (%)"],
        },
        xAxis: {
          type: "category",
          data: xLabels,
          axisLabel: { color: textColor },
          axisLine: { lineStyle: { color: splitLineColor } },
        },
        yAxis: {
          type: "value",
          axisLabel: { color: textColor, formatter: "{value}%" },
          splitLine: { lineStyle: { color: splitLineColor } },
        },
        dataZoom,
        series: [
          {
            name: "Elo Edge (%)",
            type: "bar",
            barMaxWidth: 32,
            data: days.map((d) => {
              const val = d.eloEdgePct;
              const isSelected = selectedDay !== null && d.date === selectedDay;
              const color =
                val === null || val === 0 ? neutralColor : val > 0 ? winColor : lossColor;
              return {
                value: val,
                itemStyle: {
                  color,
                  borderRadius: val !== null && val >= 0 ? [3, 3, 0, 0] : [0, 0, 3, 3],
                  ...(isSelected ? { borderColor: "#f59e0b", borderWidth: 2 } : {}),
                },
              };
            }),
            markLine: {
              silent: true,
              symbol: "none",
              data: [
                {
                  yAxis: 0,
                  lineStyle: { color: neutralColor, type: "dashed", width: 1 },
                  label: { show: false },
                },
              ],
            },
          },
        ],
      };
    }

    // "pr" mode: Daily Performance Rating vs Avg Opp MR & Closing MR
    return {
      animation: false,
      grid: { left: 54, right: 20, top: 44, bottom: gridBottom },
      tooltip: baseTooltip,
      legend: {
        top: 4,
        textStyle: { color: textColor },
        data: ["Perf Rating", "Avg Opp MR", "Closing MR"],
      },
      xAxis: {
        type: "category",
        data: xLabels,
        axisLabel: { color: textColor },
        axisLine: { lineStyle: { color: splitLineColor } },
      },
      yAxis: {
        type: "value",
        scale: true,
        axisLabel: { color: textColor },
        splitLine: { lineStyle: { color: splitLineColor } },
      },
      dataZoom,
      series: [
        {
          name: "Perf Rating",
          type: "line",
          connectNulls: false,
          symbolSize: 7,
          lineStyle: { width: 2.5, color: "#3b82f6" },
          itemStyle: { color: "#3b82f6" },
          data: days.map((d) => {
            const isSelected = selectedDay !== null && d.date === selectedDay;
            return {
              value: d.performanceRating,
              symbol: d.isLowSample ? "emptyCircle" : "circle",
              symbolSize: isSelected ? 10 : d.isLowSample ? 6 : 8,
              ...(isSelected
                ? { itemStyle: { color: "#f59e0b", borderColor: "#f59e0b", borderWidth: 2 } }
                : {}),
            };
          }),
        },
        {
          name: "Avg Opp MR",
          type: "line",
          connectNulls: false,
          showSymbol: false,
          lineStyle: { width: 1.5, type: "dashed", color: neutralColor },
          itemStyle: { color: neutralColor },
          data: days.map((d) => d.avgOppMr),
        },
        {
          name: "Closing MR",
          type: "line",
          connectNulls: false,
          showSymbol: false,
          lineStyle: { width: 1.75, color: winColor },
          itemStyle: { color: winColor },
          data: days.map((d) => d.endMr),
        },
      ],
    };
  }, [activeMode, days, isDark, isLpOnly, selectedDay, showRollingAvg, todayDate]);

  const handleSortClick = (colKey: DailyTableSortKey, label: string) => {
    const nextDir: SortDirection =
      sortKey === colKey
        ? sortDirection === "ascending"
          ? "descending"
          : "ascending"
        : "descending";
    setSortKey(colKey);
    setSortDirection(nextDir);
    setStatusMessage(`Sorted daily breakdown by ${label}, ${nextDir}`);
  };

  const subtitleText =
    summary.activeDays > 0
      ? `Local time (${timeZone}) · ${summary.activeDays} active day${summary.activeDays === 1 ? "" : "s"} · ${summary.greenDays} green / ${summary.redDays} red${summary.flatDays > 0 ? ` / ${summary.flatDays} flat` : ""} · Avg ${summary.avgGamesPerDay ?? "—"} games/day${summary.bestGreenStreak >= 2 ? ` · Best streak ${summary.bestGreenStreak}d` : ""}`
      : `Local time (${timeZone}) · Daily Net MR/LP, Elo edge, and implied Elo Performance Rating.`;

  return (
    <section aria-label="Daily Performance" className="panel">
      <div className="panel-header">
        <div>
          <h2>Daily Performance</h2>
          <p className="panel-subtitle tabular-nums">{subtitleText}</p>
        </div>

        <div className="panel-controls">
          <div className="segmented-buttons" role="group" aria-label="Daily Performance Metric">
            <button
              type="button"
              className={activeMode === "net" ? "active" : ""}
              aria-pressed={activeMode === "net"}
              onClick={() => setChartMode("net")}
            >
              {isLpOnly ? "Net LP" : "Net MR"}
            </button>
            {hasEloData && (
              <>
                <button
                  type="button"
                  className={activeMode === "pr" ? "active" : ""}
                  aria-pressed={activeMode === "pr"}
                  onClick={() => setChartMode("pr")}
                >
                  Perf Rating
                </button>
                <button
                  type="button"
                  className={activeMode === "edge" ? "active" : ""}
                  aria-pressed={activeMode === "edge"}
                  onClick={() => setChartMode("edge")}
                >
                  Elo Edge
                </button>
              </>
            )}
          </div>

          {activeMode === "net" && days.length >= 2 && (
            <label htmlFor={rollingAvgId} className="checkbox-inline">
              <input
                id={rollingAvgId}
                type="checkbox"
                checked={showRollingAvg}
                onChange={(e) => setShowRollingAvg(e.target.checked)}
              />
              <span>7-day avg</span>
            </label>
          )}
        </div>
      </div>

      <div role="status" className="sr-only">
        {statusMessage}
      </div>

      {!initialLoaded && loading ? (
        <div className="empty-state">Loading daily performance…</div>
      ) : days.length === 0 ? (
        <div className="empty-state">
          No daily matches found for the current filters. Try clearing filters or syncing matches.
        </div>
      ) : (
        <>
          <EChart
            option={chartOption}
            height={320}
            ariaLabel={`Daily performance ${activeMode} chart across ${days.length} active days`}
            onChartClick={
              onSelectDay
                ? (params) => {
                    if (
                      typeof params.dataIndex === "number" &&
                      params.dataIndex >= 0 &&
                      params.dataIndex < days.length
                    ) {
                      const clicked = days[params.dataIndex]!;
                      onSelectDay(clicked.date);
                    }
                  }
                : undefined
            }
          />

          <div tabIndex={0} role="region" aria-labelledby={captionId} className="table-wrapper">
            <table className="matchup-table daily-table">
              <caption id={captionId} className="sr-only">
                Daily Street Fighter 6 Ranked Performance Breakdown
              </caption>
              <thead>
                <tr>
                  {columns.map((col) => {
                    const isSorted = sortKey === col.sortKey;
                    const thClasses = [
                      col.align === "right" ? "num-col" : "",
                      col.className ?? "",
                    ]
                      .filter(Boolean)
                      .join(" ");

                    return (
                      <th
                        key={col.id}
                        scope="col"
                        className={thClasses || undefined}
                        aria-sort={isSorted ? sortDirection : undefined}
                      >
                        <button
                          type="button"
                          className="sort-button"
                          aria-description="Sortable"
                          onClick={() => handleSortClick(col.sortKey, col.label)}
                        >
                          <span>{col.label}</span>
                          <span className="sort-icon" aria-hidden="true" />
                        </button>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row) => {
                  const isToday = row.date === todayDate;
                  const isSelected = selectedDay !== null && row.date === selectedDay;
                  const netVal =
                    !isLpOnly && row.mrMatches > 0
                      ? row.netMr
                      : row.lpMatches > 0
                        ? row.netLp
                        : null;
                  const netTone =
                    netVal === null || netVal === 0
                      ? "tone-muted"
                      : netVal > 0
                        ? "tone-win"
                        : "tone-loss";
                  const edgeTone =
                    row.eloEdgePct === null || row.eloEdgePct === 0
                      ? "tone-muted"
                      : row.eloEdgePct > 0
                        ? "tone-win"
                        : "tone-loss";

                  let netMain = "—";
                  let netSub = "";
                  if (!isLpOnly && row.mrMatches > 0) {
                    netMain = row.netMr !== null ? `${formatSigned(row.netMr)} MR` : "Pending";
                    if (row.startMr !== null && row.endMr !== null) {
                      netSub = `${row.startMr} → ${row.endMr}`;
                    } else if (row.unsettledMrMatches > 0) {
                      netSub = `${row.unsettledMrMatches} pending`;
                    }
                  } else if (row.lpMatches > 0) {
                    netMain = row.netLp !== null ? `${formatSigned(row.netLp)} LP` : "Pending";
                    if (row.startLp !== null && row.endLp !== null) {
                      netSub = `${row.startLp.toLocaleString()} → ${row.endLp.toLocaleString()}`;
                    }
                  }

                  return (
                    <tr key={row.date} className={isSelected ? "daily-row-selected" : undefined}>
                      <th scope="row" className="opp-cell daily-date-cell">
                        <div className="rival-cell-top">
                          {onSelectDay ? (
                            <button
                              type="button"
                              className="rival-link-btn"
                              aria-pressed={isSelected}
                              onClick={() => {
                                onSelectDay(row.date);
                                setStatusMessage(
                                  isSelected
                                    ? `Cleared pinned day ${row.date}`
                                    : `Pinned match history to ${row.date}`,
                                );
                              }}
                            >
                              {formatWeekdayLocalDate(row.date)}
                            </button>
                          ) : (
                            <span>{formatWeekdayLocalDate(row.date)}</span>
                          )}
                          {isToday && <span className="daily-badge daily-badge-today">Today</span>}
                          {row.hasPhaseBoundary && (
                            <span className="daily-badge">Phase Reset</span>
                          )}
                          {row.hasMultiChar && <span className="daily-badge">Multi-Char</span>}
                        </div>
                        <div className="cfn-sub tabular-nums">{row.date}</div>
                      </th>

                      <td className="num-col tabular-nums">{row.matches}</td>

                      <td className="num-col tabular-nums">
                        <div>
                          {row.wins}W–{row.losses}L{row.draws > 0 ? `–${row.draws}D` : ""}
                        </div>
                        <div className="sub-stat">{formatPct(row.winRatePct)}</div>
                      </td>

                      <td className="num-col tabular-nums">
                        <div className={netTone}>{netMain}</div>
                        {netSub && <div className="sub-stat">{netSub}</div>}
                      </td>

                      {!isLpOnly && (
                        <>
                          <td className="num-col tabular-nums">
                            {row.netMrPerGame !== null ? formatSignedDecimal(row.netMrPerGame) : "—"}
                          </td>

                          <td className="num-col tabular-nums">
                            <div className={edgeTone}>
                              {formatSignedDecimal(row.eloEdgePct, "%")}
                            </div>
                            {row.expectedWinRatePct !== null && (
                              <div className="sub-stat">vs {row.expectedWinRatePct.toFixed(1)}% exp</div>
                            )}
                          </td>

                          <td className="num-col tabular-nums">
                            <div>
                              {row.performanceRating !== null ? row.performanceRating : "—"}
                              {row.isLowSample && <span className="sub-stat"> (n&lt;5)</span>}
                            </div>
                            {row.avgOppMr !== null && (
                              <div className="sub-stat">vs {row.avgOppMr} opp</div>
                            )}
                          </td>
                        </>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {sortedRows.length > DEFAULT_VISIBLE_DAYS && (
            <div className="daily-table-footer">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setShowAllDays((prev) => !prev)}
              >
                {showAllDays
                  ? `Show recent ${DEFAULT_VISIBLE_DAYS} days`
                  : `Show all ${sortedRows.length} days`}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
