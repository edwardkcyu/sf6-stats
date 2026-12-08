import { useId, useMemo, useState } from "react";
import {
  filterRivalRows,
  formatCharacterName,
  formatPct,
  formatSigned,
  formatUnixDate,
  sortRivalRows,
} from "../analytics/math";
import type { RivalRow, RivalSortKey, SortDirection } from "../types";

export interface RivalsTableProps {
  rows: readonly RivalRow[];
  loading: boolean;
  searchQuery: string;
  syncedSearchQuery: string;
  onSearchChange: (next: string) => void;
  onSelectRival?: (cfnId: number) => void;
}

const COLUMNS: ReadonlyArray<{
  key: RivalSortKey;
  label: string;
  align: "left" | "right";
}> = [
  { key: "latestName", label: "Fighter (CFN)", align: "left" },
  { key: "primaryCharId", label: "Primary Char", align: "left" },
  { key: "games", label: "Filtered Games", align: "right" },
  { key: "winRatePct", label: "Win%", align: "right" },
  { key: "netMr", label: "Net MR", align: "right" },
  { key: "lifeGames", label: "Lifetime H2H", align: "right" },
  { key: "lifeNetMr", label: "Lifetime MR", align: "right" },
  { key: "lastSeenAt", label: "Last Played", align: "right" },
];

export function RivalsTable({
  rows,
  loading,
  searchQuery,
  syncedSearchQuery,
  onSearchChange,
  onSelectRival,
}: RivalsTableProps) {
  const [minGames, setMinGames] = useState(2);
  const [sortKey, setSortKey] = useState<RivalSortKey>("games");
  const [sortDirection, setSortDirection] = useState<SortDirection>("descending");
  const [statusMessage, setStatusMessage] = useState("");

  const searchInputId = useId();
  const minGamesId = useId();
  const captionId = useId();

  const filteredRows = useMemo(() => {
    if (searchQuery.trim() === syncedSearchQuery.trim()) {
      return rows.filter((row) => row.games >= minGames);
    }
    return filterRivalRows(rows, searchQuery, minGames);
  }, [rows, searchQuery, syncedSearchQuery, minGames]);

  const sortedRows = useMemo(
    () => sortRivalRows(filteredRows, sortKey, sortDirection),
    [filteredRows, sortKey, sortDirection],
  );

  const handleSort = (key: RivalSortKey, label: string) => {
    const nextDirection: SortDirection =
      sortKey === key
        ? sortDirection === "ascending"
          ? "descending"
          : "ascending"
        : key === "latestName" || key === "primaryCharId"
          ? "ascending"
          : "descending";

    setSortKey(key);
    setSortDirection(nextDirection);
    setStatusMessage(`Sorted by ${label}, ${nextDirection}, ${sortedRows.length} rows`);
  };

  return (
    <section aria-label="Regional Rivals" className="panel">
      <div className="panel-header">
        <div>
          <h2>Regional Rival Tracker (Immutable CFN ID)</h2>
          <p className="panel-subtitle">
            Keyed by immutable CFN ID across Fighter Name changes. Personal rival notes stay
            local-only in <code>sf6 rivals</code> CLI.
          </p>
        </div>

        <div className="panel-controls">
          <div className="control-inline">
            <label htmlFor={searchInputId}>Search</label>
            <input
              id={searchInputId}
              type="search"
              placeholder="Name, CFN ID, or char…"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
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
              <option value="2">2+ games</option>
              <option value="3">3+ games</option>
              <option value="5">5+ games</option>
              <option value="10">10+ games</option>
            </select>
          </div>
        </div>
      </div>

      <div role="status" className="sr-only">
        {statusMessage}
      </div>

      {loading && rows.length === 0 ? (
        <div className="empty-state">Loading regional rivals…</div>
      ) : sortedRows.length === 0 ? (
        <div className="empty-state">
          No opponents match the current filters (try lowering Min Games to 1+).
        </div>
      ) : (
        <div tabIndex={0} role="region" aria-labelledby={captionId} className="table-wrapper">
          <table className="matchup-table">
            <caption id={captionId} className="sr-only">
              Regional Rivals Head-to-Head Records by Immutable CFN ID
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
                const lifeMrTone =
                  row.lifeNetMr > 0
                    ? "tone-win"
                    : row.lifeNetMr < 0
                      ? "tone-loss"
                      : "tone-muted";

                return (
                  <tr key={row.cfnId}>
                    <th scope="row" className="opp-cell">
                      <div className="rival-cell-top">
                        {onSelectRival ? (
                          <button
                            type="button"
                            className="rival-link-btn"
                            onClick={() => onSelectRival(row.cfnId)}
                            title={`View match history vs ${row.latestName}`}
                          >
                            {row.latestName}
                          </button>
                        ) : (
                          <span>{row.latestName}</span>
                        )}
                        {row.aliasCount > 1 && (
                          <span className="alias-badge">{row.aliasCount} names</span>
                        )}
                      </div>
                      <div className="rival-cell-sub tabular-nums">
                        <span className="cfn-sub">CFN {row.cfnId}</span>
                        {onSelectRival && (
                          <button
                            type="button"
                            className="rival-history-btn"
                            onClick={() => onSelectRival(row.cfnId)}
                            aria-label={`View match history vs ${row.latestName}`}
                          >
                            History
                          </button>
                        )}
                      </div>
                    </th>
                    <td>
                      <span>{formatCharacterName(row.primaryCharId)}</span>{" "}
                      <span className={`control-pill control-${row.primaryControlType}`}>
                        {row.primaryControlType}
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
                    <td className={`num-col tabular-nums ${netMrTone}`}>
                      {formatSigned(row.netMr)}
                    </td>
                    <td className="num-col tabular-nums">
                      <strong>{row.lifeGames}</strong>{" "}
                      <span className="sub-stat">
                        ({row.lifeWins}–{row.lifeLosses}
                        {row.lifeDraws > 0 ? `–${row.lifeDraws}` : ""} ·{" "}
                        {formatPct(row.lifeWinRatePct)})
                      </span>
                    </td>
                    <td className={`num-col tabular-nums ${lifeMrTone}`}>
                      {formatSigned(row.lifeNetMr)}
                    </td>
                    <td className="num-col tabular-nums">{formatUnixDate(row.lastSeenAt)}</td>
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
