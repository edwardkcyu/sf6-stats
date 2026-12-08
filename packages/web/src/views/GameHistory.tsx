import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import { MATCH_RESULT } from "@sf6-stats/shared";
import {
  computePaginationMeta,
  computeSetGroupClass,
  formatSetOutcomeBadge,
} from "../analytics/gameHistoryView";
import {
  formatCharacterName,
  formatExpectedMrDeltaTooltip,
  formatPct,
  formatRoundFinishesSummary,
  formatSigned,
  formatUnixDateTime,
} from "../analytics/math";
import type {
  GameHistoryPage,
  GameHistoryPageSize,
  GameHistoryQueryOptions,
  GameHistoryResultFilter,
  GameHistoryRow,
  GameHistorySortKey,
  GameHistorySummary,
  SortDirection,
} from "../types";

export interface GameHistoryProps {
  summary: GameHistorySummary | null;
  pageData: GameHistoryPage;
  options: GameHistoryQueryOptions;
  searchInput: string;
  loading: boolean;
  dbReady: boolean;
  summaryLoaded: boolean;
  hasDbError?: boolean;
  onSearchInputChange: (next: string) => void;
  onResultFilterChange: (next: GameHistoryResultFilter) => void;
  onRecurringOnlyChange: (next: boolean) => void;
  onPageSizeChange: (next: GameHistoryPageSize) => void;
  onSortChange: (key: GameHistorySortKey, direction: SortDirection) => void;
  onPageChange: (nextPage: number) => void;
  onSelectRival: (cfnId: number) => void;
  onClearRival: () => void;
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
  { id: "set", label: "FT2 Set", align: "left" },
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
      <span className="tone-muted" title={tooltip ?? "Awaiting next match or Buckler /play capture"}>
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

export function GameHistory({
  summary,
  pageData,
  options,
  searchInput,
  loading,
  dbReady,
  summaryLoaded,
  hasDbError = false,
  onSearchInputChange,
  onResultFilterChange,
  onRecurringOnlyChange,
  onPageSizeChange,
  onSortChange,
  onPageChange,
  onSelectRival,
  onClearRival,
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

  const totalMatches = summary?.totalMatches ?? pageData.rows.length;
  const pagination = useMemo(
    () => computePaginationMeta(totalMatches, options.page, options.pageSize, pageData.rows.length),
    [totalMatches, options.page, options.pageSize, pageData.rows.length],
  );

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
    if (nextPage === pagination.currentPage || !dbReady || loading) {
      return;
    }
    onPageChange(nextPage);
    setStatusMessage(`Showing page ${nextPage} of ${pagination.totalPages}`);
    const prefersReducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    panelRef.current?.scrollIntoView({
      behavior: prefersReducedMotion ? "auto" : "smooth",
      block: "start",
    });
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
    if (!dbReady) {
      return;
    }
    onSelectRival(cfnId);
    setStatusMessage(`Filtered history to rival ${name || `CFN ${cfnId}`}`);
  };

  const showSessionDividers = options.sortKey === "playedAt";
  const pinnedRival = summary?.pinnedRival ?? null;

  const isInitialLoading =
    (!summaryLoaded && pageData.rows.length === 0) ||
    (!dbReady && pageData.rows.length === 0 && !hasDbError);

  return (
    <section ref={panelRef} aria-label="Game History" className="panel">
      <div className="panel-header">
        <div>
          <h2>Game History</h2>
          <p className="panel-subtitle">
            Chronological match log with MR/LP transitions, FT2 set brackets, and rival H2H
            drill-down.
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
              disabled={!dbReady}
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
                disabled={!dbReady}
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
              disabled={!dbReady}
              checked={options.recurringOnly}
              onChange={(e) => onRecurringOnlyChange(e.target.checked)}
            />
            <span>Recurring rivals (2+)</span>
          </label>

          <div className="control-inline">
            <label htmlFor={pageSizeId}>Rows</label>
            <select
              id={pageSizeId}
              disabled={!dbReady}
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
                  ({formatPct(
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

          <button
            type="button"
            className="btn-secondary"
            disabled={!dbReady}
            onClick={() => {
              onClearRival();
              setStatusMessage("Cleared rival filter");
            }}
          >
            Clear rival
          </button>
        </div>
      )}

      <div role="status" className="sr-only">
        {statusMessage}
      </div>

      {isInitialLoading ? (
        <div className="empty-state">Loading match history…</div>
      ) : pageData.rows.length === 0 ? (
        <div className="empty-state">
          <p>No matches found for the current filters or search query.</p>
          <button
            type="button"
            className="btn-secondary"
            disabled={!dbReady}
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
                        aria-sort={isSorted ? options.sortDirection : undefined}
                      >
                        {col.sortKey ? (
                          <button
                            type="button"
                            className="sort-button"
                            aria-description="Sortable"
                            disabled={!dbReady}
                            onClick={() => handleSortClick(col.sortKey!, col.label)}
                          >
                            <span>{col.label}</span>
                            <span className="sort-icon" aria-hidden="true" />
                          </button>
                        ) : (
                          col.label
                        )}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {pageData.rows.map((row, index) => {
                  const prevRow = index > 0 ? pageData.rows[index - 1] : undefined;
                  const showSessionDivider =
                    showSessionDividers &&
                    row.sessionId.length > 0 &&
                    (prevRow === undefined || prevRow.sessionId !== row.sessionId);
                  const sessionMeta = showSessionDivider
                    ? pageData.sessions[row.sessionId]
                    : undefined;

                  const setGroupClass = computeSetGroupClass(pageData.rows, index, options.sortKey);
                  const resultBadge = formatResultBadge(row.result);
                  const setBadge = formatSetOutcomeBadge(row.setOutcome);
                  const finishesSummary = formatRoundFinishesSummary(row.roundFinishes);
                  const oppDisplayName = row.oppLatestName || `CFN ${row.oppCfnId}`;
                  const nameChanged =
                    row.oppNameSnapshot.length > 0 && row.oppNameSnapshot !== row.oppLatestName;
                  const isCopied = copiedReplayId === row.replayId;

                  return (
                    <Fragment key={row.replayId}>
                      {showSessionDivider && sessionMeta && (
                        <tr className="session-divider-row">
                          <td colSpan={9}>
                            <div className="session-divider-content tabular-nums">
                              <span>Session · {formatUnixDateTime(sessionMeta.startedAt)}</span>
                              <span>
                                {sessionMeta.games} {sessionMeta.games === 1 ? "game" : "games"} ·{" "}
                                {sessionMeta.wins}W–{sessionMeta.losses}L
                                {sessionMeta.draws > 0 ? `–${sessionMeta.draws}D` : ""} ·{" "}
                                <span
                                  className={
                                    sessionMeta.netMr > 0
                                      ? "tone-win"
                                      : sessionMeta.netMr < 0
                                        ? "tone-loss"
                                        : "tone-muted"
                                  }
                                >
                                  {formatSigned(sessionMeta.netMr)} MR
                                </span>
                              </span>
                            </div>
                          </td>
                        </tr>
                      )}
                      <tr className={setGroupClass || undefined}>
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
                          {row.mySide !== null && (
                            <span className="sub-stat"> · {row.mySide}P</span>
                          )}
                        </td>
                        <th scope="row" className="opp-cell">
                          <div className="rival-cell-top">
                            <button
                              type="button"
                              className="rival-link-btn"
                              disabled={!dbReady}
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
                                {nameChanged ? `was ${row.oppNameSnapshot}` : `${row.oppAliasCount} names`}
                              </span>
                            )}
                          </div>
                          <div className="rival-cell-sub tabular-nums">
                            <span className="cfn-sub">CFN {row.oppCfnId}</span>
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
                        <td className="tabular-nums">
                          <span className="sub-stat">G{row.gameInSet}</span>{" "}
                          <span className={`set-badge ${setBadge.tone}`}>{setBadge.label}</span>
                        </td>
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
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="pagination-bar">
            <div className="pagination-info tabular-nums">
              Showing {pagination.startIndex.toLocaleString()}–
              {pagination.endIndex.toLocaleString()} of {totalMatches.toLocaleString()} matches · Page{" "}
              {pagination.currentPage} of {pagination.totalPages}
            </div>

            <div className="pagination-controls">
              <button
                type="button"
                className="btn-secondary"
                disabled={!dbReady || loading || !pagination.hasPrev}
                onClick={() => handlePageSelect(1)}
              >
                First
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={!dbReady || loading || !pagination.hasPrev}
                onClick={() => handlePageSelect(pagination.currentPage - 1)}
              >
                Prev
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={!dbReady || loading || !pagination.hasNext}
                onClick={() => handlePageSelect(pagination.currentPage + 1)}
              >
                Next
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={!dbReady || loading || !pagination.hasNext}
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
