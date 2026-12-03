import { useId, useMemo, useState } from "react";
import type { EChartsCoreOption } from "echarts/core";
import {
  filterMatchupRows,
  formatCharacterName,
  formatPct,
  formatSigned,
  sortMatchupRows,
} from "../analytics/math";
import { EChart, usePrefersDarkMode } from "../components/EChart";
import type { MatchupRow, MatchupSortKey, SortDirection } from "../types";

export interface MatchupMatrixProps {
  rows: readonly MatchupRow[];
  loading: boolean;
}

const COLUMNS: ReadonlyArray<{
  key: MatchupSortKey;
  label: string;
  align: "left" | "right";
}> = [
  { key: "oppCharId", label: "Opponent", align: "left" },
  { key: "oppControlType", label: "Control", align: "left" },
  { key: "games", label: "Games", align: "right" },
  { key: "winRatePct", label: "Match Win%", align: "right" },
  { key: "setWinRatePct", label: "FT2 Sets", align: "right" },
  { key: "netMr", label: "Net MR", align: "right" },
  { key: "eloEdgePct", label: "Elo Edge", align: "right" },
];

export function MatchupMatrix({ rows, loading }: MatchupMatrixProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [minGames, setMinGames] = useState(1);
  const [sortKey, setSortKey] = useState<MatchupSortKey>("games");
  const [sortDirection, setSortDirection] = useState<SortDirection>("descending");
  const [statusMessage, setStatusMessage] = useState("");

  const searchInputId = useId();
  const minGamesId = useId();
  const captionId = useId();
  const isDark = usePrefersDarkMode();

  const filteredRows = useMemo(
    () => filterMatchupRows(rows, searchQuery, minGames),
    [rows, searchQuery, minGames],
  );

  const sortedRows = useMemo(
    () => sortMatchupRows(filteredRows, sortKey, sortDirection),
    [filteredRows, sortKey, sortDirection],
  );

  const handleSort = (key: MatchupSortKey, label: string) => {
    const nextDirection: SortDirection =
      sortKey === key
        ? sortDirection === "ascending"
          ? "descending"
          : "ascending"
        : key === "oppCharId" || key === "oppControlType"
          ? "ascending"
          : "descending";

    setSortKey(key);
    setSortDirection(nextDirection);
    setStatusMessage(`Sorted by ${label}, ${nextDirection}, ${sortedRows.length} rows`);
  };

  const chartOption = useMemo<EChartsCoreOption>(() => {
    const textColor = isDark ? "#cbd5e1" : "#334155";
    const splitLineColor = isDark ? "rgba(148, 163, 184, 0.14)" : "rgba(15, 23, 42, 0.08)";
    const tooltipBg = isDark ? "#0f172a" : "#ffffff";
    const tooltipBorder = isDark ? "#334155" : "#cbd5e1";

    const byMr = [...filteredRows].sort((a, b) => b.netMr - a.netMr || b.games - a.games);
    const gainers = byMr.filter((r) => r.netMr > 0).slice(0, 6);
    const taxes = byMr
      .filter((r) => r.netMr < 0)
      .slice(-6)
      .reverse();
    const combined = [...gainers, ...taxes].sort((a, b) => a.netMr - b.netMr);

    const labels = combined.map(
      (r) => `${formatCharacterName(r.oppCharId)} (${r.oppControlType === "modern" ? "M" : "C"})`,
    );
    const values = combined.map((r) => ({
      value: r.netMr,
      itemStyle: { color: r.netMr >= 0 ? "#22c55e" : "#ef4444" },
      meta: r,
    }));

    return {
      animation: combined.length <= 40,
      grid: { top: 16, right: 28, bottom: 28, left: 130 },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        backgroundColor: tooltipBg,
        borderColor: tooltipBorder,
        textStyle: { color: textColor, fontSize: 12 },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [];
          const first = list[0] as { data?: { meta?: MatchupRow } } | undefined;
          const m = first?.data?.meta;
          if (!m) return "";
          return [
            `<strong>${formatCharacterName(m.oppCharId)} (${m.oppControlType})</strong>`,
            `Net MR: <strong>${formatSigned(m.netMr)}</strong>`,
            `Record: ${m.wins}W–${m.losses}L (${formatPct(m.winRatePct)})`,
            `Elo Edge: ${m.eloEdgePct !== null ? `${formatSigned(m.eloEdgePct)}%` : "—"}`,
          ].join("<br/>");
        },
      },
      xAxis: {
        type: "value",
        axisLabel: { color: textColor },
        splitLine: { lineStyle: { color: splitLineColor } },
      },
      yAxis: {
        type: "category",
        data: labels,
        axisLabel: { color: textColor },
        axisLine: { lineStyle: { color: splitLineColor } },
      },
      series: [
        {
          name: "Net MR",
          type: "bar",
          data: values,
          barMaxWidth: 20,
        },
      ],
    };
  }, [filteredRows, isDark]);

  return (
    <section aria-label="Matchup Matrix" className="panel">
      <div className="panel-header">
        <div>
          <h2>Matchup Matrix (Opponent × Classic / Modern)</h2>
          <p className="panel-subtitle">
            Match Win%, FT2 Set Win%, Net MR, and Elo-Adjusted Edge (Actual − Expected Win%).
          </p>
        </div>

        <div className="panel-controls">
          <div className="control-inline">
            <label htmlFor={searchInputId}>Opponent</label>
            <input
              id={searchInputId}
              type="search"
              placeholder="Filter character…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>

          <div className="control-inline">
            <label htmlFor={minGamesId}>Min Games</label>
            <select
              id={minGamesId}
              value={String(minGames)}
              onChange={(e) => setMinGames(Number(e.target.value))}
            >
              <option value="1">All (1+)</option>
              <option value="3">3+ games</option>
              <option value="5">5+ games</option>
              <option value="10">10+ games</option>
            </select>
          </div>
        </div>
      </div>

      {filteredRows.some((r) => r.netMr !== 0) && (
        <div className="chart-subpanel">
          <h3>Top MR Gainers &amp; MR Tax Matchups</h3>
          <EChart
            option={chartOption}
            height={260}
            ariaLabel="Horizontal bar chart of top MR gainers and MR tax matchups"
          />
        </div>
      )}

      <div role="status" className="sr-only">
        {statusMessage}
      </div>

      {loading && rows.length === 0 ? (
        <div className="empty-state">Loading matchup matrix…</div>
      ) : sortedRows.length === 0 ? (
        <div className="empty-state">No matchups match the current filters.</div>
      ) : (
        <div tabIndex={0} role="region" aria-labelledby={captionId} className="table-wrapper">
          <table className="matchup-table">
            <caption id={captionId} className="sr-only">
              Street Fighter 6 Matchup Matrix by Opponent Character and Control Type
            </caption>
            <thead>
              <tr>
                {COLUMNS.map((col) => {
                  const isSorted = sortKey === col.key;
                  return (
                    <th
                      key={col.key}
                      scope="col"
                      className={col.align === "right" ? "num-col" : ""}
                      aria-sort={isSorted ? sortDirection : undefined}
                    >
                      <button
                        type="button"
                        className="sort-button"
                        aria-description="Sortable"
                        onClick={() => handleSort(col.key, col.label)}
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
              {sortedRows.map((row) => {
                const netMrTone =
                  row.netMr > 0 ? "tone-win" : row.netMr < 0 ? "tone-loss" : "tone-muted";
                const edgeTone =
                  row.eloEdgePct === null
                    ? "tone-muted"
                    : row.eloEdgePct > 0
                      ? "tone-win"
                      : row.eloEdgePct < 0
                        ? "tone-loss"
                        : "tone-muted";

                return (
                  <tr key={`${row.oppCharId}:${row.oppControlType}`}>
                    <th scope="row" className="opp-cell">
                      {formatCharacterName(row.oppCharId)}
                    </th>
                    <td>
                      <span className={`control-pill control-${row.oppControlType}`}>
                        {row.oppControlType}
                      </span>
                    </td>
                    <td className="num-col tabular-nums">
                      <strong>{row.games}</strong>{" "}
                      <span className="sub-stat">
                        ({row.wins}–{row.losses}
                        {row.draws > 0 ? `–${row.draws}` : ""})
                      </span>
                    </td>
                    <td className="num-col tabular-nums">{formatPct(row.winRatePct)}</td>
                    <td className="num-col tabular-nums">
                      {row.completedSets > 0 ? (
                        <>
                          <strong>{formatPct(row.setWinRatePct)}</strong>{" "}
                          <span className="sub-stat">
                            ({row.setsWon}–{row.setsLost})
                          </span>
                        </>
                      ) : (
                        <span className="tone-muted">—</span>
                      )}
                    </td>
                    <td className={`num-col tabular-nums ${netMrTone}`}>
                      {formatSigned(row.netMr)}
                    </td>
                    <td className={`num-col tabular-nums ${edgeTone}`}>
                      {row.eloEdgePct !== null ? `${formatSigned(row.eloEdgePct)}%` : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
