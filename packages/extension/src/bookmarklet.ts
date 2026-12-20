import { DEFAULT_CFN_ID } from "@sf6-stats/shared/constants";
import {
  DEFAULT_DELAY_MS,
  DEFAULT_JITTER_MS,
  DEFAULT_KNOWN_REPLAYS_LIMIT,
  DEFAULT_LOCALE,
  DEFAULT_MAX_PAGES,
  DEFAULT_SERVER_URL,
  extractNextDataContext,
  extractNextDataFromHtmlText,
  isBucklerDataUrl,
  isBucklerUrl,
  parseBucklerProfileUrl,
} from "./parser";
import {
  buildCaptureBatch,
  deliverCaptureBatch,
  fetchBucklerPlaySnapshot,
  fetchKnownReplayIds,
  hasDeliverableCaptureData,
  paginateBucklerBattlelog,
} from "./sync";

interface BookmarkletWindow extends Window {
  __NEXT_DATA__?: unknown;
  __sf6StatsBookmarkletRunning?: boolean;
}

function showToast(text: string, isError = false): HTMLElement {
  const existing = document.getElementById("sf6-stats-bookmarklet-toast");
  existing?.remove();

  const el = document.createElement("div");
  el.id = "sf6-stats-bookmarklet-toast";
  el.textContent = text;
  Object.assign(el.style, {
    position: "fixed",
    right: "16px",
    bottom: "16px",
    zIndex: "2147483647",
    maxWidth: "360px",
    padding: "10px 14px",
    borderRadius: "8px",
    background: isError ? "#7f1d1d" : "#0f172a",
    color: "#f8fafc",
    border: `1px solid ${isError ? "#ef4444" : "#38bdf8"}`,
    fontFamily: "-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif",
    fontSize: "13px",
    lineHeight: "1.4",
    boxShadow: "0 10px 25px rgba(0, 0, 0, 0.45)",
  });
  document.body.appendChild(el);
  return el;
}

function triggerBrowserDownload(filename: string, jsonText: string): void {
  const blob = new Blob([jsonText], { type: "application/json" });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

async function fetchBucklerJson(dataUrl: string): Promise<unknown> {
  if (!isBucklerDataUrl(dataUrl)) {
    throw new Error(`Invalid Buckler data URL: ${dataUrl}`);
  }
  const res = await fetch(dataUrl, {
    method: "GET",
    credentials: "include",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Buckler returned HTTP ${res.status}`);
  }
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new Error("Buckler returned non-JSON content; refresh and log in again.");
  }
  return res.json();
}

async function runBookmarklet(): Promise<void> {
  const win = window as BookmarkletWindow;
  if (win.__sf6StatsBookmarkletRunning) {
    showToast("SF6 Stats sync is already running...");
    return;
  }

  if (!isBucklerUrl(window.location.href)) {
    showToast("Open your Buckler Ranked Battlelog page before running this bookmarklet.", true);
    return;
  }

  win.__sf6StatsBookmarkletRunning = true;
  const toast = showToast("SF6 Stats: reading Buckler __NEXT_DATA__...");

  try {
    const context =
      win.__NEXT_DATA__ !== undefined
        ? extractNextDataContext(win.__NEXT_DATA__)
        : extractNextDataFromHtmlText(document.getElementById("__NEXT_DATA__")?.textContent ?? "");

    const parsedUrl = parseBucklerProfileUrl(window.location.href);
    const cfnId = parsedUrl?.cfnId ?? context.cfnId ?? DEFAULT_CFN_ID;
    const locale = parsedUrl?.locale ?? context.locale ?? DEFAULT_LOCALE;

    const knownReplayIds = await fetchKnownReplayIds(
      DEFAULT_SERVER_URL,
      DEFAULT_KNOWN_REPLAYS_LIMIT,
    );

    const pagination = await paginateBucklerBattlelog({
      buildId: context.buildId,
      cfnId,
      locale,
      maxPages: DEFAULT_MAX_PAGES,
      baseDelayMs: DEFAULT_DELAY_MS,
      jitterMs: DEFAULT_JITTER_MS,
      knownReplayIds,
      // Always fetch a fresh page 1 so leaving the Buckler tab open across matches never serves stale __NEXT_DATA__.
      initialPage1: null,
      fetchPage: fetchBucklerJson,
      onProgress: (p) => {
        toast.textContent = `SF6 Stats: page ${p.page}/${p.maxPages} (${p.collectedCount} new matches)...`;
      },
    });

    const playResult = await fetchBucklerPlaySnapshot({
      buildId: context.buildId,
      cfnId,
      locale,
      shouldDelay: pagination.pagesFetched > 0,
      baseDelayMs: DEFAULT_DELAY_MS,
      jitterMs: DEFAULT_JITTER_MS,
      fetchPlay: fetchBucklerJson,
      onProgress: (message) => {
        toast.textContent = `SF6 Stats: ${message}`;
      },
    });

    const batch = buildCaptureBatch({
      cfnId,
      locale,
      pagination,
      profileCurrentMr: playResult.favoriteMr ?? context.profileCurrentMr,
      playSnapshot: playResult.playSnapshot,
    });

    if (!hasDeliverableCaptureData(batch)) {
      toast.textContent = `SF6 Stats: 0 unseen matches (${pagination.stopReason}).`;
      setTimeout(() => toast.remove(), 5000);
      return;
    }

    const delivery = await deliverCaptureBatch(batch, {
      mode: "auto",
      serverUrl: DEFAULT_SERVER_URL,
      downloadBatch: (filename, jsonText) => {
        triggerBrowserDownload(filename, jsonText);
        return Promise.resolve();
      },
    });

    if (!delivery.ok) {
      showToast(delivery.error ?? "SF6 Stats sync failed.", true);
      setTimeout(() => toast.remove(), 7000);
      return;
    }

    const playChars = batch.playSnapshot?.characters.length ?? 0;
    const settledCount =
      delivery.ingestResponse?.tailSettlements?.filter((t) => t.status === "settled").length ?? 0;
    const playNote =
      playChars > 0
        ? ` + /play (${playChars} char(s)${settledCount > 0 ? `, ${settledCount} settled` : ""})`
        : "";

    if (delivery.delivery === "server" && delivery.ingestResponse) {
      if (batch.matches.length === 0 && playChars > 0) {
        toast.textContent = `SF6 Stats: synced /play snapshot (${playChars} char(s), ${delivery.ingestResponse.snapshotsArchived ?? 0} archived, ${settledCount} settled).`;
      } else {
        toast.textContent = `SF6 Stats: synced ${batch.matches.length} match(es) (+${delivery.ingestResponse.insertedCount} inserted, total ${delivery.ingestResponse.totalMatches})${playNote}.`;
      }
    } else if (batch.matches.length === 0 && playChars > 0) {
      toast.textContent = `SF6 Stats: downloaded /play snapshot (${playChars} char(s)) to ${delivery.filename ?? "buckler_batch.json"}.`;
    } else {
      toast.textContent = `SF6 Stats: downloaded ${batch.matches.length} match(es) to ${delivery.filename ?? "buckler_batch.json"}${playNote}.`;
    }
    setTimeout(() => toast.remove(), 6000);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    showToast(`SF6 Stats error: ${message}`, true);
    setTimeout(() => toast.remove(), 7000);
  } finally {
    win.__sf6StatsBookmarkletRunning = false;
  }
}

void runBookmarklet();
