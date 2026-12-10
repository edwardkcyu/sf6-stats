# Automated Sync Architecture Research & Plan

> **Spec Status**: ✅ Done  
> **Spec Progress**: 4 / 4 PRs merged (PR A, PR B, PR C, PR D complete) · Last updated: 2026-12-10  
> **Spec Index**: [spec/README.md](./README.md) · **Related Specs**: [PLAN.md](./PLAN.md), [PLAY_STATS_MR_PLAN.md](./PLAY_STATS_MR_PLAN.md), [GAME_HISTORY_PLAN.md](./GAME_HISTORY_PLAN.md)

> **Target Profile**: CFN `1155748759` · Primary Character: `ryu` (`character_id: 1`)  
> **Scope**: Eliminating manual sync steps while keeping `$0/month` free-tier hosting, no per-sync GitHub pushes, daily + on-demand sync, and a focused **Match History + MR/LP Score Chart** dashboard.

---

## 1. Executive Summary & Recommendation

### Current Manual Workflow (4 Friction Points)
Today's local-first pipeline requires four manual actions for every sync:

1. **Start the local ingest server**: Run `bun run sf6 listen` ([`packages/cli/src/ingest/server.ts`](../packages/cli/src/ingest/server.ts)), which binds `http://127.0.0.1:47654` and accepts `GET /health`, `GET /known-replays`, and `POST /ingest`.
2. **Navigate to Buckler's Boot Camp**: Open `https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank` in Chrome so [`packages/extension/src/content.ts`](../packages/extension/src/content.ts) can read `#__NEXT_DATA__` and issue same-origin fetches.
3. **Click the Chrome extension popup**: Trigger `START_SYNC` in [`packages/extension/src/background.ts`](../packages/extension/src/background.ts) and [`packages/extension/src/sync.ts`](../packages/extension/src/sync.ts) to paginate `_next/data/.../battlelog/rank.json` and `/play.json`, then post to `127.0.0.1:47654/ingest`.
4. **Export & push to GitHub**: Run `bun run sf6 sync --push` ([`packages/cli/src/commands/sync.ts`](../packages/cli/src/commands/sync.ts)) to rebuild `data/export/matches.parquet` and `data/export/summary.json`, open a `data-sync-*` PR against protected `main`, merge it, and wait for [`.github/workflows/deploy-pages.yml`](../.github/workflows/deploy-pages.yml) to rebuild and deploy GitHub Pages.

### Recommended Solution: Option 1 (Extension -> Cloudflare Worker + Static Assets + D1)
Replace the local loopback server, Parquet export, and per-sync GitHub PRs with a **direct Chrome MV3 Extension -> Cloudflare Worker (API + Static Assets) + D1 (serverless SQLite)** pipeline:

- **Zero local daemon**: `background.ts` fetches Buckler directly using Chrome's existing cookie jar (`credentials: "include"` + `host_permissions`) — no Buckler tab needs to be open.
- **Zero GitHub pushes per sync**: New matches are `POST`ed directly to a Cloudflare Worker (`POST /api/ingest`) backed by Cloudflare D1. GitHub is only touched when UI or Worker code changes.
- **$0/month with no credit card required**: Cloudflare Workers Free + Workers Static Assets + D1 Free require **no payment method** (unlike Cloudflare R2, which requires a credit card/PayPal on file). Static asset requests are free and unlimited and do not count toward the 100k/day Worker limit.
- **Same-origin single deployment**: Managed via `packages/worker/wrangler.jsonc` + D1 SQL migrations inside the existing **TypeScript + Bun** monorepo. One `wrangler deploy` serves `packages/web/dist` at `/` and `/api/*` from the same origin (zero CORS for dashboard reads).
- **Daily + on-demand sync**: `chrome.alarms` runs an automatic daily catch-up sync (resilient to Mac sleep), while a toolbar click, keyboard shortcut, or **"Sync Now"** button inside the web dashboard triggers an instant on-demand sync.
- **Leaner frontend**: Dropping the 7 unused analytical views and serving JSON directly from D1 removes `@duckdb/duckdb-wasm` (~15 MB WASM/worker bundle) and `matches.parquet` entirely, leaving a fast **Match History + MR/LP Score Chart** app.

### The One Irreducible Buckler Constraint
Capcom does not offer a public API for Ranked battlelogs, and Capcom ID session cookies (`buckler_id`, `buckler_r_id`, `buckler_praise_date`) expire periodically (typically days to weeks). Automation runs **zero-touch daily until the session expires**, at which point Chrome fires a `chrome.notifications` alert with a 1-click button to re-authenticate on Buckler; once logged in, the pending sync resumes automatically.

---

## 2. The Core Constraint: Buckler's Boot Camp Auth & Capture Mechanics

### Internal Next.js Routes Used by `sf6-stats`
As documented in [`packages/extension/src/parser.ts`](../packages/extension/src/parser.ts) and [`.agents/skills/sf6-buckler-domain/references/buckler-field-map.md`](../.agents/skills/sf6-buckler-domain/references/buckler-field-map.md), `sf6-stats` relies on two authenticated Next.js data endpoints:

- **Ranked Battlelog**:
  `https://www.streetfighter.com/6/buckler/_next/data/<buildId>/en/profile/1155748759/battlelog/rank.json?sid=1155748759&page=<1..10>`
- **Per-Character Ratings (`/play`)** for 6-part Elo tail-match MR settlement ([`packages/cli/src/engine/ratings.ts`](../packages/cli/src/engine/ratings.ts)):
  `https://www.streetfighter.com/6/buckler/_next/data/<buildId>/en/profile/1155748759/play.json`

Key operational characteristics:
- **Dynamic `buildId`**: Embedded in `<script id="__NEXT_DATA__">` on Buckler HTML pages; it rotates whenever Capcom deploys a frontend update.
- **100-Match Rolling Window**: Buckler caps Ranked history at 10 pages × 10 matches (~100 matches). A daily sync guarantees zero missed matches unless more than 100 Ranked games are played in a single 24-hour period.
- **Polite Pacing & Early Exit**: `paginateBucklerBattlelog()` in [`packages/extension/src/sync.ts`](../packages/extension/src/sync.ts) enforces `>= 2500ms` base delay + `0–500ms` jitter and stops immediately upon encountering any `replay_id` already present in `knownReplayIds`.

### Why Headless Credential Scrapers Are Disallowed
Programmatically posting Capcom ID credentials from a headless script or cloud server triggers WAF/anti-bot defenses (`403 Invalid state`, `AnomalyDetected`, CSRF/age-gate challenges), violates Capcom's platform terms, and is explicitly prohibited by [`AGENTS.md`](../AGENTS.md) §3 (*"Never build headless credential scrapers or anti-bot/CAPTCHA bypasses against Buckler's Boot Camp; use the user-authenticated browser capture flow"*).

### Compliant Auth Patterns Compared

| Pattern | How Auth Works | Pros | Cons |
| :--- | :--- | :--- | :--- |
| **Chrome MV3 Extension Background Capture (Recommended)** | Extension service worker uses Chrome's existing logged-in cookie jar (`credentials: "include"` + `host_permissions`) | Residential IP; Capcom cookies never leave Chrome; zero manual cookie copying; works across `buildId` rotations | Requires Chrome to be running on your Mac (catches up on wake) |
| **Cloud Cron + Manually Extracted Cookie** | Scheduled cloud job sends `Cookie: buckler_id=...` header stored in cloud secrets | Runs even when Mac is powered off | Datacenter IPs risk WAF blocks; requires manual DevTools cookie extraction whenever session expires; stores sensitive Capcom cookies off-device |

---

## 3. Automating Capture in Chrome MV3 (Zero Manual Navigation, Daily + On-Demand)

### A. Direct Service-Worker Fetch (No Open Buckler Tab Required)
Currently, [`packages/extension/manifest.json`](../packages/extension/manifest.json) already declares `"https://www.streetfighter.com/6/buckler/*"` in `host_permissions`, but [`packages/extension/src/background.ts`](../packages/extension/src/background.ts) looks for an open Buckler tab via `findBucklerTab()` and delegates fetches to `content.ts`.

With `host_permissions` granted, the MV3 service worker can fetch Buckler **directly** without any tab open:

1. **Fetch Battlelog HTML**: `fetch("https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank", { credentials: "include" })`.
2. **Extract `#__NEXT_DATA__`**: Parse the `<script id="__NEXT_DATA__" type="application/json">...</script>` block with `extractNextDataFromHtmlText()` (already in [`packages/extension/src/parser.ts`](../packages/extension/src/parser.ts)) to obtain the live `buildId`, `profileCurrentMr`, and page-1 matches.
3. **Fetch Known Replays**: Call `GET <workerUrl>/api/known-replays?limit=200` with the Bearer `INGEST_TOKEN`.
4. **Paginate & Settle**: Fetch pages `2..10` (early-exiting on the first known `replay_id`) and `/play.json` using `credentials: "include"` and `>= 2500ms` jittered pacing.
5. **Ingest Remotely**: `POST <workerUrl>/api/ingest` with the `BucklerCaptureBatch` JSON payload.

### B. Session Expiry & WAF Detection (No Bypass)
If Buckler returns HTTP `401`/`403`, redirects to a Capcom ID login URL, or returns HTML without `#__NEXT_DATA__` (or non-JSON for `_next/data`):
- Abort the sync immediately without retrying aggressively.
- Set the extension badge to `AUTH` (amber/red).
- Fire a `chrome.notifications.create()` alert (*"Buckler session expired — click to log in and auto-sync"*).
- Clicking the notification opens the Buckler login page in a tab; once `#__NEXT_DATA__` is present again, `content.ts` signals `background.ts` to auto-run the pending sync.

### C. MV3 Service Worker Lifecycle & 30-Second Timeout Engineering
Chrome MV3 service workers are ephemeral and terminate after **30 seconds of inactivity**:
- `setTimeout` / `setInterval` do **not** keep a service worker alive and are lost on termination.
- `chrome.alarms` has a minimum repeating interval of **30 seconds** (`periodInMinutes >= 0.5`).
- **Incremental daily syncs** typically hit `early_exit_known_replay` on page 1 or 2 and finish in **~3–6 seconds**, well inside the 30-second window.
- **Full 10-page backfills** (9–10 paced requests × 2.5–3.0s = **~25–32 seconds**): Every Chrome extension API call (`chrome.storage.session.set(...)` on each page progress update) and active `fetch()` resets the 30-second idle timer, and a single event's total lifetime allows up to 5 minutes when actively making Chrome API calls. Additionally, persisting `lastSyncedReplayId` and progress in `chrome.storage.session` ensures safe recovery if the worker restarts.

### D. Sleep-Resilient Daily Scheduling
If a Mac is asleep at a fixed cron time (e.g., 03:00), a once-per-day alarm can miss or drift. A **heartbeat pattern** solves this cleanly:
- Register `"alarms"` permission in `manifest.json`.
- Create `chrome.alarms.create("sf6-daily-heartbeat", { periodInMinutes: 60 })` on install, and on `chrome.runtime.onStartup` (and service-worker boot) check `chrome.alarms.get("sf6-daily-heartbeat")` and recreate it if missing, in addition to running an immediate sync check.
- On each wake, compare `Date.now() - lastSuccessSyncAt >= 24 * 60 * 60 * 1000` (or check if today's local date has not yet synced after the preferred hour).
- As soon as Chrome is open after a gaming session or Mac wake, the missed daily sync runs automatically.

### E. On-Demand Sync (2 Instant Triggers)
1. **Extension Toolbar / Keyboard Shortcut**: Clicking the extension icon (or pressing a configured `commands` shortcut in `manifest.json`) triggers `START_SYNC` from **any** browser tab — no Buckler tab needed.
2. **Web Dashboard "Sync Now" Button**: Add `externally_connectable` in `manifest.json` for the Worker origin (`https://sf6-stats.<subdomain>.workers.dev/*`). The web UI calls `chrome.runtime.sendMessage(EXTENSION_ID, { type: "START_SYNC" })`, shows live sync progress, and re-fetches `/api/trajectory` + `/api/history` on completion.

---

## 4. Free-Tier Remote Database & Hosting Comparison (Verified 2026 Limits)

| Provider / Service | Engine / Type | Free Tier Limits | Credit Card Required? | Inactivity Pause / Cold Start | Fit for `sf6-stats` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Cloudflare Workers + D1** | Edge compute + Serverless SQLite | **Workers**: 100k req/day, 10 ms CPU/req, 128 MB RAM, 50 subreq/req<br>**D1**: 10 DBs, 500 MB/DB (5 GB total), **5M row reads/day**, **100k row writes/day**, 7-day Time Travel backups | **No** (hard-capped free tier) | None (always warm at edge; 0s pause) | **Best overall.** Near-1:1 SQLite schema compatibility with `schema.sql`, zero card needed, single deployment unit (`wrangler`) |
| **Cloudflare R2** | S3-compatible Object Storage | 10 GB-month storage, 1M Class A writes/mo, 10M Class B reads/mo, **$0 egress** | **Yes** (card or PayPal required for pay-as-you-go overages) | None | Best if keeping static `matches.parquet` + `summary.json` without GitHub pushes, but requires a card |
| **Turso** | Serverless libSQL (SQLite) | 100 DBs, 5 GB storage, 500M row reads/mo | No (for starter free tier) | None | Strong SQLite alternative (`@libsql/client/web`), though still needs a separate API host (e.g. Cloudflare Worker) |
| **Neon** | Serverless PostgreSQL | 100 projects, 1 GB/project, 100 CU-hours/mo, 5 GB egress/mo | No | Scales to zero after 5 min (~few hundred ms cold start; **no** 7-day pause) | Good Postgres option, but requires rewriting SQLite queries to Postgres + separate API/auth proxy |
| **Supabase** | PostgreSQL BaaS + Storage + Edge Functions | 2 projects, 500 MB DB, 1 GB storage, 5 GB egress, unlimited API reqs | No | **Pauses after 7 days of inactivity** (manual unpause required) | Poor fit if taking a 1-week break from SF6 |
| **GitHub Pages / Cloudflare Pages** | Static frontend hosting | Both **$0/month** (Cloudflare Pages: unlimited bandwidth, 500 builds/mo) | No | None | Either works great; only rebuilds when UI code changes |

### Capacity & Headroom Calculation (`sf6-stats` Scale)
Current repository data ([`data/archive/phase_14.jsonl`](../data/archive/phase_14.jsonl) and [`data/export/`](../data/export/)) is tiny:
- **175 matches** ≈ **87 KB** `.jsonl` / **15 KB** `matches.parquet` / **41 KB** `summary.json`.
- Even at **10,000–50,000 matches**, the D1 SQLite database size is **~5–25 MB** (**1–5%** of D1's 500 MB/DB limit).
- **Daily sync writes**: 10–30 new matches + intra-phase rating updates ≈ **< 200 row writes/day** (**0.2%** of D1's 100k writes/day limit).
- **Dashboard reads**: Loading the Score Chart + paginated Match History (25 rows) ≈ **< 2,000 row reads/visit** (**0.04%** of D1's 5M reads/day limit).

---

## 5. Architecture Options Compared

### Option 1 (Recommended): Direct Extension -> Cloudflare Worker (API + Static Assets) + D1

```mermaid
flowchart LR
  Buckler["Buckler Battlelog & /play JSON"] -->|"credentials: include (2.5s+ pacing)"| Ext["Chrome MV3 Extension (alarms + on-demand)"]
  Ext -->|"GET /known-replays & POST /ingest (Bearer token)"| Worker["Cloudflare Worker (API + Static Assets at /)"]
  Worker <-->|"SQLite queries & batch writes"| D1["Cloudflare D1 (500 MB free, no card)"]
  Web["Static Web UI (served from Worker /)"] -->|"Same-origin GET /api/trajectory & /api/history"| Worker
  Web -.->|"externally_connectable (Sync Now)"| Ext
```

- **Eliminates**: `sf6 listen`, opening Buckler manually, clicking the popup manually, `sf6 sync --push`, `matches.parquet`, `@duckdb/duckdb-wasm`, and a separate GitHub Pages deploy for the dashboard.
- **Pros**: No credit card; zero GitHub pushes per sync; same-origin UI + API (zero dashboard CORS); unlimited free static requests; single `wrangler deploy` via `wrangler.jsonc`; works from any browser tab.
- **Cons**: Requires Chrome to be open (or woken) on your Mac for Buckler auth; drops the other 7 analytical views unless re-added later (preserved via `v1.0.0` git tag).

---

### Option 2: macOS `launchd` Daemon + Auto-Export -> Cloudflare R2 -> Existing Parquet Web App

```mermaid
flowchart LR
  Buckler["Buckler Battlelog & /play JSON"] -->|"credentials: include"| Ext["Chrome MV3 Extension (alarms + on-demand)"]
  Ext -->|"POST /ingest"| Daemon["Local macOS launchd (sf6 listen)"]
  Daemon -->|"Auto-export Parquet + JSON"| R2["Cloudflare R2 Bucket (10 GB free, $0 egress)"]
  Web["Existing Web UI (DuckDB-WASM)"] -->|"Fetch matches.parquet & summary.json"| R2
```

- **How it works**: A `~/Library/LaunchAgents/com.sf6stats.listen.plist` daemon keeps `bun run sf6 listen` running at login. After `POST /ingest` succeeds, the server automatically runs `exportDatabase()` and uploads `matches.parquet` + `summary.json` (~56 KB) to Cloudflare R2 via S3-compatible PUT. The existing Vite app reads from `VITE_DATA_BASE_URL` on R2.
- **Pros**: Preserves `data/sf6_stats.db`, `data/archive/*.jsonl`, and all existing DuckDB-WASM views with minimal frontend changes.
- **Cons**: **Requires a credit card/PayPal for R2**; still depends on a local Mac background process; keeps DuckDB-WASM (~15 MB) overhead even though only Match History + Score Chart are needed.

---

### Option 3: Always-On Cloud Cron (Laptop-Off Mode) — Cloudflare Worker Cron + Stored Cookie + D1

```mermaid
flowchart LR
  Cron["Cloudflare Cron Trigger (daily)"] -->|"Fetch with stored buckler_id cookie"| Buckler["Buckler Battlelog & /play JSON"]
  Cron -->|"Normalize & compute intra-phase MR"| D1["Cloudflare D1"]
  Web["Static Web UI (History + Score Chart)"] -->|"GET /api/trajectory & /api/history"| Worker["Cloudflare Worker API"]
  Worker <--> D1
```

- **How it works**: A Cloudflare Worker Cron Trigger (free tier allows up to 3 cron expressions per Worker, minimum 1-minute granularity, **no built-in retries or failure alerts**) fetches Buckler using a manually copied `buckler_id` cookie stored via `wrangler secret put`.
- **Why not recommended**:
  1. Capcom session cookies expire and must be manually extracted from Chrome DevTools and re-uploaded to Cloudflare secrets.
  2. Requests originate from shared Cloudflare datacenter IPs rather than your residential browser, increasing WAF/403 block risk.
  3. Storing Capcom auth cookies off-device conflicts with `AGENTS.md` §3 (*Browser-Authenticated Capture Only*).

---

### Decision Matrix

| Requirement | Option 1 (Ext -> Worker + D1) | Option 2 (`launchd` -> R2) | Option 3 (Cloud Cron + Cookie) |
| :--- | :--- | :--- | :--- |
| **Daily + On-Demand Sync** | Yes (`chrome.alarms` + toolbar/UI button) | Yes (`chrome.alarms` + toolbar/UI button) | Yes (Cron + HTTP trigger) |
| **No GitHub Push Per Sync** | Yes | Yes | Yes |
| **$0/month Free Tier** | **Yes (No credit card)** | Yes (**Credit card required for R2**) | Yes (No credit card) |
| **History + Score Chart Only** | **Yes (Lean JSON API, no DuckDB-WASM)** | Keeps full DuckDB-WASM + Parquet | Yes (Lean JSON API) |
| **Auth Reliability & Safety** | **High (Chrome residential session)** | **High (Chrome residential session)** | Low (Datacenter IP + manual cookie rotation) |
| **Works with Mac Powered Off** | No (catches up on Chrome wake) | No (catches up on Chrome wake) | Yes (until cookie expires) |

---

## 6. Detailed Blueprint for Option 1 (Recommended Architecture)

### A. Simplified D1 SQLite Schema (3 Core Tables)
Because only **Match History** and the **MR/LP Score Chart** are needed, D1 only needs `phases`, `matches`, and `rating_snapshots` (omitting `sessions`, `sets`, and `players` write tables):

```sql
CREATE TABLE IF NOT EXISTS phases (
  phase_id      INTEGER PRIMARY KEY,
  season        INTEGER NOT NULL,
  name          TEXT NOT NULL,
  patch_version TEXT NOT NULL,
  starts_at     INTEGER NOT NULL,
  ends_at       INTEGER
);

CREATE TABLE IF NOT EXISTS matches (
  replay_id         TEXT PRIMARY KEY,
  played_at         INTEGER NOT NULL,
  phase_id          INTEGER NOT NULL REFERENCES phases(phase_id),
  my_cfn_id         INTEGER NOT NULL DEFAULT 1155748759,
  my_char_id        TEXT NOT NULL DEFAULT 'ryu',
  my_control_type   TEXT NOT NULL DEFAULT 'classic',
  my_side           INTEGER CHECK (my_side IN (1, 2)),
  result            INTEGER NOT NULL CHECK (result IN (0, 1, 2)),
  rounds_won        INTEGER NOT NULL,
  rounds_lost       INTEGER NOT NULL,
  round_finishes    TEXT,
  rating_type       TEXT NOT NULL CHECK (rating_type IN ('MR', 'LP')),
  my_mr_reported    INTEGER,
  my_mr_before      INTEGER,
  my_mr_after       INTEGER,
  mr_delta          INTEGER,
  my_lp_reported    INTEGER,
  my_lp_before      INTEGER,
  my_lp_after       INTEGER,
  lp_delta          INTEGER,
  my_rank_code      INTEGER NOT NULL,
  opp_cfn_id        INTEGER NOT NULL,
  opp_name_snapshot TEXT NOT NULL,
  opp_char_id       TEXT NOT NULL,
  opp_control_type  TEXT NOT NULL,
  opp_mr            INTEGER,
  opp_lp            INTEGER,
  opp_rank_code     INTEGER,
  ingested_at       INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_matches_char_phase_time
  ON matches(my_char_id, phase_id, played_at DESC);

CREATE INDEX IF NOT EXISTS idx_matches_opp_cfn
  ON matches(opp_cfn_id, played_at DESC);

CREATE TABLE IF NOT EXISTS rating_snapshots (
  snapshot_id           INTEGER PRIMARY KEY AUTOINCREMENT,
  captured_at           INTEGER NOT NULL,
  phase_id              INTEGER NOT NULL REFERENCES phases(phase_id),
  my_cfn_id             INTEGER NOT NULL DEFAULT 1155748759,
  my_char_id            TEXT NOT NULL,
  master_rating         INTEGER NOT NULL DEFAULT 0,
  master_rating_ranking INTEGER NOT NULL DEFAULT 0,
  league_point          INTEGER,
  league_rank           INTEGER NOT NULL DEFAULT 0,
  season_id             INTEGER
);

CREATE INDEX IF NOT EXISTS idx_rating_snapshots_lookup
  ON rating_snapshots(my_cfn_id, my_char_id, phase_id, captured_at DESC);
```

- **Idempotency & Domain Invariants**: `replay_id PRIMARY KEY` preserves `INSERT OR IGNORE` deduplication, `phase_id` isolates MR deltas across 3-month Phase resets, and `rating_snapshots` preserves the 6-part Elo tail-match MR settlement gate.
- **Staying Under Cloudflare Workers' 10 ms CPU Limit**: On `POST /api/ingest`, the Worker queries **only** the affected `(my_cfn_id, my_char_id, phase_id)` stream from D1 for MR (typically a few hundred rows, < 2 ms CPU) — plus the immediately preceding LP match across any `phase_id` boundary for that `(my_cfn_id, my_char_id)` when LP matches are ingested (since LP is cumulative across phases) — runs the pure TypeScript `computeMatchRatings()` logic (extracted from [`packages/cli/src/engine/ratings.ts`](../packages/cli/src/engine/ratings.ts) into `@sf6-stats/shared` in PR A), and commits new rows plus all updated `my_mr_after`/`mr_delta` and `my_lp_after`/`lp_delta` settlements atomically via `env.DB.batch([...])`.

### B. Worker HTTP API Contract (5 Endpoints)

| Endpoint | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /api/health` | Public | Returns service status, `cfnId`, `mainChar`, total match count, and `lastSyncedAt`. |
| `GET /api/known-replays?limit=200` | Bearer `INGEST_TOKEN` | Returns recent `replay_id`s so the extension early-exits during pagination. |
| `POST /api/ingest` | Bearer `INGEST_TOKEN` | Validates & normalizes `BucklerCaptureBatch`, upserts into D1, settles intra-phase MR + `/play` tail MR. |
| `GET /api/trajectory?char=ryu&phase=...` | Public (or optional token) | Returns KPIs (`currentMr`, `peakMr`, `lowMr`, `netMr`, `winRatePct`, `latestProfileMr`) + chronological points for the ECharts Score Chart. |
| `GET /api/history?char=ryu&phase=...&result=...&q=...&page=1&pageSize=25` | Public (or optional token) | Returns paginated match rows with opponent H2H counts computed via SQL window/subquery. |
| *(Optional)* `GET /api/export.jsonl` | Bearer `INGEST_TOKEN` | Streams portable JSONL backup for local archiving whenever desired. |

### C. Simplified Frontend (`packages/web`) & Workers Static Assets
- **Serving & Routing**: Configure `packages/worker/wrangler.jsonc` with `assets: { directory: "../web/dist", binding: "ASSETS", not_found_handling: "single-page-application" }` so the Worker serves the Vite SPA at `/` (unlimited free static requests) and routes `/api/*` to the Worker handler on the **same origin**.
- **Keep**: [`FilterBar.tsx`](../packages/web/src/components/FilterBar.tsx), [`KpiStrip.tsx`](../packages/web/src/components/KpiStrip.tsx), [`MrTrajectory.tsx`](../packages/web/src/views/MrTrajectory.tsx) (ECharts Score Chart), and [`GameHistory.tsx`](../packages/web/src/views/GameHistory.tsx).
- **Add**: A **"Sync Now"** button + *"Last synced X ago"* badge in the header wired to `chrome.runtime.sendMessage(EXTENSION_ID, { type: "START_SYNC" })` (with `externally_connectable` set to `https://sf6-stats.<subdomain>.workers.dev/*` and a graceful fallback message if the extension isn't installed).
- **Remove (after `v1.0.0` tag)**: `@duckdb/duckdb-wasm`, [`packages/web/src/db/duckdb.ts`](../packages/web/src/db/duckdb.ts), `matches.parquet` fetching, and the 7 unused views (`MatchupMatrix`, `Ft2Adaptation`, `SideAudit`, `RoundFinishes`, `SessionStamina`, `RivalsTable`, `Overview` tabs).

### D. Security, Privacy, Toolchain & `AGENTS.md` Compliance
- **Ingest Auth**: Generate a 256-bit random `INGEST_TOKEN` stored as a Cloudflare Worker secret (`wrangler secret put INGEST_TOKEN`) and entered once in the extension popup (`chrome.storage.local`). Never commit it to git.
- **CORS**: Zero CORS headers needed for dashboard `GET` requests (same-origin via Workers Static Assets). Restrict CORS on `/api/known-replays` and `/api/ingest` strictly to `chrome-extension://<extension-id>` + `Authorization: Bearer <INGEST_TOKEN>`.
- **Resource & Schema Management**: Declarative `packages/worker/wrangler.jsonc` + versioned SQL migrations (`packages/worker/migrations/0001_init.sql`) applied via `wrangler d1 migrations apply`.
- **Bun Monorepo + `workerd` Scope**: Keep **TypeScript + Bun** (`bun install`, `bun.lock`, `bun test`, `packages/extension/build.ts`, `bunx wrangler`) across the workspace. `packages/worker` targets Web Standard APIs (`workerd`) + D1 (`env.DB`) and reuses pure TS modules from `@sf6-stats/shared` (documented in `AGENTS.md` §3 in PR A).
- **Public-Repo Privacy**: No Capcom cookies are ever sent to or stored in Cloudflare; no `data/private/` rival notes are uploaded to D1; no per-sync git commits are created.

---

## 7. Locked Architectural Decisions & Pre-v2 Release Checkpoint

The following architectural decisions are locked in for implementation:

1. **Backend & Sync Architecture**: **Option 1** — Chrome MV3 Extension (`chrome.alarms` 60-min heartbeat + `chrome.notifications` on session expiry + direct service-worker Buckler fetch) -> Cloudflare Worker + D1 (SQLite, `$0/month`, no credit card).
2. **UI Hosting**: **Cloudflare Workers Static Assets** served by the same Worker at `/` alongside `/api/*` (same-origin, unlimited free static requests, atomic single deploy on code changes only).
3. **Cloudflare Resource Management**: Declarative `packages/worker/wrangler.jsonc` + versioned SQL migrations (`packages/worker/migrations/`) + `wrangler secret put INGEST_TOKEN` + GitHub Actions `wrangler deploy` on code pushes to `main`. (Terraform is deferred unless multi-service infra expands later.)
4. **Language & Monorepo Toolchain**: Stay on **TypeScript + Bun** (`bun install`, `bun.lock`, `bun test`, `packages/extension/build.ts`, `bunx wrangler`). `packages/worker` uses Web Standard APIs (`workerd`) + D1 and shares pure TS modules from `@sf6-stats/shared`.
5. **Dashboard Visibility**: **Public read-only** (`GET /api/health`, `GET /api/trajectory`, `GET /api/history`); `Authorization: Bearer <INGEST_TOKEN>` required on `GET /api/known-replays`, `POST /api/ingest`, and `GET /api/export.jsonl`.
6. **View Pruning & `v1.0.0` Tag Checkpoint**: Before merging **PR C** (which removes `@duckdb/duckdb-wasm`, Parquet loading, and the 7 unused views), sync `spec/GAME_HISTORY_PLAN.md` PR C to `✅ Done` on `main` and create an annotated **`v1.0.0`** git tag to preserve the complete v1 local-first stack.

---

## 8. Phased PR Roadmap

### Implementation Progress Tracker

| PR | Scope | Title | Status | Branch / PR | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| PR A | Worker + D1 + Shared | `feat(worker): add Cloudflare Worker API, D1 schema/migrations, and backfill script` | ✅ Done | pr-a-worker-d1-api | Adds `packages/worker` (`wrangler.jsonc`, API-only until PR C removes DuckDB-WASM, `migrations/0001_init.sql`), reuses `@sf6-stats/shared` + `computeMatchRatings`, adds JSONL backfill script, and notes `workerd` runtime scope in `AGENTS.md`. |
| PR B | Extension (MV3) | `feat(extension): add background alarms, direct Buckler fetch, and remote ingest` | ✅ Done | pr-b-extension-auto-sync | Adds remote HTTPS `serverUrl` + Bearer `INGEST_TOKEN`, direct SW fetch of `#__NEXT_DATA__` + `_next/data` + `/play.json`, 60-min `chrome.alarms` heartbeat, `chrome.notifications` auth-expiry alert + re-auth auto-resume, `Alt+Shift+S` command, and `externally_connectable` (with `SF6_WORKER_ORIGIN` build support). |
| PR C | Web | `feat(web): switch to same-origin Worker API with Match History and Score Chart UI` | ✅ Done | pr-c-web-worker-api | Removed `@duckdb/duckdb-wasm`, Parquet loader, and 7 unused views after `v1.0.0` tag; enabled `wrangler.jsonc` Workers Static Assets; added same-origin `/api/health`, `/api/trajectory`, and `/api/history` client, MR/LP score chart toggle, D1-aligned Match History table (omitting FT2 set column and session dividers), and header "Sync Now" + relative "Last synced" badge via `externally_connectable` (`VITE_EXTENSION_ID` / `localStorage` config). |
| PR D | CI + CLI + Docs | `chore(deploy): add Workers deploy workflow, JSONL pull backup, and v2 docs` | ✅ Done | pr-d-deploy-pull-docs | Added code-only GitHub Actions `deploy-worker.yml` workflow (`wrangler@4` D1 migrations + deploy with preflight checks), `sf6 pull` backup command streaming `/api/export.jsonl` into `data/archive/*.jsonl` (`--dry-run`, `--rebuild`, `--no-snapshots`), and updated `README.md` / `spec/README.md` for v2. |

### Verification Commands

```bash
bun run typecheck
bun test
./.agents/skills/spec-status/scripts/check-spec-status.sh --ci
```
