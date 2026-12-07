import {
  getChromeApi,
  type BackgroundRequest,
  type BackgroundResponse,
  type ExtensionSettings,
  type ExtensionStatusSnapshot,
} from "./chrome-api";
import { buildBattlelogPageUrl } from "./parser";

const chromeApi = getChromeApi();

function requireEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing popup element #${id}`);
  }
  return el as T;
}

const cfnLabel = requireEl<HTMLElement>("cfn-label");
const progressPill = requireEl<HTMLElement>("progress-pill");
const tabStatusEl = requireEl<HTMLElement>("tab-status");
const serverStatusEl = requireEl<HTMLElement>("server-status");
const syncBtn = requireEl<HTMLButtonElement>("sync-btn");
const downloadBtn = requireEl<HTMLButtonElement>("download-btn");
const openBucklerBtn = requireEl<HTMLButtonElement>("open-buckler-btn");
const feedbackText = requireEl<HTMLElement>("feedback-text");
const calibrationText = requireEl<HTMLElement>("calibration-text");
const settingsForm = requireEl<HTMLFormElement>("settings-form");
const inputCfn = requireEl<HTMLInputElement>("input-cfn");
const inputLocale = requireEl<HTMLInputElement>("input-locale");
const inputServer = requireEl<HTMLInputElement>("input-server");
const inputMaxPages = requireEl<HTMLInputElement>("input-max-pages");
const inputDelay = requireEl<HTMLInputElement>("input-delay");

let currentSettings: ExtensionSettings | null = null;

async function sendBackground(request: BackgroundRequest): Promise<BackgroundResponse> {
  const response = (await chromeApi.runtime.sendMessage(request)) as BackgroundResponse | undefined;
  if (!response) {
    return { ok: false, error: "Background service worker did not respond." };
  }
  return response;
}

function populateSettingsForm(settings: ExtensionSettings): void {
  currentSettings = settings;
  cfnLabel.textContent = String(settings.cfnId);
  inputCfn.value = String(settings.cfnId);
  inputLocale.value = settings.locale;
  inputServer.value = settings.serverUrl;
  inputMaxPages.value = String(settings.maxPages);
  inputDelay.value = String(settings.delayMs);
}

function renderStatus(status: ExtensionStatusSnapshot, errorOverride?: string): void {
  populateSettingsForm(status.settings);

  const isSyncing = status.progress.state === "syncing";
  syncBtn.disabled = isSyncing || !status.activeTab.onBuckler;
  downloadBtn.disabled = isSyncing || !status.activeTab.onBuckler;

  tabStatusEl.className = "status-value";
  if (status.activeTab.onTargetBattlelog) {
    tabStatusEl.textContent = "Battlelog Ready";
    tabStatusEl.classList.add("status-ok");
  } else if (status.activeTab.onTargetPlay) {
    tabStatusEl.textContent = "Play Page Ready";
    tabStatusEl.classList.add("status-ok");
  } else if (status.activeTab.onBuckler) {
    tabStatusEl.textContent = "Buckler Open";
    tabStatusEl.classList.add("status-warn");
  } else {
    tabStatusEl.textContent = "Not on Buckler";
    tabStatusEl.classList.add("status-err");
  }

  serverStatusEl.className = "status-value";
  if (status.server.reachable) {
    const count = status.server.knownMatchesCount ?? 0;
    serverStatusEl.textContent = `Online (${count} known)`;
    serverStatusEl.classList.add("status-ok");
  } else {
    serverStatusEl.textContent = "Offline (JSON fallback)";
    serverStatusEl.classList.add("status-warn");
  }

  progressPill.className = "pill";
  if (isSyncing) {
    progressPill.textContent = `Page ${status.progress.currentPage}/${status.progress.maxPages}`;
    progressPill.classList.add("pill-syncing");
    feedbackText.textContent = status.progress.message;
    calibrationText.hidden = true;
    return;
  }

  if (errorOverride) {
    progressPill.textContent = "Error";
    progressPill.classList.add("pill-err");
    feedbackText.textContent = errorOverride;
    calibrationText.hidden = true;
    return;
  }

  const last = status.lastSync;
  if (!last) {
    progressPill.textContent = "Ready";
    feedbackText.textContent = status.activeTab.onBuckler
      ? "Ready to capture Ranked matches from your logged-in Buckler session."
      : "Click 'Open Battlelog' and log in to Buckler before syncing.";
    calibrationText.hidden = true;
    return;
  }

  if (!last.ok) {
    progressPill.textContent = "Error";
    progressPill.classList.add("pill-err");
    feedbackText.textContent = last.error ?? "Last sync failed.";
    calibrationText.hidden = true;
    return;
  }

  progressPill.textContent = "Synced";
  progressPill.classList.add("pill-ok");

  const playSuffix =
    last.playSnapshotChars && last.playSnapshotChars > 0
      ? ` · /play: ${last.playSnapshotChars} char(s)` +
        (last.tailSettledCount && last.tailSettledCount > 0
          ? `, ${last.tailSettledCount} settled`
          : "")
      : last.playSnapshotError
        ? ` · /play skipped (${last.playSnapshotError})`
        : "";

  if (last.delivery === "server") {
    if (last.collectedCount === 0 && (last.playSnapshotChars ?? 0) > 0) {
      feedbackText.textContent = `Checked ${last.pagesProcessed} page(s): 0 unseen matches; synced /play snapshot (${last.playSnapshotChars} char(s), ${last.snapshotsArchived ?? 0} archived, ${last.tailSettledCount ?? 0} settled).`;
    } else {
      feedbackText.textContent = `Synced ${last.collectedCount} match(es) across ${last.pagesProcessed} page(s): +${last.insertedCount ?? 0} inserted, ${last.duplicateCount ?? 0} dupes (total ${last.totalMatches ?? 0})${playSuffix}.`;
    }
  } else if (last.delivery === "download") {
    if (last.collectedCount === 0 && (last.playSnapshotChars ?? 0) > 0) {
      feedbackText.textContent = `Downloaded /play snapshot (${last.playSnapshotChars} char(s)) to ${last.filename ?? "buckler_batch.json"} (move into data/inbox/ or run sf6 listen).`;
    } else {
      feedbackText.textContent = `Downloaded ${last.collectedCount} match(es) to ${last.filename ?? "buckler_batch.json"}${playSuffix} (move into data/inbox/ or run sf6 listen).`;
    }
  } else {
    feedbackText.textContent = `Checked ${last.pagesProcessed} page(s): 0 unseen matches (${last.stopReason})${playSuffix}.`;
  }

  if (last.calibration && last.calibration.newestReplayId) {
    calibrationText.hidden = false;
    calibrationText.textContent = `MR Calibration: ${last.calibration.inferredTiming} (newest ${last.calibration.newestMatchMr ?? "?"} MR${last.calibration.profileCurrentMr !== null ? `, header ${last.calibration.profileCurrentMr} MR` : ""}).`;
  } else {
    calibrationText.hidden = true;
  }
}

async function refreshStatus(): Promise<void> {
  const res = await sendBackground({ type: "GET_STATUS" });
  if (res.status) {
    renderStatus(res.status, res.ok ? undefined : res.error);
  } else if (!res.ok) {
    feedbackText.textContent = res.error;
  }
}

syncBtn.addEventListener("click", () => {
  void (async () => {
    syncBtn.disabled = true;
    downloadBtn.disabled = true;
    progressPill.className = "pill pill-syncing";
    progressPill.textContent = "Syncing...";
    const res = await sendBackground({ type: "START_SYNC", deliveryMode: "auto" });
    if (res.status) {
      renderStatus(res.status, res.ok ? undefined : res.error);
    } else if (!res.ok) {
      progressPill.className = "pill pill-err";
      progressPill.textContent = "Error";
      feedbackText.textContent = res.error;
    }
  })();
});

downloadBtn.addEventListener("click", () => {
  void (async () => {
    syncBtn.disabled = true;
    downloadBtn.disabled = true;
    progressPill.className = "pill pill-syncing";
    progressPill.textContent = "Exporting...";
    const res = await sendBackground({ type: "START_SYNC", deliveryMode: "download" });
    if (res.status) {
      renderStatus(res.status, res.ok ? undefined : res.error);
    } else if (!res.ok) {
      progressPill.className = "pill pill-err";
      progressPill.textContent = "Error";
      feedbackText.textContent = res.error;
    }
  })();
});

openBucklerBtn.addEventListener("click", () => {
  void (async () => {
    const cfnId = currentSettings?.cfnId ?? 1155748759;
    const locale = currentSettings?.locale ?? "en";
    await chromeApi.tabs.create({
      url: buildBattlelogPageUrl(cfnId, locale),
      active: true,
    });
  })();
});

settingsForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void (async () => {
    const res = await sendBackground({
      type: "SAVE_SETTINGS",
      settings: {
        cfnId: Number(inputCfn.value),
        locale: inputLocale.value.trim(),
        serverUrl: inputServer.value.trim(),
        maxPages: Number(inputMaxPages.value),
        delayMs: Number(inputDelay.value),
      },
    });
    if (res.status) {
      renderStatus(res.status, res.ok ? undefined : res.error);
      if (res.ok) {
        feedbackText.textContent = "Settings saved.";
      }
    } else if (!res.ok) {
      feedbackText.textContent = res.error;
    }
  })();
});

chromeApi.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "session" && changes.sf6_sync_progress) {
    void refreshStatus();
  }
});

document.addEventListener("DOMContentLoaded", () => {
  void refreshStatus();
});
