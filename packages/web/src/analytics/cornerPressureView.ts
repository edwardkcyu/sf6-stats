import { formatLocalDateKey } from "@sf6-stats/shared/daily";
import type { SnapshotModeDeltas } from "@sf6-stats/shared/playStats";
import { formatSignedDecimal } from "./dailyPerformanceView";
import { escapeHtml, formatPct, formatUnixDateTime } from "./math";
import type { PlayStatsPoint } from "../types";

/** Formats a non-negative duration in seconds to 1 decimal place (normalizing `-0` to `0.0s`). */
export function formatSeconds(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return "—";
  }
  const rounded = Math.round(value * 10) / 10;
  const normalized = Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
  return `${normalized.toFixed(1)}s`;
}

/** Formats a signed duration delta in seconds (e.g., `-7.7s`, `+1.2s`, `0.0s`, `—`). */
export function formatSignedSeconds(value: number | null): string {
  return formatSignedDecimal(value, "s");
}

/** Returns ordered positive mode match deltas (`+N Ranked`, `+M Casual`, `+K Hub`, `+J Custom`). */
export function formatModeMixDeltaParts(deltas: SnapshotModeDeltas): string[] {
  const parts: string[] = [];
  if (deltas.rankDelta !== null && deltas.rankDelta > 0) {
    parts.push(`+${deltas.rankDelta} Ranked`);
  }
  if (deltas.casualDelta !== null && deltas.casualDelta > 0) {
    parts.push(`+${deltas.casualDelta} Casual`);
  }
  if (deltas.battleHubDelta !== null && deltas.battleHubDelta > 0) {
    parts.push(`+${deltas.battleHubDelta} Hub`);
  }
  if (deltas.customRoomDelta !== null && deltas.customRoomDelta > 0) {
    parts.push(`+${deltas.customRoomDelta} Custom`);
  }
  return parts;
}

/** Formats a human-readable mode-mix summary between snapshots, or `null` when unavailable. */
export function formatModeMixDeltaSummary(deltas: SnapshotModeDeltas): string | null {
  if (
    deltas.rankDelta === null &&
    deltas.casualDelta === null &&
    deltas.battleHubDelta === null &&
    deltas.customRoomDelta === null
  ) {
    return null;
  }
  const parts = formatModeMixDeltaParts(deltas);
  if (parts.length > 0) {
    return parts.join(" · ");
  }
  if (deltas.totalDelta === 0) {
    return "0 matches since prior snapshot";
  }
  return null;
}

/** Computes clean Y-axis bounds anchored at `0s` for the Corner Pressure dual-line chart. */
export function computeCornerYAxisBounds(
  snapshots: readonly Pick<PlayStatsPoint, "cornerTimeSec" | "corneredTimeSec">[],
): { min: number; max: number } {
  let maxVal = -Infinity;
  for (const snap of snapshots) {
    if (Number.isFinite(snap.cornerTimeSec) && snap.cornerTimeSec > maxVal) {
      maxVal = snap.cornerTimeSec;
    }
    if (Number.isFinite(snap.corneredTimeSec) && snap.corneredTimeSec > maxVal) {
      maxVal = snap.corneredTimeSec;
    }
  }
  if (!Number.isFinite(maxVal)) {
    return { min: 0, max: 15 };
  }
  return {
    min: 0,
    max: Math.max(10, Math.ceil((maxVal + 1) / 2) * 2),
  };
}

/** Returns `true` when 2+ snapshots share the same local `YYYY-MM-DD` calendar date. */
export function hasSameLocalDaySnapshots(
  snapshots: readonly Pick<PlayStatsPoint, "capturedAt">[],
  timeZone?: string,
): boolean {
  const seen = new Set<string>();
  for (const snap of snapshots) {
    const dayKey = formatLocalDateKey(snap.capturedAt, timeZone);
    if (seen.has(dayKey)) {
      return true;
    }
    seen.add(dayKey);
  }
  return false;
}

/** Formats a snapshot Unix timestamp for the Corner Pressure chart X-axis. */
export function formatSnapshotXAxisLabel(
  capturedAt: number,
  includeTime: boolean,
  timeZone?: string,
): string {
  const formatter = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    ...(includeTime ? { hour: "2-digit", minute: "2-digit", hour12: false } : {}),
    ...(timeZone ? { timeZone } : {}),
  });
  return formatter.format(new Date(capturedAt * 1000));
}

function hasAnySnapshotDelta(deltas: SnapshotModeDeltas): boolean {
  return (
    deltas.totalDelta !== null ||
    deltas.rankDelta !== null ||
    deltas.casualDelta !== null ||
    deltas.battleHubDelta !== null ||
    deltas.customRoomDelta !== null ||
    deltas.cornerTimeDelta !== null ||
    deltas.corneredTimeDelta !== null ||
    deltas.cornerDiffDelta !== null
  );
}

/** Builds an HTML-escaped ECharts tooltip showing corner metrics and mode-mix match deltas. */
export function buildCornerTooltipHtml(point: PlayStatsPoint): string {
  const cornerDeltaSuffix =
    point.deltas.cornerTimeDelta !== null
      ? ` (${escapeHtml(formatSignedSeconds(point.deltas.cornerTimeDelta))})`
      : "";
  const corneredDeltaSuffix =
    point.deltas.corneredTimeDelta !== null
      ? ` (${escapeHtml(formatSignedSeconds(point.deltas.corneredTimeDelta))})`
      : "";

  const lines = [
    `<strong>${escapeHtml(formatUnixDateTime(point.capturedAt))}</strong> · Phase ${point.phaseId}`,
    `Cornering Opponents: <strong>${escapeHtml(formatSeconds(point.cornerTimeSec))}</strong>${cornerDeltaSuffix}`,
    `Being Cornered: <strong>${escapeHtml(formatSeconds(point.corneredTimeSec))}</strong>${corneredDeltaSuffix}`,
    `Net Diff: <strong>${escapeHtml(formatSignedSeconds(point.cornerDiffSec))}</strong> · Share: <strong>${escapeHtml(formatPct(point.cornerSharePct))}</strong>`,
  ];

  const modeSummary = formatModeMixDeltaSummary(point.deltas);
  if (modeSummary !== null) {
    lines.push(`Since prior: ${escapeHtml(modeSummary)}`);
  } else if (!hasAnySnapshotDelta(point.deltas)) {
    lines.push("First captured snapshot");
  }

  return lines.join("<br/>");
}
