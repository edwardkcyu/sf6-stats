import type { ExtensionStatusSnapshot } from "./chrome-api";

export interface RunTimestampDisplay {
  text: string;
  iso: string | null;
  title: string;
  tone: "default" | "muted" | "warn";
}

export interface RunTimestampsView {
  lastRun: RunTimestampDisplay;
  nextRun: RunTimestampDisplay;
}

/** Formats an epoch-ms timestamp into a compact localized date/time string for the popup. */
export function formatRunTimestamp(
  timestampMs: number,
  locale?: string,
  timeZone?: string,
): string {
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    ...(timeZone ? { timeZone } : {}),
  }).format(new Date(timestampMs));
}

function formatFullTimestamp(
  timestampMs: number,
  locale?: string,
  timeZone?: string,
): string {
  return new Date(timestampMs).toLocaleString(locale, timeZone ? { timeZone } : undefined);
}

/** Builds display labels, ISO datetimes, and hover tooltips for Last Run and Next Run. */
export function describeRunTimestamps(
  status: ExtensionStatusSnapshot,
  locale?: string,
  timeZone?: string,
): RunTimestampsView {
  const lastRunTs = status.lastSync?.completedAt ?? status.autoSync.lastSuccessSyncAt;
  const lastRun: RunTimestampDisplay =
    lastRunTs !== null
      ? {
          text: formatRunTimestamp(lastRunTs, locale, timeZone),
          iso: new Date(lastRunTs).toISOString(),
          title: formatFullTimestamp(lastRunTs, locale, timeZone),
          tone: "default",
        }
      : {
          text: "Never",
          iso: null,
          title: "",
          tone: "muted",
        };

  let nextRun: RunTimestampDisplay;
  if (status.autoSync.authRequired) {
    nextRun = {
      text: "Paused (auth)",
      iso: null,
      title: "Sign in to Buckler to resume scheduled syncs",
      tone: "warn",
    };
  } else if (!status.settings.autoSyncEnabled) {
    nextRun = {
      text: "Manual only",
      iso: null,
      title: "Daily Auto-Sync is disabled in Settings",
      tone: "muted",
    };
  } else if (status.nextScheduledSyncAt !== null) {
    const nextFull = formatFullTimestamp(status.nextScheduledSyncAt, locale, timeZone);
    const alarmSuffix =
      status.nextAlarmAt !== null && status.nextAlarmAt !== status.nextScheduledSyncAt
        ? ` (hourly check: ${formatFullTimestamp(status.nextAlarmAt, locale, timeZone)})`
        : "";
    nextRun = {
      text: formatRunTimestamp(status.nextScheduledSyncAt, locale, timeZone),
      iso: new Date(status.nextScheduledSyncAt).toISOString(),
      title: `Next sync: ${nextFull}${alarmSuffix}`,
      tone: "default",
    };
  } else {
    nextRun = {
      text: "Pending",
      iso: null,
      title: "",
      tone: "muted",
    };
  }

  return { lastRun, nextRun };
}
