import { useEffect, useId, useState, type FormEvent } from "react";
import {
  formatCharacterName,
  formatRelativeTimeAgo,
  formatUnixDateTime,
} from "../analytics/math";
import {
  clearSavedExtensionId,
  getExtensionStatus,
  isChromeExtensionMessagingAvailable,
  isValidExtensionId,
  resolveExtensionId,
  saveExtensionId,
  triggerExtensionSync,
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

  const healthSyncMs =
    health?.lastSyncedAt !== null && health?.lastSyncedAt !== undefined
      ? health.lastSyncedAt * 1000
      : null;
  const extSyncMs = extStatus?.lastSuccessSyncAt ?? null;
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

      if (result.ok) {
        setAuthRequired(false);
        setProgressText(null);
        setNowMs(Date.now());
        const inserted = result.status?.lastSync?.insertedCount;
        const collected = result.status?.lastSync?.collectedCount ?? 0;
        const msg =
          inserted !== undefined && inserted > 0
            ? `Synced ${inserted} new ${inserted === 1 ? "match" : "matches"}.`
            : collected > 0
              ? `Sync complete (${collected} checked, all up to date).`
              : "Already up to date.";
        setNoticeText(msg);
        setLiveStatusMessage(msg);
        onSyncComplete();
      } else if (result.authRequired || result.status?.authRequired) {
        setAuthRequired(true);
        setProgressText(null);
      } else {
        setProgressText(null);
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
    const saved = saveExtensionId(trimmed);
    setExtensionId(saved);
    setIdInput(saved);
    setIdError(null);
    setShowConfigForm(false);
    setNoticeText("Extension ID saved. Click Sync Now to run a capture.");
    setLiveStatusMessage("Extension ID saved.");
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
