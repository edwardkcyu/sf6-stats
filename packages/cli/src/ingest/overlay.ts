import type { Database } from "bun:sqlite";
import {
  CHARACTER_DISPLAY_NAMES,
  DEFAULT_MAIN_CHAR,
  MATCH_RESULT,
  normalizeCharacterSlug,
  type CharacterSlug,
  type ControlType,
  type MatchResult,
} from "@sf6-stats/shared";

/** Default polling interval (ms) for the OBS Browser Source overlay widget. */
export const DEFAULT_OVERLAY_POLL_MS = 3000;

/** Minimum allowed polling interval (ms) for `/overlay`. */
export const MIN_OVERLAY_POLL_MS = 1000;

/** Maximum allowed polling interval (ms) for `/overlay`. */
export const MAX_OVERLAY_POLL_MS = 60000;

/** Visual theme for the OBS Browser Source overlay. */
export type OverlayTheme = "dark" | "transparent";

/** Options controlling `getOverlaySnapshot`. */
export interface GetOverlaySnapshotOptions {
  charId?: string;
  phaseId?: number;
}

/** Trailing consecutive result streak inside the active session. */
export interface OverlayStreak {
  type: "W" | "L" | "D";
  count: number;
}

/** Sanitized last-match summary for live OBS streaming (omits opponent name and notes). */
export interface OverlayLastMatch {
  replayId: string;
  playedAt: number;
  oppCharId: string;
  oppCharDisplayName: string;
  oppControlType: ControlType;
  result: MatchResult;
  roundsWon: number;
  roundsLost: number;
  mrDelta: number | null;
}

/** Public session snapshot served by `GET /overlay/data` and embedded in `GET /overlay`. */
export interface OverlaySessionSnapshot {
  status: "active" | "empty";
  charId: string;
  charDisplayName: string;
  sessionId: string | null;
  phaseId: number | null;
  phaseName: string | null;
  matchesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  winRatePct: number | null;
  ratingType: "MR" | "LP" | null;
  startMr: number | null;
  currentMr: number | null;
  peakMr: number | null;
  netMr: number | null;
  unsettledLastMrMatch: boolean;
  startLp: number | null;
  currentLp: number | null;
  netLp: number | null;
  streak: OverlayStreak | null;
  lastMatch: OverlayLastMatch | null;
}

/** Options controlling `renderOverlayHtml`. */
export interface RenderOverlayOptions {
  pollMs?: number;
  theme?: OverlayTheme;
  dataEndpoint?: string;
}

/** Rendered HTML document and per-request CSP header for `GET /overlay`. */
export interface RenderedOverlayResponse {
  html: string;
  csp: string;
  nonce: string;
}

interface SessionRow {
  session_id: string;
  phase_id: number;
  started_at: number;
  ended_at: number;
  matches_played: number;
  wins: number;
  losses: number;
  start_mr: number | null;
  end_mr: number | null;
  peak_mr: number | null;
  mr_delta: number | null;
}

interface OverlayMatchRow {
  replay_id: string;
  played_at: number;
  my_char_id: string;
  result: MatchResult;
  rounds_won: number;
  rounds_lost: number;
  rating_type: "MR" | "LP";
  my_mr_before: number | null;
  my_mr_after: number | null;
  mr_delta: number | null;
  my_lp_before: number | null;
  my_lp_after: number | null;
  opp_char_id: string;
  opp_control_type: ControlType;
}

function formatCharDisplayName(slug: string): string {
  if (slug === "all") {
    return "All Characters";
  }
  if (Object.hasOwn(CHARACTER_DISPLAY_NAMES, slug)) {
    return CHARACTER_DISPLAY_NAMES[slug as CharacterSlug];
  }
  return slug;
}

function calcPct(numerator: number, denominator: number): number | null {
  if (denominator <= 0) {
    return null;
  }
  return Math.round((numerator / denominator) * 1000) / 10;
}

function resultToCode(result: MatchResult): "W" | "L" | "D" {
  if (result === MATCH_RESULT.WIN) {
    return "W";
  }
  if (result === MATCH_RESULT.LOSS) {
    return "L";
  }
  return "D";
}

function selectLatestSession(
  db: Database,
  charFilter: string | null,
  phaseFilter: number | null,
): SessionRow | null {
  if (charFilter !== null) {
    return db
      .query<SessionRow, [string, number | null]>(
        `SELECT s.session_id, s.phase_id, s.started_at, s.ended_at, s.matches_played,
                s.wins, s.losses, s.start_mr, s.end_mr, s.peak_mr, s.mr_delta
         FROM sessions s
         WHERE (?2 IS NULL OR s.phase_id = ?2)
           AND EXISTS (
             SELECT 1
             FROM matches m
             WHERE m.session_id = s.session_id AND m.my_char_id = ?1
           )
         ORDER BY s.ended_at DESC, s.started_at DESC
         LIMIT 1`,
      )
      .get(charFilter, phaseFilter);
  }

  return db
    .query<SessionRow, [number | null]>(
      `SELECT session_id, phase_id, started_at, ended_at, matches_played,
              wins, losses, start_mr, end_mr, peak_mr, mr_delta
       FROM sessions
       WHERE (?1 IS NULL OR phase_id = ?1)
       ORDER BY ended_at DESC, started_at DESC
       LIMIT 1`,
    )
    .get(phaseFilter);
}

/**
 * Queries SQLite for the latest session snapshot suitable for live OBS streaming.
 * Strictly omits private notes, focus goals, and opponent fighter names.
 */
export function getOverlaySnapshot(
  db: Database,
  options: GetOverlaySnapshotOptions = {},
): OverlaySessionSnapshot {
  const rawChar = options.charId?.trim();
  const isAllChars = rawChar?.toLowerCase() === "all";
  const normalizedChar =
    rawChar === undefined || rawChar.length === 0
      ? DEFAULT_MAIN_CHAR
      : isAllChars
        ? "all"
        : (normalizeCharacterSlug(rawChar) ?? rawChar.toLowerCase());
  const charFilter = isAllChars ? null : normalizedChar;
  const phaseFilter = options.phaseId ?? null;

  const session = selectLatestSession(db, charFilter, phaseFilter);
  if (session === null) {
    return {
      status: "empty",
      charId: normalizedChar,
      charDisplayName: formatCharDisplayName(normalizedChar),
      sessionId: null,
      phaseId: phaseFilter,
      phaseName: null,
      matchesPlayed: 0,
      wins: 0,
      losses: 0,
      draws: 0,
      winRatePct: null,
      ratingType: null,
      startMr: null,
      currentMr: null,
      peakMr: null,
      netMr: null,
      unsettledLastMrMatch: false,
      startLp: null,
      currentLp: null,
      netLp: null,
      streak: null,
      lastMatch: null,
    };
  }

  const phase = db
    .query<{ name: string }, [number]>("SELECT name FROM phases WHERE phase_id = ?1 LIMIT 1")
    .get(session.phase_id);

  const matches =
    charFilter !== null
      ? db
          .query<OverlayMatchRow, [string, string]>(
            `SELECT replay_id, played_at, my_char_id, result, rounds_won, rounds_lost,
                    rating_type, my_mr_before, my_mr_after, mr_delta,
                    my_lp_before, my_lp_after, opp_char_id, opp_control_type
             FROM matches
             WHERE session_id = ?1 AND my_char_id = ?2
             ORDER BY played_at ASC, replay_id ASC`,
          )
          .all(session.session_id, charFilter)
      : db
          .query<OverlayMatchRow, [string]>(
            `SELECT replay_id, played_at, my_char_id, result, rounds_won, rounds_lost,
                    rating_type, my_mr_before, my_mr_after, mr_delta,
                    my_lp_before, my_lp_after, opp_char_id, opp_control_type
             FROM matches
             WHERE session_id = ?1
             ORDER BY played_at ASC, replay_id ASC`,
          )
          .all(session.session_id);

  let wins = 0;
  let losses = 0;
  let draws = 0;
  const mrMatches: OverlayMatchRow[] = [];
  const lpMatches: OverlayMatchRow[] = [];

  for (const m of matches) {
    if (m.result === MATCH_RESULT.WIN) {
      wins += 1;
    } else if (m.result === MATCH_RESULT.LOSS) {
      losses += 1;
    } else {
      draws += 1;
    }
    if (m.rating_type === "MR") {
      mrMatches.push(m);
    } else {
      lpMatches.push(m);
    }
  }

  let streak: OverlayStreak | null = null;
  const lastRow = matches[matches.length - 1];
  if (lastRow !== undefined) {
    const targetCode = resultToCode(lastRow.result);
    let count = 0;
    for (let i = matches.length - 1; i >= 0; i -= 1) {
      const m = matches[i]!;
      if (resultToCode(m.result) !== targetCode) {
        break;
      }
      count += 1;
    }
    streak = { type: targetCode, count };
  }

  let startMr: number | null = session.start_mr;
  let currentMr: number | null = session.end_mr;
  let peakMr: number | null = session.peak_mr;
  let netMr: number | null = session.mr_delta;
  let unsettledLastMrMatch = false;

  if (mrMatches.length > 0) {
    const firstMr = mrMatches[0]!;
    const lastMr = mrMatches[mrMatches.length - 1]!;
    unsettledLastMrMatch = lastMr.my_mr_after === null;

    if (isAllChars || charFilter !== null) {
      startMr = firstMr.my_mr_before ?? firstMr.my_mr_after;
      currentMr = lastMr.my_mr_after ?? lastMr.my_mr_before;
      let computedPeak: number | null = null;
      let deltaSum = 0;
      let hasDelta = false;
      for (const m of mrMatches) {
        for (const val of [m.my_mr_before, m.my_mr_after]) {
          if (val !== null) {
            computedPeak = computedPeak === null ? val : Math.max(computedPeak, val);
          }
        }
        if (m.mr_delta !== null) {
          deltaSum += m.mr_delta;
          hasDelta = true;
        }
      }
      peakMr = computedPeak;
      netMr = hasDelta
        ? deltaSum
        : startMr !== null && currentMr !== null
          ? currentMr - startMr
          : null;
    }
  } else {
    startMr = null;
    currentMr = null;
    peakMr = null;
    netMr = null;
  }

  const firstLp = lpMatches[0];
  const lastLp = lpMatches[lpMatches.length - 1];
  const startLp = firstLp !== undefined ? (firstLp.my_lp_before ?? firstLp.my_lp_after) : null;
  const currentLp = lastLp !== undefined ? (lastLp.my_lp_after ?? lastLp.my_lp_before) : null;
  const netLp = startLp !== null && currentLp !== null ? currentLp - startLp : null;

  const ratingType: "MR" | "LP" | null =
    lastRow?.rating_type ?? (mrMatches.length > 0 ? "MR" : lpMatches.length > 0 ? "LP" : null);

  const effectiveCharId =
    isAllChars && lastRow !== undefined ? "all" : (lastRow?.my_char_id ?? normalizedChar);

  const lastMatch: OverlayLastMatch | null =
    lastRow !== undefined
      ? {
          replayId: lastRow.replay_id,
          playedAt: lastRow.played_at,
          oppCharId: lastRow.opp_char_id,
          oppCharDisplayName: formatCharDisplayName(lastRow.opp_char_id),
          oppControlType: lastRow.opp_control_type,
          result: lastRow.result,
          roundsWon: lastRow.rounds_won,
          roundsLost: lastRow.rounds_lost,
          mrDelta: lastRow.mr_delta,
        }
      : null;

  return {
    status: "active",
    charId: effectiveCharId,
    charDisplayName: formatCharDisplayName(effectiveCharId),
    sessionId: session.session_id,
    phaseId: session.phase_id,
    phaseName: phase?.name ?? `Phase ${session.phase_id}`,
    matchesPlayed: matches.length,
    wins,
    losses,
    draws,
    winRatePct: calcPct(wins, matches.length),
    ratingType,
    startMr,
    currentMr,
    peakMr,
    netMr,
    unsettledLastMrMatch,
    startLp,
    currentLp,
    netLp,
    streak,
    lastMatch,
  };
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64");
}

function clampPollMs(pollMs: number | undefined): number {
  if (pollMs === undefined || !Number.isFinite(pollMs)) {
    return DEFAULT_OVERLAY_POLL_MS;
  }
  return Math.min(MAX_OVERLAY_POLL_MS, Math.max(MIN_OVERLAY_POLL_MS, Math.round(pollMs)));
}

function formatSignedDeltaText(delta: number | null, unit: string): string {
  if (delta === null) {
    return `-- ${unit}`;
  }
  const sign = delta > 0 ? "+" : "";
  return `${sign}${delta} ${unit}`;
}

function formatControlShort(controlType: ControlType): string {
  if (controlType === "modern") {
    return "M";
  }
  if (controlType === "dynamic") {
    return "D";
  }
  return "C";
}

function formatRecordText(snapshot: OverlaySessionSnapshot): string {
  if (snapshot.status === "empty") {
    return "0-0";
  }
  return snapshot.draws > 0
    ? `${snapshot.wins}-${snapshot.losses}-${snapshot.draws}`
    : `${snapshot.wins}-${snapshot.losses}`;
}

function formatWinRateText(snapshot: OverlaySessionSnapshot): string {
  return snapshot.winRatePct === null ? "--" : `${snapshot.winRatePct.toFixed(1)}%`;
}

function formatRatingText(snapshot: OverlaySessionSnapshot): string {
  if (snapshot.status === "empty") {
    return "No session";
  }
  if (snapshot.ratingType === "LP" && snapshot.currentLp !== null) {
    return `${snapshot.currentLp} LP`;
  }
  if (snapshot.currentMr !== null) {
    return `${snapshot.currentMr} MR`;
  }
  return "-- MR";
}

function formatDeltaText(snapshot: OverlaySessionSnapshot): string {
  if (snapshot.status === "empty") {
    return "--";
  }
  if (snapshot.ratingType === "LP") {
    return formatSignedDeltaText(snapshot.netLp, "LP");
  }
  return formatSignedDeltaText(snapshot.netMr, "MR");
}

function getDeltaTone(snapshot: OverlaySessionSnapshot): "pos" | "neg" | "flat" {
  const val = snapshot.ratingType === "LP" ? snapshot.netLp : snapshot.netMr;
  if (val === null || val === 0) {
    return "flat";
  }
  return val > 0 ? "pos" : "neg";
}

function formatStreakText(snapshot: OverlaySessionSnapshot): string {
  if (snapshot.streak === null) {
    return "--";
  }
  return `${snapshot.streak.type}${snapshot.streak.count}`;
}

function formatLastMatchText(snapshot: OverlaySessionSnapshot): string {
  if (snapshot.lastMatch === null) {
    return "Waiting for match...";
  }
  const m = snapshot.lastMatch;
  const code = resultToCode(m.result);
  const mrPart = m.mrDelta !== null ? ` (${m.mrDelta > 0 ? "+" : ""}${m.mrDelta} MR)` : "";
  return `${code} vs ${m.oppCharDisplayName} (${formatControlShort(m.oppControlType)}) ${m.roundsWon}-${m.roundsLost}${mrPart}`;
}

/**
 * Renders the self-contained OBS Browser Source HTML widget with a strict per-request
 * cryptographic CSP nonce and DOM-safe `textContent` polling updates.
 */
export function renderOverlayHtml(
  snapshot: OverlaySessionSnapshot,
  options: RenderOverlayOptions = {},
): RenderedOverlayResponse {
  const nonce = generateNonce();
  const pollMs = clampPollMs(options.pollMs);
  const theme: OverlayTheme = options.theme === "transparent" ? "transparent" : "dark";
  const dataEndpoint = options.dataEndpoint ?? "/overlay/data";

  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' 'strict-dynamic'`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "require-trusted-types-for 'script'",
  ].join("; ");

  const phaseLabel =
    snapshot.phaseName ?? (snapshot.phaseId !== null ? `Phase ${snapshot.phaseId}` : "Ranked");
  const deltaTone = getDeltaTone(snapshot);
  const recordText = formatRecordText(snapshot);
  const winRateText = formatWinRateText(snapshot);
  const ratingText = formatRatingText(snapshot);
  const deltaText = formatDeltaText(snapshot);
  const streakText = formatStreakText(snapshot);
  const lastMatchText = formatLastMatchText(snapshot);
  const peakText = snapshot.peakMr !== null ? `Peak ${snapshot.peakMr}` : "";

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>SF6 Session Overlay</title>
  <style nonce="${nonce}">
    @layer base, card;

    :root {
      color-scheme: dark;
      --overlay-bg: rgba(15, 23, 42, 0.88);
      --overlay-border: rgba(148, 163, 184, 0.35);
      --overlay-text: #f8fafc;
      --overlay-muted: #cbd5e1;
      --overlay-accent: #38bdf8;
      --overlay-pos: #4ade80;
      --overlay-neg: #f87171;
      --overlay-flat: #e2e8f0;
      --overlay-radius: 12px;
      --overlay-font: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    }

    @layer base {
      html,
      body {
        margin: 0;
        padding: 0;
        background: transparent;
        color: var(--overlay-text);
        font-family: var(--overlay-font);
        font-variant-numeric: tabular-nums;
      }
    }

    @layer card {
      .overlay-card {
        display: inline-flex;
        flex-direction: column;
        gap: 0.45rem;
        min-inline-size: 19rem;
        max-inline-size: 26rem;
        padding-block: 0.75rem;
        padding-inline: 1rem;
        border-radius: var(--overlay-radius);
        border: 1px solid var(--overlay-border);
        background: var(--overlay-bg);
        color: var(--overlay-text);
        box-shadow: 0 8px 24px rgba(2, 6, 23, 0.45);
      }

      .overlay-card[data-theme="transparent"] {
        background: rgba(2, 6, 23, 0.45);
        border-color: rgba(248, 250, 252, 0.25);
        box-shadow: none;
        text-shadow: 0 1px 3px rgba(0, 0, 0, 0.9);
      }

      .overlay-header {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 0.75rem;
        font-size: 0.8rem;
        color: var(--overlay-muted);
        letter-spacing: 0.02em;
      }

      .overlay-title {
        font-weight: 700;
        color: var(--overlay-accent);
        text-transform: uppercase;
      }

      .overlay-metrics {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 1rem;
      }

      .overlay-record {
        font-size: 1.55rem;
        font-weight: 800;
        line-height: 1.1;
      }

      .overlay-winrate {
        font-size: 0.9rem;
        font-weight: 600;
        color: var(--overlay-muted);
        margin-inline-start: 0.35rem;
      }

      .overlay-mr-group {
        text-align: end;
      }

      .overlay-delta {
        font-size: 1.35rem;
        font-weight: 800;
        line-height: 1.1;
      }

      .overlay-delta[data-tone="pos"] {
        color: var(--overlay-pos);
      }

      .overlay-delta[data-tone="neg"] {
        color: var(--overlay-neg);
      }

      .overlay-delta[data-tone="flat"] {
        color: var(--overlay-flat);
      }

      .overlay-rating {
        font-size: 0.85rem;
        color: var(--overlay-muted);
      }

      .overlay-footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.75rem;
        padding-block-start: 0.35rem;
        border-block-start: 1px solid rgba(148, 163, 184, 0.22);
        font-size: 0.8rem;
        color: var(--overlay-muted);
      }

      .overlay-streak {
        font-weight: 700;
        color: var(--overlay-text);
      }

      @media (forced-colors: active) {
        .overlay-card,
        .overlay-card[data-theme="transparent"] {
          background: Canvas;
          color: CanvasText;
          border: 2px solid CanvasText;
          box-shadow: none;
          text-shadow: none;
        }

        .overlay-footer {
          border-block-start: 1px solid CanvasText;
        }
      }
    }
  </style>
</head>
<body>
  <main
    id="overlay-card"
    class="overlay-card"
    data-theme="${escapeHtml(theme)}"
    data-endpoint="${escapeHtml(dataEndpoint)}"
    data-poll-ms="${pollMs}"
    aria-live="polite"
  >
    <div class="overlay-header">
      <span id="overlay-title" class="overlay-title">${escapeHtml(snapshot.charDisplayName)} · ${escapeHtml(phaseLabel)}</span>
      <span id="overlay-peak">${escapeHtml(peakText)}</span>
    </div>
    <div class="overlay-metrics">
      <div>
        <span id="overlay-record" class="overlay-record">${escapeHtml(recordText)}</span>
        <span id="overlay-winrate" class="overlay-winrate">${escapeHtml(winRateText)}</span>
      </div>
      <div class="overlay-mr-group">
        <div id="overlay-delta" class="overlay-delta" data-tone="${deltaTone}">${escapeHtml(deltaText)}</div>
        <div id="overlay-rating" class="overlay-rating">${escapeHtml(ratingText)}</div>
      </div>
    </div>
    <div class="overlay-footer">
      <span id="overlay-last">${escapeHtml(lastMatchText)}</span>
      <span id="overlay-streak" class="overlay-streak">${escapeHtml(streakText)}</span>
    </div>
  </main>
  <script nonce="${nonce}">
    (() => {
      const card = document.getElementById("overlay-card");
      if (!card) return;
      const endpoint = card.dataset.endpoint || "/overlay/data";
      const parsedPoll = Number(card.dataset.pollMs || "3000");
      const pollMs = Number.isFinite(parsedPoll) ? Math.max(1000, Math.min(60000, parsedPoll)) : 3000;

      const titleEl = document.getElementById("overlay-title");
      const peakEl = document.getElementById("overlay-peak");
      const recordEl = document.getElementById("overlay-record");
      const winrateEl = document.getElementById("overlay-winrate");
      const deltaEl = document.getElementById("overlay-delta");
      const ratingEl = document.getElementById("overlay-rating");
      const lastEl = document.getElementById("overlay-last");
      const streakEl = document.getElementById("overlay-streak");

      function fmtSigned(val, unit) {
        if (val === null || val === undefined) return "-- " + unit;
        return (val > 0 ? "+" : "") + val + " " + unit;
      }

      function ctrlShort(ctrl) {
        if (ctrl === "modern") return "M";
        if (ctrl === "dynamic") return "D";
        return "C";
      }

      function applySnapshot(s) {
        if (!s || typeof s !== "object") return;
        const phaseText = s.phaseName || (s.phaseId !== null && s.phaseId !== undefined ? "Phase " + s.phaseId : "Ranked");
        if (titleEl) titleEl.textContent = s.charDisplayName + " · " + phaseText;
        if (peakEl) peakEl.textContent = s.peakMr !== null && s.peakMr !== undefined ? "Peak " + s.peakMr : "";

        if (recordEl) {
          recordEl.textContent = s.status === "empty"
            ? "0-0"
            : (s.draws > 0 ? s.wins + "-" + s.losses + "-" + s.draws : s.wins + "-" + s.losses);
        }
        if (winrateEl) {
          winrateEl.textContent = typeof s.winRatePct === "number" ? s.winRatePct.toFixed(1) + "%" : "--";
        }

        const isLp = s.ratingType === "LP";
        const deltaVal = isLp ? s.netLp : s.netMr;
        if (deltaEl) {
          deltaEl.textContent = s.status === "empty" ? "--" : fmtSigned(deltaVal, isLp ? "LP" : "MR");
          deltaEl.dataset.tone = deltaVal === null || deltaVal === undefined || deltaVal === 0 ? "flat" : (deltaVal > 0 ? "pos" : "neg");
        }
        if (ratingEl) {
          if (s.status === "empty") {
            ratingEl.textContent = "No session";
          } else if (isLp && s.currentLp !== null && s.currentLp !== undefined) {
            ratingEl.textContent = s.currentLp + " LP";
          } else if (s.currentMr !== null && s.currentMr !== undefined) {
            ratingEl.textContent = s.currentMr + " MR";
          } else {
            ratingEl.textContent = "-- MR";
          }
        }

        if (lastEl) {
          if (!s.lastMatch) {
            lastEl.textContent = "Waiting for match...";
          } else {
            const m = s.lastMatch;
            const resCode = m.result === 1 ? "W" : (m.result === 0 ? "L" : "D");
            const mrSuffix = typeof m.mrDelta === "number"
              ? " (" + (m.mrDelta > 0 ? "+" : "") + m.mrDelta + " MR)"
              : "";
            lastEl.textContent = resCode + " vs " + m.oppCharDisplayName + " (" + ctrlShort(m.oppControlType) + ") " + m.roundsWon + "-" + m.roundsLost + mrSuffix;
          }
        }

        if (streakEl) {
          streakEl.textContent = s.streak ? (s.streak.type + s.streak.count) : "--";
        }
      }

      let inFlight = false;
      async function refresh() {
        if (inFlight) return;
        inFlight = true;
        try {
          const res = await fetch(endpoint, { cache: "no-store" });
          if (res.ok) {
            const data = await res.json();
            applySnapshot(data);
          }
        } catch {
          // Keep last known snapshot rendered during transient server restarts.
        } finally {
          inFlight = false;
        }
      }

      window.setInterval(refresh, pollMs);
    })();
  </script>
</body>
</html>
`;

  return { html, csp, nonce };
}
