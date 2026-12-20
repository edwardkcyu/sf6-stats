import { describe, expect, test } from "bun:test";
import {
  buildCornerTooltipHtml,
  computeCornerYAxisBounds,
  formatModeMixDeltaParts,
  formatModeMixDeltaSummary,
  formatSeconds,
  formatSignedSeconds,
  formatSnapshotXAxisLabel,
  hasSameLocalDaySnapshots,
} from "../src/analytics/cornerPressureView";
import type { PlayStatsPoint } from "../src/types";

const BASE_POINT: PlayStatsPoint = {
  snapshotId: 2,
  capturedAt: 1797724800, // 2026-12-20T00:00:00Z
  phaseId: 14,
  seasonId: 14,
  cornerTimeSec: 4.8,
  corneredTimeSec: 12.5,
  cornerDiffSec: -7.7,
  cornerSharePct: 27.7,
  rankMatchPlayCount: 3350,
  casualMatchPlayCount: 3294,
  battleHubMatchPlayCount: 111,
  customRoomMatchPlayCount: 46,
  deltas: {
    totalDelta: 12,
    rankDelta: 5,
    casualDelta: 5,
    battleHubDelta: 1,
    customRoomDelta: 1,
    cornerTimeDelta: 0.1,
    corneredTimeDelta: -0.2,
    cornerDiffDelta: 0.3,
  },
};

const NULL_DELTAS: PlayStatsPoint["deltas"] = {
  totalDelta: null,
  rankDelta: null,
  casualDelta: null,
  battleHubDelta: null,
  customRoomDelta: null,
  cornerTimeDelta: null,
  corneredTimeDelta: null,
  cornerDiffDelta: null,
};

describe("cornerPressureView helpers", () => {
  test("formats seconds and signed seconds while normalizing -0", () => {
    expect(formatSeconds(4.8)).toBe("4.8s");
    expect(formatSeconds(0)).toBe("0.0s");
    expect(formatSeconds(-0.01)).toBe("0.0s");
    expect(formatSeconds(null)).toBe("—");
    expect(formatSeconds(Number.NaN)).toBe("—");

    expect(formatSignedSeconds(-7.7)).toBe("-7.7s");
    expect(formatSignedSeconds(1.24)).toBe("+1.2s");
    expect(formatSignedSeconds(-0.02)).toBe("0.0s");
    expect(formatSignedSeconds(null)).toBe("—");
  });

  test("formats mode-mix delta parts and summaries across positive, zero, and null states", () => {
    expect(formatModeMixDeltaParts(BASE_POINT.deltas)).toEqual([
      "+5 Ranked",
      "+5 Casual",
      "+1 Hub",
      "+1 Custom",
    ]);
    expect(formatModeMixDeltaSummary(BASE_POINT.deltas)).toBe(
      "+5 Ranked · +5 Casual · +1 Hub · +1 Custom",
    );

    expect(
      formatModeMixDeltaSummary({
        ...BASE_POINT.deltas,
        totalDelta: 0,
        rankDelta: 0,
        casualDelta: 0,
        battleHubDelta: 0,
        customRoomDelta: 0,
      }),
    ).toBe("0 matches since prior snapshot");

    expect(formatModeMixDeltaSummary(NULL_DELTAS)).toBeNull();
  });

  test("computeCornerYAxisBounds anchors at 0 with clean even upper bound", () => {
    expect(computeCornerYAxisBounds([])).toEqual({ min: 0, max: 15 });
    expect(computeCornerYAxisBounds([{ cornerTimeSec: 4.8, corneredTimeSec: 12.5 }])).toEqual({
      min: 0,
      max: 14,
    });
    expect(computeCornerYAxisBounds([{ cornerTimeSec: 2.1, corneredTimeSec: 3.4 }])).toEqual({
      min: 0,
      max: 10,
    });
  });

  test("detects same-day snapshots and formats X-axis labels with optional time", () => {
    expect(
      hasSameLocalDaySnapshots([{ capturedAt: 1797724800 }, { capturedAt: 1797811200 }], "UTC"),
    ).toBe(false);
    expect(
      hasSameLocalDaySnapshots([{ capturedAt: 1797724800 }, { capturedAt: 1797728400 }], "UTC"),
    ).toBe(true);

    expect(formatSnapshotXAxisLabel(1797724800, false, "UTC")).toBe("Dec 20");
    expect(formatSnapshotXAxisLabel(1797724800, true, "UTC")).toContain("Dec 20");
    expect(formatSnapshotXAxisLabel(1797724800, true, "UTC")).toContain("00:00");
  });

  test("buildCornerTooltipHtml includes derived metrics, deltas, and baseline state", () => {
    const html = buildCornerTooltipHtml(BASE_POINT);
    expect(html).toContain("Phase 14");
    expect(html).toContain("Cornering Opponents: <strong>4.8s</strong> (+0.1s)");
    expect(html).toContain("Being Cornered: <strong>12.5s</strong> (-0.2s)");
    expect(html).toContain("Net Diff: <strong>-7.7s</strong> · Share: <strong>27.7%</strong>");
    expect(html).toContain("Since prior: +5 Ranked · +5 Casual · +1 Hub · +1 Custom");

    const baselineHtml = buildCornerTooltipHtml({
      ...BASE_POINT,
      deltas: NULL_DELTAS,
    });
    expect(baselineHtml).toContain("First captured snapshot");
    expect(baselineHtml).not.toContain("Since prior:");
  });
});
