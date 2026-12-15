import type { GameHistoryPageSize } from "../types";

export interface PaginationMeta {
  totalPages: number;
  currentPage: number;
  startIndex: number;
  endIndex: number;
  hasPrev: boolean;
  hasNext: boolean;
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

/** Formats screen-reader context disambiguating a Buckler profile link for an opponent. */
export function formatBucklerProfileSrContext(displayName: string, cfnId: number): string {
  const trimmed = displayName.trim();
  if (trimmed.length === 0 || trimmed === `CFN ${cfnId}`) {
    return `for CFN ${cfnId} (opens in new tab)`;
  }
  return `for ${trimmed}, CFN ${cfnId} (opens in new tab)`;
}
