import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import {
  formatCharacterName,
  formatRelativeTimeAgo,
  formatUnixDateTime,
} from "../analytics/math";
import { resolveApiBaseUrl } from "../api/client";
import {
  clearSavedExtensionId,
  getExtensionStatus,
  isChromeExtensionMessagingAvailable,
  isValidExtensionId,
  resolveExtensionId,
  saveExtensionId,
  triggerExtensionSync,
  type ExternalLastSync,
  type ExternalStatusSnapshot,
} from "../api/extensionBridge";
import type { HealthResponse } from "../types";

export interface SyncHeaderProps {
  cfnId: number;
  mainChar: string;
  activeCharLabel: string;
  health: HealthResponse | null;
  apiError: string | null;
  loading: boolean;
  onSyncComplete: () => void;
}

function isCliLoopbackOrigin(origin: string | undefined): boolean {
  if (!origin) {
    return false;
  }
  return origin === "http://127.0.0.1:47654" || origin === "http://localhost:47654";
}

function isExpectedWorkerOriginMatch(extServerOrigin: string | undefined): boolean {
  if (!extServerOrigin) {
    return true;
  }
  const configuredApiBase = resolveApiBaseUrl();
  if (configuredApiBase.length > 0) {
    try {
      return new URL(configuredApiBase).origin === extServerOrigin;
    } catch {
      return true;
    }
  }
  if (typeof window === "undefined") {
    return true;
  }
  const pageOrigin = window.location.origin;
  if (pageOrigin.startsWith("https://")) {
    return extServerOrigin === pageOrigin;
  }
  // In local Vite dev (`localhost:5173`), `/api` proxies to Wrangler (`127.0.0.1:8787`),
  // whereas `:47654` is the legacy CLI listener.
  return !isCliLoopbackOrigin(extServerOrigin);
}

export function SyncHeader({
  cfnId,
  mainChar,
  activeCharLabel,
  health,
  apiError,
  loading,
  onSyncComplete,
}: SyncHeaderProps) {
  const [extensionId, setExtensionId] = useState<string | null>(() => resolveExtensionId());
  const [extStatus, setExtStatus] = useState<ExternalStatusSnapshot | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [progressText, setProgressText] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [noticeText, setNoticeText] = useState<string | null>(null);
  const [liveStatusMessage, setLiveStatusMessage] = useState("");
  const [showConfigForm, setShowConfigForm] = useState(false);
  const [idInput, setIdInput] = useState(() => resolveExtensionId() ?? "");
  const [idError, setIdError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const extIdInputId = useId();
  const extIdErrorId = useId();

  const messagingAvailable = isChromeExtensionMessagingAvailable();
  const bucklerLoginUrl = `https://www.streetfighter.com/6/buckler/en/profile/${cfnId}/battlelog/rank`;

  const applyCompletedSync = useCallback(
    (lastSync: ExternalLastSync | null | undefined, fallbackError?: string) => {
      if (lastSync?.delivery === "download") {
        const msg =
          "Captured matches were saved as a JSON backup (not ingested into Worker).";
        setNoticeText(msg);
        setLiveStatusMessage(msg);
        return;
      }

      if (lastSync?.ok) {
        setAuthRequired(false);
        setNowMs(Date.now());
        const inserted = lastSync.insertedCount;
        const collected = lastSync.collectedCount ?? 0;
        const msg =
          inserted !== undefined && inserted > 0
            ? `Synced ${inserted} new ${inserted === 1 ? "match" : "matches"}.`
            : collected > 0
              ? `Sync complete (${collected} checked, all up to date).`
              : "Already up to date.";
        setNoticeText(msg);
        setLiveStatusMessage(msg);
        onSyncComplete();
        return;
      }

      const errMsg = lastSync?.error ?? fallbackError ?? "Sync failed.";
      setNoticeText(errMsg);
      setLiveStatusMessage(errMsg);
    },
    [onSyncComplete],
  );

  useEffect(() => {
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => {
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!messagingAvailable || !extensionId) {
      return;
    }
    let cancelled = false;
    void getExtensionStatus(extensionId).then((snapshot) => {
      if (!cancelled && snapshot) {
        setExtStatus(snapshot);
        setAuthRequired(snapshot.authRequired);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [extensionId, messagingAvailable]);

  // Observe post-login auto-resume in the extension while an authRequired alert is visible.
  useEffect(() => {
    if (!authRequired || !messagingAvailable || !extensionId) {
      return;
    }
    let cancelled = false;
    const timer = setInterval(() => {
      void getExtensionStatus(extensionId).then((snapshot) => {
        if (cancelled || !snapshot) {
          return;
        }
        setExtStatus(snapshot);
        if (!snapshot.authRequired && !snapshot.syncing) {
          setAuthRequired(false);
          if (snapshot.lastSync?.ok) {
            applyCompletedSync(snapshot.lastSync);
          }
        }
      });
    }, 3_000);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [applyCompletedSync, authRequired, extensionId, messagingAvailable]);

  const healthSyncMs =
    health?.lastSyncedAt !== null && health?.lastSyncedAt !== undefined
      ? health.lastSyncedAt * 1000
      : null;
  const extTargetMatches = isExpectedWorkerOriginMatch(extStatus?.serverOrigin);
  const extSyncMs = extTargetMatches ? (extStatus?.lastSuccessSyncAt ?? null) : null;
  const effectiveLastSyncedMs =
    healthSyncMs !== null && extSyncMs !== null
      ? Math.max(healthSyncMs, extSyncMs)
      : (healthSyncMs ?? extSyncMs);

  const relativeSyncedLabel = formatRelativeTimeAgo(effectiveLastSyncedMs, nowMs);
  const exactSyncedTitle =
    effectiveLastSyncedMs !== null
      ? `Last synced at ${formatUnixDateTime(Math.floor(effectiveLastSyncedMs / 1000))}`
      : "No matches synced yet";

  const badgeClass = apiError
    ? "engine-badge error"
    : authRequired
      ? "engine-badge warn"
      : health
        ? "engine-badge ready"
        : "engine-badge loading";

  const handleSyncNow = async () => {
    setNoticeText(null);

    if (!messagingAvailable) {
      setNoticeText(
        "Direct browser sync requires Chrome with the SF6 Stats extension installed (press Alt+Shift+S or use the extension popup).",
      );
      setLiveStatusMessage(
        "Direct browser sync requires Chrome with the SF6 Stats extension installed.",
      );
      return;
    }

    if (!extensionId) {
      setShowConfigForm(true);
      setNoticeText(
        "Enter your 32-character SF6 Stats Extension ID from chrome://extensions to enable one-click Sync Now.",
      );
      return;
    }

    const preflightStatus = await getExtensionStatus(extensionId);
    if (preflightStatus) {
      setExtStatus(preflightStatus);
      setAuthRequired(preflightStatus.authRequired);
      if (!isExpectedWorkerOriginMatch(preflightStatus.serverOrigin)) {
        const msg = `Extension is configured for ${preflightStatus.serverOrigin}, not this Worker dashboard. Update the extension's Ingest Server URL in popup Settings.`;
        setNoticeText(msg);
        setLiveStatusMessage(msg);
        return;
      }
    }

    setSyncing(true);
    setProgressText("Starting Buckler sync…");

    const pollTimer = setInterval(() => {
      void getExtensionStatus(extensionId).then((snapshot) => {
        if (!snapshot) return;
        setExtStatus(snapshot);
        if (snapshot.syncing && snapshot.progress.message) {
          setProgressText(snapshot.progress.message);
        }
      });
    }, 1000);

    try {
      const result = await triggerExtensionSync(extensionId);
      if (result.status) {
        setExtStatus(result.status);
        setAuthRequired(result.status.authRequired);
      }

      if (result.timedOut) {
        // Long backfills can exceed the initial reply timeout; keep observing until idle.
        for (let attempt = 0; attempt < 60; attempt += 1) {
          const snapshot = await getExtensionStatus(extensionId);
          if (!snapshot) {
            break;
          }
          setExtStatus(snapshot);
          if (snapshot.syncing) {
            if (snapshot.progress.message) {
              setProgressText(snapshot.progress.message);
            }
            await new Promise((r) => setTimeout(r, 1500));
            continue;
          }
          if (snapshot.authRequired) {
            setAuthRequired(true);
            return;
          }
          applyCompletedSync(snapshot.lastSync);
          return;
        }
        const timeoutMsg = "Sync is taking longer than expected; check the extension popup.";
        setNoticeText(timeoutMsg);
        setLiveStatusMessage(timeoutMsg);
        return;
      }

      if (result.ok) {
        applyCompletedSync(result.status?.lastSync);
      } else if (result.authRequired || result.status?.authRequired) {
        setAuthRequired(true);
      } else {
        const errMsg = result.error ?? "Could not reach the SF6 Stats Chrome extension.";
        setNoticeText(errMsg);
        setLiveStatusMessage(errMsg);
        if (
          errMsg.toLowerCase().includes("receiving end") ||
          errMsg.toLowerCase().includes("could not establish")
        ) {
          setShowConfigForm(true);
        }
      }
    } finally {
      clearInterval(pollTimer);
      setSyncing(false);
      setProgressText(null);
    }
  };

  const handleSaveExtensionId = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = idInput.trim().toLowerCase();
    if (!isValidExtensionId(trimmed)) {
      setIdError("Extension ID must be 32 lowercase letters (a–p) from chrome://extensions.");
      return;
    }
    const { id, persisted } = saveExtensionId(trimmed);
    setExtensionId(id);
    setIdInput(id);
    setIdError(null);
    setShowConfigForm(false);
    const msg = persisted
      ? "Extension ID saved. Click Sync Now to run a capture."
      : "Extension ID set for this session only (browser storage is unavailable, so it will not survive a reload).";
    setNoticeText(msg);
    setLiveStatusMessage(msg);
  };

  const handleClearExtensionId = () => {
    clearSavedExtensionId();
    const envFallback = resolveExtensionId();
    setExtensionId(envFallback);
    setIdInput(envFallback ?? "");
    setIdError(null);
    setShowConfigForm(false);
    setNoticeText("Saved Extension ID cleared.");
  };

  const titleName = formatCharacterName(mainChar);

  return (
    <>
      <header className="app-header">
        <div className="brand-block">
          <div className="brand-eyebrow">
            SF6 Ranked Analytics · CFN {cfnId} · {activeCharLabel}
          </div>
          <h1>{titleName} Ranked Tracker</h1>
        </div>

        <div className="header-actions">
          <div className={badgeClass} title={exactSyncedTitle}>
            <span className="status-dot" aria-hidden="true" />
            <span className="tabular-nums">
              {apiError
                ? "Worker API error"
                : !health && loading
                  ? "Connecting to Worker…"
                  : `Last synced ${relativeSyncedLabel}`}
            </span>
          </div>

          <button
            type="button"
            className="btn-primary sync-btn"
            disabled={syncing}
            onClick={() => void handleSyncNow()}
          >
            {syncing ? "Syncing…" : "Sync Now"}
          </button>

          {messagingAvailable && !showConfigForm && (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setShowConfigForm(true)}
              aria-label="Configure Chrome Extension ID"
            >
              {extensionId ? "Extension" : "Link Extension"}
            </button>
          )}
        </div>
      </header>

      <div role="status" className="sr-only">
        {liveStatusMessage}
      </div>

      {progressText && (
        <div className="sync-notice tabular-nums">
          <span>{progressText}</span>
        </div>
      )}

      {authRequired && (
        <div role="alert" className="sync-alert">
          <div>
            <strong>Buckler session expired.</strong> Sign in to Capcom ID on Buckler&apos;s Boot
            Camp and your pending sync will resume automatically.
          </div>
          <a
            href={bucklerLoginUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="btn-secondary sync-alert-link"
          >
            Open Buckler Login
          </a>
        </div>
      )}

      {noticeText && (
        <div className="sync-notice">
          <span>{noticeText}</span>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setNoticeText(null)}
            aria-label="Dismiss sync notice"
          >
            Dismiss
          </button>
        </div>
      )}

      {showConfigForm && (
        <section aria-label="Chrome Extension Connection" className="sync-setup-panel">
          <form className="sync-setup-form" onSubmit={handleSaveExtensionId}>
            <div className="filter-group sync-setup-field">
              <label htmlFor={extIdInputId}>Chrome Extension ID (from chrome://extensions)</label>
              <input
                id={extIdInputId}
                type="text"
                value={idInput}
                placeholder="e.g. abcdefghijklmnopabcdefghijklmnop"
                aria-invalid={idError !== null ? "true" : undefined}
                aria-describedby={idError !== null ? extIdErrorId : undefined}
                onChange={(e) => {
                  setIdInput(e.target.value);
                  if (idError) setIdError(null);
                }}
              />
              {idError && (
                <span id={extIdErrorId} className="tone-loss sync-field-error">
                  {idError}
                </span>
              )}
            </div>

            <div className="sync-setup-actions">
              <button type="submit" className="btn-primary">
                Save ID
              </button>
              <button type="button" className="btn-secondary" onClick={handleClearExtensionId}>
                Clear
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  setShowConfigForm(false);
                  setIdError(null);
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        </section>
      )}
    </>
  );
}
