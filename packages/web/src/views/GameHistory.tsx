import { useEffect, useId, useMemo, useRef, useState } from "react";
import { buildBucklerProfileUrl, MATCH_RESULT } from "@sf6-stats/shared/constants";
import type { DailyPerformanceRow } from "@sf6-stats/shared/daily";
import { formatSignedDecimal, formatWeekdayLocalDate } from "../analytics/dailyPerformanceView";
import { computePaginationMeta, formatBucklerProfileSrContext } from "../analytics/gameHistoryView";
import {
  formatCharacterName,
  formatExpectedMrDeltaTooltip,
  formatPct,
  formatRoundFinishesSummary,
  formatSigned,
  formatUnixDateTime,
} from "../analytics/math";
import type {
  GameHistoryPageSize,
  GameHistoryPagination,
  GameHistoryQueryOptions,
  GameHistoryResultFilter,
  GameHistoryRow,
  GameHistorySortKey,
  GameHistorySummary,
  SortDirection,
} from "../types";

export interface GameHistoryProps {
  summary: GameHistorySummary | null;
  rows: readonly GameHistoryRow[];
  pagination: GameHistoryPagination | null;
  options: GameHistoryQueryOptions;
  searchInput: string;
  loading: boolean;
  initialLoaded: boolean;
  hasError?: boolean;
  pinnedDayRow?: DailyPerformanceRow | null;
  pinnedDayTimeZone?: string;
  pinnedDayOutsideRange?: boolean;
  scrollSignal?: number;
  onSearchInputChange: (next: string) => void;
  onResultFilterChange: (next: GameHistoryResultFilter) => void;
  onRecurringOnlyChange: (next: boolean) => void;
  onPageSizeChange: (next: GameHistoryPageSize) => void;
  onSortChange: (key: GameHistorySortKey, direction: SortDirection) => void;
  onPageChange: (nextPage: number) => void;
  onSelectRival: (cfnId: number) => void;
  onClearRival: () => void;
  onClearDay: () => void;
  onResetAll: () => void;
}

type ColumnDef =
  | {
      id: string;
      label: string;
      align: "left" | "right";
      sortKey: GameHistorySortKey;
      className?: string;
    }
  | {
      id: string;
      label: string;
      align: "left" | "right";
      sortKey?: undefined;
      className?: string;
    };

const COLUMNS: ReadonlyArray<ColumnDef> = [
  { id: "playedAt", label: "Played", align: "left", sortKey: "playedAt" },
  { id: "result", label: "Result & Rounds", align: "left" },
  { id: "rival", label: "Rival", align: "left", className: "opp-col" },
  { id: "matchup", label: "Matchup", align: "left" },
  { id: "oppMr", label: "Rival MR", align: "right", sortKey: "oppMr" },
  { id: "myMrAfter", label: "MR Transition", align: "right", sortKey: "myMrAfter" },
  { id: "mrDelta", label: "Δ MR", align: "right", sortKey: "mrDelta" },
  { id: "replay", label: "Replay", align: "right" },
];

const RESULT_FILTERS: ReadonlyArray<{ value: GameHistoryResultFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "win", label: "Wins" },
  { value: "loss", label: "Losses" },
];

function formatMrTransitionCell(row: GameHistoryRow) {
  if (row.ratingType === "LP") {
    const beforeStr = row.myLpBefore !== null ? row.myLpBefore.toLocaleString() : "—";
    if (row.myLpAfter === null) {
      return (
        <span className="mr-transition">
          {beforeStr} → <span className="tone-muted">pending LP</span>
        </span>
      );
    }
    return (
      <span className="mr-transition">
        {beforeStr} → <strong>{row.myLpAfter.toLocaleString()} LP</strong>
      </span>
    );
  }

  const beforeStr = row.myMrBefore !== null ? String(row.myMrBefore) : "—";
  if (row.myMrAfter === null) {
    return (
      <span className="mr-transition" title="Awaiting next match or Buckler /play capture">
        {beforeStr} → <span className="tone-muted">pending</span>
      </span>
    );
  }

  return (
    <span className="mr-transition">
      {beforeStr} → <strong>{row.myMrAfter}</strong>
    </span>
  );
}

function formatMrDeltaCell(row: GameHistoryRow) {
  const tooltip = formatExpectedMrDeltaTooltip(row) ?? undefined;

  if (row.ratingType === "LP") {
    if (row.myLpAfter === null || row.lpDelta === null) {
      return <span className="tone-muted">pending</span>;
    }
    const tone = row.lpDelta > 0 ? "tone-win" : row.lpDelta < 0 ? "tone-loss" : "tone-muted";
    return <span className={tone}>{formatSigned(row.lpDelta)} LP</span>;
  }

  if (row.myMrAfter === null || row.mrDelta === null) {
    return (
      <span
        className="tone-muted"
        title={tooltip ?? "Awaiting next match or Buckler /play capture"}
      >
        pending
      </span>
    );
  }

  const tone = row.mrDelta > 0 ? "tone-win" : row.mrDelta < 0 ? "tone-loss" : "tone-muted";
  return (
    <span className={tone} title={tooltip}>
      {formatSigned(row.mrDelta)}
    </span>
  );
}

function formatRivalRating(row: GameHistoryRow): string {
  if (row.ratingType === "LP") {
    return row.oppLp !== null && row.oppLp > 0 ? `${row.oppLp.toLocaleString()} LP` : "—";
  }
  return row.oppMr !== null && row.oppMr > 0 ? String(row.oppMr) : "—";
}

function formatResultBadge(result: GameHistoryRow["result"]): {
  label: string;
  className: string;
} {
  if (result === MATCH_RESULT.WIN) {
    return { label: "WIN", className: "result-pill result-win" };
  }
  if (result === MATCH_RESULT.LOSS) {
    return { label: "LOSS", className: "result-pill result-loss" };
  }
  return { label: "DRAW", className: "result-pill result-draw" };
}

function ExternalLinkIcon() {
  return (
    <svg
      className="external-link-icon"
      width="11"
      height="11"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M5 2.5H2.5v7h7V7m-3-4.5h3v3m0-3L5.5 6.5"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function scrollPanelIntoView(el: HTMLElement | null): void {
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

export function GameHistory({
  summary,
  rows,
  pagination: serverPagination,
  options,
  searchInput,
  loading,
  initialLoaded,
  hasError = false,
  pinnedDayRow = null,
  pinnedDayTimeZone,
  pinnedDayOutsideRange = false,
  scrollSignal = 0,
  onSearchInputChange,
  onResultFilterChange,
  onRecurringOnlyChange,
  onPageSizeChange,
  onSortChange,
  onPageChange,
  onSelectRival,
  onClearRival,
  onClearDay,
  onResetAll,
}: GameHistoryProps) {
  const [statusMessage, setStatusMessage] = useState("");
  const [copiedReplayId, setCopiedReplayId] = useState<string | null>(null);

  const panelRef = useRef<HTMLElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const searchInputId = useId();
  const recurringId = useId();
  const pageSizeId = useId();
  const captionId = useId();

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (scrollSignal > 0) {
      scrollPanelIntoView(panelRef.current);
    }
  }, [scrollSignal]);

  const totalMatches = serverPagination?.totalMatches ?? summary?.totalMatches ?? rows.length;
  const activePage = serverPagination?.page ?? options.page;
  const activePageSize = serverPagination?.pageSize ?? options.pageSize;

  const pagination = useMemo(
    () => computePaginationMeta(totalMatches, activePage, activePageSize, rows.length),
    [totalMatches, activePage, activePageSize, rows.length],
  );

  const controlsDisabled = !initialLoaded && !hasError;

  const handleSortClick = (key: GameHistorySortKey, label: string) => {
    const nextDirection: SortDirection =
      options.sortKey === key
        ? options.sortDirection === "ascending"
          ? "descending"
          : "ascending"
        : "descending";
    onSortChange(key, nextDirection);
    setStatusMessage(`Sorted by ${label}, ${nextDirection}`);
  };

  const handlePageSelect = (nextPage: number) => {
    if (nextPage === pagination.currentPage || loading) {
      return;
    }
    onPageChange(nextPage);
    setStatusMessage(`Showing page ${nextPage} of ${pagination.totalPages}`);
    scrollPanelIntoView(panelRef.current);
  };

  const handleCopyReplay = async (replayId: string) => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(replayId);
      }
      setCopiedReplayId(replayId);
      setStatusMessage(`Copied replay ID ${replayId}`);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopiedReplayId((prev) => (prev === replayId ? null : prev));
      }, 1500);
    } catch {
      setStatusMessage(`Replay ID: ${replayId}`);
    }
  };

  const handlePinRival = (cfnId: number, name: string) => {
    onSelectRival(cfnId);
    setStatusMessage(`Filtered history to rival ${name || `CFN ${cfnId}`}`);
  };

  const pinnedRival = summary?.pinnedRival ?? null;
  const pinnedDisplayName =
    options.rivalCfnId !== null ? pinnedRival?.latestName || `CFN ${options.rivalCfnId}` : "";
  const pinnedProfileUrl =
    options.rivalCfnId !== null ? buildBucklerProfileUrl(options.rivalCfnId) : null;
  const isInitialLoading = !initialLoaded && rows.length === 0 && !hasError;
  const hasSecondaryHistoryFilters =
    options.rivalCfnId !== null ||
    options.resultFilter !== "all" ||
    options.recurringOnly ||
    options.searchQuery.trim().length > 0;

  let pinnedDayNetText: string | null = null;
  let pinnedDayNetTone = "tone-muted";
  if (pinnedDayRow) {
    if (pinnedDayRow.mrMatches > 0) {
      if (pinnedDayRow.netMr !== null) {
        pinnedDayNetText = `${formatSigned(pinnedDayRow.netMr)} MR`;
        pinnedDayNetTone =
          pinnedDayRow.netMr > 0 ? "tone-win" : pinnedDayRow.netMr < 0 ? "tone-loss" : "tone-muted";
      } else {
        pinnedDayNetText = "Pending";
      }
    } else if (pinnedDayRow.lpMatches > 0) {
      if (pinnedDayRow.netLp !== null) {
        pinnedDayNetText = `${formatSigned(pinnedDayRow.netLp)} LP`;
        pinnedDayNetTone =
          pinnedDayRow.netLp > 0 ? "tone-win" : pinnedDayRow.netLp < 0 ? "tone-loss" : "tone-muted";
      } else {
        pinnedDayNetText = "Pending";
      }
    }
  }

  return (
    <section ref={panelRef} aria-label="Game History" className="panel">
      <div className="panel-header">
        <div>
          <h2>Game History</h2>
          <p className="panel-subtitle">
            Chronological match log with MR/LP transitions and rival H2H drill-down.
            {summary && (
              <>
                {" "}
                <span className="tabular-nums">
                  ({summary.totalMatches.toLocaleString()} matches · {summary.wins}W–
                  {summary.losses}L{summary.draws > 0 ? `–${summary.draws}D` : ""} ·{" "}
                  <span
                    className={
                      summary.netMr > 0
                        ? "tone-win"
                        : summary.netMr < 0
                          ? "tone-loss"
                          : "tone-muted"
                    }
                  >
                    {formatSigned(summary.netMr)} MR
                  </span>
                  )
                </span>
              </>
            )}
          </p>
        </div>

        <div className="panel-controls history-toolbar">
          <div className="control-inline">
            <label htmlFor={searchInputId}>Search</label>
            <input
              id={searchInputId}
              type="search"
              disabled={controlsDisabled}
              placeholder="Rival, CFN ID, char, replay…"
              value={searchInput}
              onChange={(e) => onSearchInputChange(e.target.value)}
            />
          </div>

          <div className="segmented-buttons" role="group" aria-label="Filter by match result">
            {RESULT_FILTERS.map((rf) => (
              <button
                key={rf.value}
                type="button"
                disabled={controlsDisabled}
                className={options.resultFilter === rf.value ? "active" : ""}
                aria-pressed={options.resultFilter === rf.value}
                onClick={() => onResultFilterChange(rf.value)}
              >
                {rf.label}
              </button>
            ))}
          </div>

          <label htmlFor={recurringId} className="checkbox-inline">
            <input
              id={recurringId}
              type="checkbox"
              disabled={controlsDisabled}
              checked={options.recurringOnly}
              onChange={(e) => onRecurringOnlyChange(e.target.checked)}
            />
            <span>Recurring rivals (2+)</span>
          </label>

          <div className="control-inline">
            <label htmlFor={pageSizeId}>Rows</label>
            <select
              id={pageSizeId}
              disabled={controlsDisabled}
              value={String(options.pageSize)}
              onChange={(e) => {
                const next = Number(e.target.value);
                if (next === 25 || next === 50 || next === 100) {
                  onPageSizeChange(next);
                }
              }}
            >
              <option value="25">25</option>
              <option value="50">50</option>
              <option value="100">100</option>
            </select>
          </div>
        </div>
      </div>

      {options.selectedDay !== null && (
        <div className="day-banner">
          <div className="rival-banner-identity">
            <div className="rival-banner-title">
              <strong>{formatWeekdayLocalDate(options.selectedDay)}</strong>
              <span className="cfn-sub tabular-nums">{options.selectedDay}</span>
              {pinnedDayTimeZone && <span className="daily-badge">{pinnedDayTimeZone}</span>}
              {pinnedDayOutsideRange && (
                <span className="daily-badge daily-badge-warn">Outside FilterBar date range</span>
              )}
            </div>
            {(pinnedDayRow || summary) && (
              <div className="rival-banner-stats tabular-nums">
                {pinnedDayRow && (
                  <span>
                    Day total:{" "}
                    <strong>
                      {pinnedDayRow.wins}W–{pinnedDayRow.losses}L
                      {pinnedDayRow.draws > 0 ? `–${pinnedDayRow.draws}D` : ""}
                    </strong>{" "}
                    ({formatPct(pinnedDayRow.winRatePct)})
                    {pinnedDayNetText !== null && (
                      <>
                        {" · "}
                        <span className={pinnedDayNetTone}>{pinnedDayNetText}</span>
                      </>
                    )}
                    {pinnedDayRow.eloEdgePct !== null && (
                      <> · Edge {formatSignedDecimal(pinnedDayRow.eloEdgePct, "%")}</>
                    )}
                    {pinnedDayRow.performanceRating !== null && (
                      <>
                        {" "}
                        · {pinnedDayRow.performanceRating} PR
                        {pinnedDayRow.isLowSample ? " (n<5)" : ""}
                      </>
                    )}
                  </span>
                )}
                {summary && (hasSecondaryHistoryFilters || !pinnedDayRow) && (
                  <span>
                    Showing{" "}
                    <strong>
                      {summary.totalMatches.toLocaleString()} match
                      {summary.totalMatches === 1 ? "" : "es"}
                    </strong>{" "}
                    ({summary.wins}W–{summary.losses}L
                    {summary.draws > 0 ? `–${summary.draws}D` : ""} · {formatSigned(summary.netMr)}{" "}
                    MR)
                  </span>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              onClearDay();
              setStatusMessage("Cleared day filter");
            }}
          >
            Clear day
          </button>
        </div>
      )}

      {options.rivalCfnId !== null && (
        <div className="rival-banner" role="region" aria-label="Pinned Rival Context">
          <div className="rival-banner-identity">
            <div className="rival-banner-title">
              <strong>{pinnedRival?.latestName || `CFN ${options.rivalCfnId}`}</strong>
              <span className="cfn-sub tabular-nums">CFN {options.rivalCfnId}</span>
              {pinnedRival && (
                <>
                  <span>· {formatCharacterName(pinnedRival.primaryCharId)}</span>
                  <span className={`control-pill control-${pinnedRival.primaryControlType}`}>
                    {pinnedRival.primaryControlType}
                  </span>
                </>
              )}
            </div>
            {pinnedRival && (
              <div className="rival-banner-stats tabular-nums">
                <span>
                  Lifetime H2H:{" "}
                  <strong>
                    {pinnedRival.lifeWins}W–{pinnedRival.lifeLosses}L
                    {pinnedRival.lifeDraws > 0 ? `–${pinnedRival.lifeDraws}D` : ""}
                  </strong>{" "}
                  (
                  {formatPct(
                    pinnedRival.lifeGames > 0
                      ? (pinnedRival.lifeWins / pinnedRival.lifeGames) * 100
                      : null,
                  )}
                  ) ·{" "}
                  <span
                    className={
                      pinnedRival.lifeNetMr > 0
                        ? "tone-win"
                        : pinnedRival.lifeNetMr < 0
                          ? "tone-loss"
                          : "tone-muted"
                    }
                  >
                    {formatSigned(pinnedRival.lifeNetMr)} MR
                  </span>
                </span>
                {summary && (
                  <span>
                    Current filter:{" "}
                    <strong>
                      {summary.wins}W–{summary.losses}L
                      {summary.draws > 0 ? `–${summary.draws}D` : ""}
                    </strong>{" "}
                    ({formatSigned(summary.netMr)} MR)
                  </span>
                )}
              </div>
            )}
          </div>

          <div className="rival-banner-actions">
            {pinnedProfileUrl !== null && options.rivalCfnId !== null && (
              <a
                href={pinnedProfileUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="btn-secondary external-action-link"
              >
                <span>Buckler Profile</span>
                <span className="sr-only">
                  {" "}
                  {formatBucklerProfileSrContext(pinnedDisplayName, options.rivalCfnId)}
                </span>
                <ExternalLinkIcon />
              </a>
            )}
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                onClearRival();
                setStatusMessage("Cleared rival filter");
              }}
            >
              Clear rival
            </button>
          </div>
        </div>
      )}

      <div role="status" className="sr-only">
        {statusMessage}
      </div>

      {isInitialLoading ? (
        <div className="empty-state">Loading match history…</div>
      ) : rows.length === 0 ? (
        <div className="empty-state">
          <p>No matches found for the current filters or search query.</p>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              onResetAll();
              setStatusMessage("Reset game history filters");
            }}
          >
            Reset filters
          </button>
        </div>
      ) : (
        <>
          <div tabIndex={0} role="region" aria-labelledby={captionId} className="table-wrapper">
            <table className="matchup-table history-table">
              <caption id={captionId} className="sr-only">
                Chronological Street Fighter 6 Ranked Match History
              </caption>
              <thead>
                <tr>
                  {COLUMNS.map((col) => {
                    const isSorted = col.sortKey !== undefined && options.sortKey === col.sortKey;
                    const thClasses = [col.align === "right" ? "num-col" : "", col.className ?? ""]
                      .filter(Boolean)
                      .join(" ");

                    return (
                      <th
                        key={col.id}
                        scope="col"
                        className={thClasses || undefined}
                        aria-sort={isSorted ? options.sortDirection : undefined}
                      >
                        {col.sortKey
                          ? (() => {
                              const sortKey = col.sortKey;
                              return (
                                <button
                                  type="button"
                                  className="sort-button"
                                  aria-description="Sortable"
                                  disabled={loading}
                                  onClick={() => handleSortClick(sortKey, col.label)}
                                >
                                  <span>{col.label}</span>
                                  <span className="sort-icon" aria-hidden="true" />
                                </button>
                              );
                            })()
                          : col.label}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const resultBadge = formatResultBadge(row.result);
                  const finishesSummary = formatRoundFinishesSummary(row.roundFinishes);
                  const oppDisplayName = row.oppLatestName || `CFN ${row.oppCfnId}`;
                  const oppProfileUrl = buildBucklerProfileUrl(row.oppCfnId);
                  const nameChanged =
                    row.oppNameSnapshot.length > 0 && row.oppNameSnapshot !== row.oppLatestName;
                  const isCopied = copiedReplayId === row.replayId;

                  return (
                    <tr key={row.replayId}>
                      <td className="tabular-nums">
                        <time dateTime={new Date(row.playedAt * 1000).toISOString()}>
                          {formatUnixDateTime(row.playedAt)}
                        </time>
                      </td>
                      <td className="tabular-nums" title={finishesSummary || undefined}>
                        <span className={resultBadge.className}>{resultBadge.label}</span>{" "}
                        <span>
                          {row.roundsWon}–{row.roundsLost}
                        </span>
                        {row.mySide !== null && <span className="sub-stat"> · {row.mySide}P</span>}
                      </td>
                      <th scope="row" className="opp-cell">
                        <div className="rival-cell-top">
                          <button
                            type="button"
                            className="rival-link-btn"
                            onClick={() => handlePinRival(row.oppCfnId, oppDisplayName)}
                            title={`Filter history vs ${oppDisplayName}`}
                          >
                            {oppDisplayName}
                          </button>
                          {(nameChanged || row.oppAliasCount > 1) && (
                            <span
                              className="alias-badge"
                              title={
                                nameChanged
                                  ? `Played as ${row.oppNameSnapshot} (${row.oppAliasCount} names)`
                                  : `${row.oppAliasCount} known names`
                              }
                            >
                              {nameChanged
                                ? `was ${row.oppNameSnapshot}`
                                : `${row.oppAliasCount} names`}
                            </span>
                          )}
                        </div>
                        <div className="rival-cell-sub tabular-nums">
                          <span className="cfn-sub">CFN {row.oppCfnId}</span>
                          {oppProfileUrl !== null && (
                            <a
                              href={oppProfileUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="rival-buckler-link"
                              title={`Open ${oppDisplayName}'s Buckler profile`}
                            >
                              <span>Buckler</span>
                              <span className="sr-only">
                                {" "}
                                Profile{" "}
                                {formatBucklerProfileSrContext(oppDisplayName, row.oppCfnId)}
                              </span>
                              <ExternalLinkIcon />
                            </a>
                          )}
                          {row.oppLifeGames >= 2 && (
                            <span className="h2h-badge">
                              H2H {row.oppLifeWins}W–{row.oppLifeLosses}L
                              {row.oppLifeDraws > 0 ? `–${row.oppLifeDraws}D` : ""}
                            </span>
                          )}
                        </div>
                      </th>
                      <td>
                        <span>
                          {formatCharacterName(row.myCharId)} vs{" "}
                          {formatCharacterName(row.oppCharId)}
                        </span>{" "}
                        <span className={`control-pill control-${row.oppControlType}`}>
                          {row.oppControlType}
                        </span>
                      </td>
                      <td className="num-col tabular-nums">{formatRivalRating(row)}</td>
                      <td className="num-col tabular-nums">{formatMrTransitionCell(row)}</td>
                      <td className="num-col tabular-nums">{formatMrDeltaCell(row)}</td>
                      <td className="num-col">
                        <button
                          type="button"
                          className="replay-copy-btn tabular-nums"
                          onClick={() => void handleCopyReplay(row.replayId)}
                          aria-label={`Copy replay ID ${row.replayId}`}
                        >
                          {isCopied ? "Copied" : row.replayId}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="pagination-bar">
            <div className="pagination-info tabular-nums">
              Showing {pagination.startIndex.toLocaleString()}–
              {pagination.endIndex.toLocaleString()} of {totalMatches.toLocaleString()} matches ·
              Page {pagination.currentPage} of {pagination.totalPages}
            </div>

            <div className="pagination-controls">
              <button
                type="button"
                className="btn-secondary"
                disabled={loading || !pagination.hasPrev}
                onClick={() => handlePageSelect(1)}
              >
                First
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={loading || !pagination.hasPrev}
                onClick={() => handlePageSelect(pagination.currentPage - 1)}
              >
                Prev
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={loading || !pagination.hasNext}
                onClick={() => handlePageSelect(pagination.currentPage + 1)}
              >
                Next
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={loading || !pagination.hasNext}
                onClick={() => handlePageSelect(pagination.totalPages)}
              >
                Last
              </button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
