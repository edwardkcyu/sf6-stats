import type { SetOutcome } from "@sf6-stats/shared";
import type { GameHistoryPageSize, GameHistoryRow, GameHistorySortKey } from "../types";

export type SetGroupClass = "" | "set-group-start" | "set-group-mid" | "set-group-end";

export interface SetOutcomeBadge {
  label: string;
  tone: "tone-win" | "tone-loss" | "tone-muted";
}

export interface PaginationMeta {
  totalPages: number;
  currentPage: number;
  startIndex: number;
  endIndex: number;
  hasPrev: boolean;
  hasNext: boolean;
}

/**
 * Computes the FT2 set-bracket rail class for a row when sorted chronologically (`playedAt`).
 * Returns `""` for standalone games or non-chronological sort orders.
 */
export function computeSetGroupClass(
  rows: readonly Pick<GameHistoryRow, "setId" | "sessionId">[],
  index: number,
  sortKey: GameHistorySortKey,
): SetGroupClass {
  if (sortKey !== "playedAt") {
    return "";
  }
  const row = rows[index];
  if (!row || row.setId.length === 0) {
    return "";
  }

  const prev = index > 0 ? rows[index - 1] : undefined;
  const next = index < rows.length - 1 ? rows[index + 1] : undefined;

  const prevSameSet =
    prev !== undefined && prev.setId === row.setId && prev.sessionId === row.sessionId;
  const nextSameSet =
    next !== undefined && next.setId === row.setId && next.sessionId === row.sessionId;

  if (!prevSameSet && nextSameSet) {
    return "set-group-start";
  }
  if (prevSameSet && nextSameSet) {
    return "set-group-mid";
  }
  if (prevSameSet && !nextSameSet) {
    return "set-group-end";
  }
  return "";
}

/** Formats an FT2 `SetOutcome` into a compact badge label and semantic color tone. */
export function formatSetOutcomeBadge(outcome: SetOutcome): SetOutcomeBadge {
  switch (outcome) {
    case "WIN":
      return { label: "FT2 W", tone: "tone-win" };
    case "LOSS":
      return { label: "FT2 L", tone: "tone-loss" };
    case "ONE_AND_DONE_WIN":
      return { label: "1&D W", tone: "tone-win" };
    case "ONE_AND_DONE_LOSS":
      return { label: "1&D L", tone: "tone-loss" };
    case "DRAW":
      return { label: "DRAW", tone: "tone-muted" };
  }
}

/** Computes clamped pagination bounds and 1-based display indices for the pagination footer. */
export function computePaginationMeta(
  totalMatches: number,
  page: number,
  pageSize: GameHistoryPageSize,
  pageRowCount: number,
): PaginationMeta {
  const safeTotal = Math.max(0, totalMatches);
  const totalPages = safeTotal === 0 ? 1 : Math.ceil(safeTotal / pageSize);
  const currentPage = Math.min(Math.max(1, page), totalPages);

  if (safeTotal === 0 || pageRowCount <= 0) {
    return {
      totalPages,
      currentPage,
      startIndex: 0,
      endIndex: 0,
      hasPrev: false,
      hasNext: false,
    };
  }

  const startIndex = (currentPage - 1) * pageSize + 1;
  const endIndex = Math.min(safeTotal, startIndex + pageRowCount - 1);

  return {
    totalPages,
    currentPage,
    startIndex,
    endIndex,
    hasPrev: currentPage > 1,
    hasNext: currentPage < totalPages,
  };
}
