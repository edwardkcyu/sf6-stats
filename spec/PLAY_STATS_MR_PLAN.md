# Buckler `/play` Stats Page — Latest MR Settlement Plan

> **Spec Status**: ✅ Done  
> **Spec Progress**: 2 / 2 PRs merged (live verified via [#22](https://github.com/edwardkcyu/sf6-stats/pull/22)) · Last updated: 2026-12-08  
> **Spec Index**: [spec/README.md](./README.md) · **Companion To**: [PLAN.md](./PLAN.md) · **Target Profile**: CFN `1155748759` (`ryu`)

---

## 1. Problem Statement & Root Cause

> **Resolved in Production**: The unsettled tail-match behavior described below was the pre-implementation baseline. It is now resolved via PR [#18](https://github.com/edwardkcyu/sf6-stats/pull/18) and PR [#20](https://github.com/edwardkcyu/sf6-stats/pull/20), and live-verified on Phase 14 data in PR [#22](https://github.com/edwardkcyu/sf6-stats/pull/22) (settling `SJSCX8Y6B` from `1244` to `1253 MR`, `+9 MR`).

In [`packages/cli/src/engine/ratings.ts`](../packages/cli/src/engine/ratings.ts), Buckler's battlelog `master_rating` field is calibrated as **`pre-match`** (`DEFAULT_SNAPSHOT_TIMING = "pre-match"`). During chronological reconstruction in `computeMatchRatings()`, match `i`'s `my_mr_after` and `mr_delta` are backfilled from match `i + 1`'s `my_mr_before` within the same `(my_cfn_id, my_char_id, phase_id)` stream.

Because there is no match `i + 1` after the final match in a stream, **the newest match is always unsettled** (`my_mr_after = null`, `mr_delta = null`). For example, in the live database:

- Latest match `SJSCX8Y6B` (Ryu **WIN** vs. `1302 MR` Jamie): `my_mr_before = 1244`, `my_mr_after = null`, `mr_delta = null`.
- Every downstream consumer falls back to `COALESCE(my_mr_after, my_mr_before)` and reports **`1244 MR`** while omitting the final match's MR gain:
  - `sessions` and `phases` tables ([`packages/cli/src/engine/sessions.ts`](../packages/cli/src/engine/sessions.ts))
  - `sf6 recap` ([`packages/cli/src/commands/recap.ts`](../packages/cli/src/commands/recap.ts)) — prints `(final match MR pending next capture)`
  - `sf6 export` ([`packages/cli/src/commands/export.ts`](../packages/cli/src/commands/export.ts)) — `data/export/summary.json` and `data/export/matches.parquet`
  - Web Dashboard ([`packages/web/src/db/queries.ts`](../packages/web/src/db/queries.ts)) — `KpiStrip`, `MrTrajectory`, `MatchupMatrix`, `SideAudit`, `SessionStamina`
  - OBS Stream Overlay ([`packages/cli/src/ingest/overlay.ts`](../packages/cli/src/ingest/overlay.ts)) — `/overlay` and `/overlay/data`

---

## 2. Data Source (`/profile/{cfnId}/play`) & Live Calibration Prerequisite

Buckler's Play Data page (`https://www.streetfighter.com/6/buckler/profile/1155748759/play`) belongs to the **same Next.js application** as `/battlelog/rank`:

1. **Same Authenticated Browser Session & `buildId`**:
   - Both the MV3 Chrome Extension ([`content.ts`](../packages/extension/src/content.ts)) and bookmarklet ([`bookmarklet.ts`](../packages/extension/src/bookmarklet.ts)) already run on `https://www.streetfighter.com/6/buckler/*`, read `window.__NEXT_DATA__.buildId`, and allow any `/_next/data/*.json` fetch via `isBucklerDataUrl()` ([`parser.ts`](../packages/extension/src/parser.ts)).
   - With **one extra paced `GET` request** during a normal sync—even while the active tab remains on `/battlelog/rank`—the extension can fetch:
     ```text
     https://www.streetfighter.com/6/buckler/_next/data/<buildId>/<locale>/profile/<cfnId>/play.json?sid=<cfnId>
     ```
   - This adheres strictly to browser-authenticated capture: no headless login scrapers, no stored Capcom ID cookies/credentials, and no extra user navigation steps.
2. **Per-Character Live Ratings**:
   - The existing `extractProfileCurrentMr()` helper in [`parser.ts`](../packages/extension/src/parser.ts) only inspects the profile banner's single favorite character and can be stale if the tab was left open.
   - `/play` returns **every character's current (post-match) `master_rating`, `master_rating_ranking`, `league_point`, and `league_rank`**, supporting Ryu as well as any secondary character.

### Verified Live Calibration (`1155748759`)

Live capture verified against HTTP `200` on:
`https://www.streetfighter.com/6/buckler/_next/data/<buildId>/en/profile/1155748759/play.json?sid=1155748759`

1. **Verified `pageProps` Structure**:
   - `pageProps.play.character_league_infos[]`: per-character objects containing `character_id`, `character_tool_name`, `is_played`, and `league_info: { league_point, league_rank, master_league, master_rating, master_rating_ranking }`.
   - `pageProps.play.current_season_id` and `pageProps.play.season_ids`: exposed for phase/season cross-checking.
   - `pageProps.fighter_banner_info.favorite_character_league_info`: mirrors the favorite character's live rating (`1253 MR`, `35172 LP`).
2. **Live Elo Proof**:
   - Tail match `SJSCX8Y6B` (Ryu **WIN** from `1244 MR` vs. `1302 MR` Jamie) yields `estimatedMrDelta(1244, 1302, WIN) = +9`.
   - `/play.json` reports Ryu `master_rating: 1253` (`1244 + 9 = 1253`, exact match).
3. **Critical Payload Quirks (Parser & Schema Requirements)**:
   - **Next.js SPA Navigation**: `#__NEXT_DATA__` becomes stale after client-side tab clicks (e.g., still holds `/battlelog/rank` after clicking to `/play`), so the extension must always `fetch()` `/_next/data/<buildId>/<locale>/profile/<cfnId>/play.json?sid=<cfnId>` directly.
   - **Unranked Character Sentinels**: Unranked characters (even with `is_played: true` such as Chun-Li, Cammy, Akuma) return `league_point: -1`, `league_rank: 39`, `master_league: 0`, `master_rating: 0`. Never treat `league_rank === 39` as Ultimate Master when `master_rating === 0` or `league_point < 0`; filter out unranked entries where `master_rating <= 0 && league_point < 0`.
   - **`master_rating_ranking` Is Overall Master Rank**: Ryu at `1253 MR` has `master_rating_ranking: 531524`. Determine Legend status strictly via `master_rating_ranking > 0 && master_rating_ranking <= 500` (or `master_league === 40`), and prefer `master_league` / `resolveMasterRankCode(master_rating, isLegend)` for Master-tier rank codes.
   - **Synthetic Roster Entries & Aliases**: `character_league_infos` includes `character_id: 254` (`"random"`), and `character_tool_name` uses historical aliases (`"gouki"` for Akuma, `"vega"` for M. Bison). Skip `character_id === 254` / `253` (`"random"` / `"all"`) and normalize slugs through `resolveCharacterSlug()`.

---

## 3. End-to-End Architecture & Data Flow

```mermaid
sequenceDiagram
    actor Player as "Ryu Player (1155748759)"
    participant Buckler as "Buckler Boot Camp (Logged-in Tab)"
    participant Ext as "MV3 Extension / Bookmarklet"
    participant Ingest as "Local CLI Ingester (sf6 listen / inbox)"
    participant Archive as "data/archive/rating_snapshots.jsonl"
    participant Engine as "computeMatchRatings() + Validation Gate"
    participant Outputs as "SQLite, Recap, Export, Web UI, Overlay"

    Player->>Buckler: Finish session, click Sync
    Ext->>Buckler: Fetch _next/data/.../battlelog/rank.json?page=1..N (paced)
    Buckler-->>Ext: Battlelog matches (pre-match MR)
    Ext->>Buckler: Wait 2.5s+ -> Fetch _next/data/.../profile/1155748759/play.json?sid=1155748759
    Buckler-->>Ext: Per-character current MR / LP / rank
    Ext->>Ingest: POST /ingest (matches + playSnapshot)
    Ingest->>Archive: Append changed snapshot(s) to rating_snapshots.jsonl
    Ingest->>Engine: Run pre-match pass + 6-part tail settlement gate
    Engine-->>Outputs: Settle final match my_mr_after & mr_delta if gate passes
```

---

## 4. Public-Safe, Rebuildable Persistence

Because `data/sf6_stats.db` is git-ignored and deterministically rebuilt from `data/archive/`, latest ratings cannot live only in SQLite, and `data/archive/phase_XX.jsonl` must remain an immutable append-only match log.

### Canonical Snapshot Archive (`data/archive/rating_snapshots.jsonl`)

Add a dedicated append-only companion archive file `data/archive/rating_snapshots.jsonl` validated by a strict Zod schema in [`packages/shared/src/schemas.ts`](../packages/shared/src/schemas.ts) (strictly objective public CFN data; zero notes, tags, or cookies):

```json
{"v":1,"captured_at":1796597000,"phase_id":14,"my_cfn_id":1155748759,"my_char_id":"ryu","master_rating":1253,"master_rating_ranking":531524,"league_point":35172,"league_rank":36,"raw_source":"buckler-play"}
```

- **Field Notes & Deduplication**:
  - `league_point` in the schema is nullable (`null` when Buckler reports `-1`), though unranked entries (`master_rating <= 0 && league_point < 0`) are filtered out at parse time.
  - Derive `league_rank` from `master_league` / `resolveMasterRankCode(master_rating, isLegend)` when `master_rating > 0` so unranked sentinel `39` can never leak into `rating_snapshots`.
  - Optional `season_id` (from `play.current_season_id`) may be included when present.
  - **Deduplication**: Append a new line only when `(my_cfn_id, phase_id, my_char_id)` changes its `(master_rating, league_point, league_rank)` or represents a newer observation after a new match, preventing repeated syncs from bloating the file.
- **Pipeline & Git Sync Wiring**:
  - `sf6 rebuild` ([`packages/cli/src/commands/rebuild.ts`](../packages/cli/src/commands/rebuild.ts)) reads `rating_snapshots.jsonl` alongside `phase_XX.jsonl`.
  - `resolveSafeAllowlist()` in [`packages/cli/src/commands/sync.ts`](../packages/cli/src/commands/sync.ts) allowlists `data/archive/rating_snapshots.jsonl` for `sf6 sync --push`.

### SQLite Table (`packages/cli/src/db/schema.sql`)

```sql
CREATE TABLE IF NOT EXISTS rating_snapshots (
    snapshot_id           INTEGER PRIMARY KEY AUTOINCREMENT,
    captured_at           INTEGER NOT NULL,
    phase_id              INTEGER NOT NULL REFERENCES phases(phase_id),
    my_cfn_id             INTEGER NOT NULL DEFAULT 1155748759,
    my_char_id            TEXT NOT NULL,
    master_rating         INTEGER NOT NULL DEFAULT 0,
    master_rating_ranking INTEGER NOT NULL DEFAULT 0,
    league_point          INTEGER NOT NULL DEFAULT 0,
    league_rank           INTEGER NOT NULL DEFAULT 0,
    raw_source            TEXT NOT NULL DEFAULT 'buckler-play'
);

CREATE INDEX IF NOT EXISTS idx_rating_snapshots_lookup
    ON rating_snapshots(my_cfn_id, my_char_id, phase_id, captured_at DESC);
```

---

## 5. Tail-Match Settlement Algorithm & Validation Gates

In [`packages/cli/src/engine/ratings.ts`](../packages/cli/src/engine/ratings.ts), `computeMatchRatings()` runs the existing `"pre-match"` chronological pass unchanged, then evaluates the tail match `M` of each `(my_cfn_id, my_char_id, phase_id)` stream against the latest snapshot `S` matching that stream.

### 6-Part Validation Gate

1. **Tail-Only & Self-Healing**: Only evaluate `M` when `M.myMrAfter === null`. Once match `M + 1` is ingested later, `M + 1`'s `my_mr_before` naturally settles `M` in the regular pass, and `S` only applies to the new tail match.
2. **Strict Phase Isolation**: Resolve `S.phase_id` from `S.captured_at` (and cross-check any phase/season field returned by `/play`). **Never settle `M` unless `S.phase_id === M.phase_id`.**
3. **Chronological Order**: Require `S.captured_at >= M.played_at`. The extension always fetches `/play.json` *after* battlelog pagination completes.
4. **Matching Rating Regime**: Require `M.rating_type === "MR"`, `M.my_mr_before !== null`, and `S.master_rating > 0` (prevents corrupting a Diamond 5 → Master promotion match where `M` was an `LP` match).
5. **Win/Loss/Draw Direction & Elo Sanity Gate**:
   - Compute `delta = S.master_rating - M.my_mr_before`.
   - When `M.opp_mr !== null && M.opp_mr > 0`: use `estimatedMrDelta()` from [`packages/shared/src/elo.ts`](../packages/shared/src/elo.ts) and require `|delta - expectedDelta| <= anomalyTolerance` (default `4`), plus direction consistency (`delta >= 0` on Win, `delta <= 0` on Loss, `|delta| <= 4` on Draw).
   - When `M.opp_mr === null`: require sign-matched conservative bounds (`1 <= delta <= 16` on Win, `-16 <= delta <= -1` on Loss, `|delta| <= 4` on Draw).
6. **Rejection & Diagnostic Fallback**: If any gate fails (e.g., `/play` cache is stale or `/play` is ahead of battlelog due to missing intermediate matches), **leave `M.myMrAfter = null` and `M.mrDelta = null`**, record a structured diagnostic (`stale`, `elo_mismatch`, `phase_mismatch`, or `unmatched_regime`), and optionally surface the unlinked `latestProfileMr` + `capturedAt` separately in `summary.json` / CLI status.

*(Optional extension: the same tail-only, same-character, chronological gate can settle `my_lp_after` and `lp_delta` for non-Master `LP` matches using `S.league_point`.)*

### Edge-Case Matrix

| Edge Case / Failure Mode | What Goes Wrong If Unchecked | Guardrail |
| :--- | :--- | :--- |
| **Phase Reset Boundary** | Phase 15 resets Ryu from `1244` to `~1410`; naive backfill invents `+166 MR` on the last Phase 14 match. | Gate #2 (`S.phase_id === M.phase_id`). |
| **`/play` Cache Lag (Stale Snapshot)** | Battlelog has Win `M` (`1244` vs `1302`), `/play` still caches `1244`; naive backfill records `mr_delta = 0`. | Gate #5 (`expectedDelta = +9`, `|0 - 9| > 4` → rejected as stale). |
| **`/play` Ahead / Missing Matches** | 2 newer matches aren't in battlelog yet; `/play` is `+18 MR` ahead of `M`. | Gate #5 (`|delta - expectedDelta| > 4` → rejected; keeps per-match deltas honest). |
| **Sync Timing Order** | Fetching `/play` before battlelog captures pre-match MR for a match on page 1. | Always fetch battlelog first, then `/play`; enforce `S.captured_at >= M.played_at`. |
| **Wrong Character / Secondary Picks** | Applying banner favorite-character MR to a secondary character's last match. | Key snapshots strictly by `(my_cfn_id, my_char_id, phase_id)`. |
| **Diamond 5 → Master Promotion** | Last match `M` is `LP`, `/play` shows `1500 MR`. | Gate #4 (`M.rating_type === "MR"`). |
| **Unranked Sentinels (`league_point: -1`, `league_rank: 39`) & `Random (254)`** | Unranked played chars report `league_rank: 39` (`ULTIMATE_MASTER`) and `league_point: -1`; roster includes `character_id: 254` (`random`). | Skip `character_id === 254` / `253` and skip entries where `master_rating <= 0 && league_point < 0`; normalize via `resolveCharacterSlug()`. |
| **`master_rating_ranking` Global Rank (Legend = `1..500`)** | Treating any `master_rating_ranking > 0` (e.g., `531524` at `1253 MR`) as Legend (`rank_code: 40`). | Determine Legend strictly via `master_rating_ranking > 0 && master_rating_ranking <= 500` (or `master_league === 40`). |
| **Valid Snapshot Failing Match Gate** | User wants to see current `1310 MR` even when intermediate matches are pending. | Keep `M.my_mr_after = null`; optionally display unlinked `latestProfileMr` separately. |

---

## 6. Package-by-Package File Changes

- **`packages/shared`**:
  - [`src/schemas.ts`](../packages/shared/src/schemas.ts): Add `RatingSnapshotSchema` (for `rating_snapshots.jsonl`), `PlayCharacterLeagueSchema`, and `PlaySnapshotPayloadSchema`.
  - [`src/constants.ts`](../packages/shared/src/constants.ts): Add `"buckler-play"` to snapshot source constants if needed.
- **`packages/extension`**:
  - [`src/parser.ts`](../packages/extension/src/parser.ts): Teach `parseBucklerProfileUrl()` to recognize `/play` URLs; add `buildPlayDataUrl()` and `parsePlayPagePayload()`.
  - [`src/sync.ts`](../packages/extension/src/sync.ts): Add optional `playSnapshot` field to `BucklerCaptureBatch` and `buildCaptureBatch()`.
  - [`src/background.ts`](../packages/extension/src/background.ts) & [`src/bookmarklet.ts`](../packages/extension/src/bookmarklet.ts): Fetch `play.json` non-fatally after battlelog pagination; **fix the `batch.matches.length === 0` early return** so `playSnapshot`-only syncs still deliver to `/ingest` (or download) when all matches are already archived.
- **`packages/cli`**:
  - [`src/db/schema.sql`](../packages/cli/src/db/schema.sql): Add `rating_snapshots` table and `idx_rating_snapshots_lookup`.
  - [`src/db/archive.ts`](../packages/cli/src/db/archive.ts): Add `readRatingSnapshots()` and `appendRatingSnapshots()` for `data/archive/rating_snapshots.jsonl` with change-only deduplication.
  - [`src/engine/ratings.ts`](../packages/cli/src/engine/ratings.ts): Accept optional `ratingSnapshots` in `ComputeMatchRatingsOptions` and implement the 6-part tail-match settlement gate + diagnostics.
  - [`src/engine/reconstruct.ts`](../packages/cli/src/engine/reconstruct.ts): Pass `ratingSnapshots` into `reconstructMatches()` / `reconstructDatabase()` and persist snapshots in SQLite.
  - [`src/ingest/pipeline.ts`](../packages/cli/src/ingest/pipeline.ts) & [`src/ingest/server.ts`](../packages/cli/src/ingest/server.ts): Ingest optional `playSnapshot` alongside `matches` (backward-compatible with older inbox payloads).
  - [`src/commands/rebuild.ts`](../packages/cli/src/commands/rebuild.ts): Load `rating_snapshots.jsonl` during `sf6 rebuild`.
  - [`src/commands/sync.ts`](../packages/cli/src/commands/sync.ts): Include `rating_snapshots.jsonl` in `resolveSafeAllowlist()`.
  - [`src/commands/export.ts`](../packages/cli/src/commands/export.ts): Optionally expose unlinked `latestProfileMr` metadata in `summary.json`.
- **`packages/web`**:
  - [`src/components/KpiStrip.tsx`](../packages/web/src/components/KpiStrip.tsx), [`src/views/MrTrajectory.tsx`](../packages/web/src/views/MrTrajectory.tsx), and [`src/db/queries.ts`](../packages/web/src/db/queries.ts): Automatically display settled latest MR and delta from `matches.parquet` / `summary.json`, with an optional fallback badge when an unlinked `latestProfileMr` is present.

---

## 7. Phased PR Breakdown & Verification Plan

### Implementation Progress Tracker

| PR | Scope | Title | Status | Branch / PR | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| PR A | Shared + CLI | `feat(cli): add rating snapshots store and tail-match MR settlement gate` | ✅ Done | [#18](https://github.com/edwardkcyu/sf6-stats/pull/18) (`42eaf80`) | Merged to `main`; `rating_snapshots.jsonl` + SQLite table, 6-part settlement gate, rebuild parity, and unit/integration tests. |
| PR B | Extension + Export + Web | `feat(extension): capture Buckler /play per-character ratings during sync` | ✅ Done | [#20](https://github.com/edwardkcyu/sf6-stats/pull/20) (`4286628`) | Merged to `main`; `/play` parser & paced fetch (15s timeout), snapshot-only sync delivery, `latestProfileMr` export & KpiStrip badge. Live verified in [#22](https://github.com/edwardkcyu/sf6-stats/pull/22) (`607ee3b`). |

### PR Scope Breakdown

1. **PR A — `feat(cli): add rating snapshots store and tail-match MR settlement gate`**
   - Scope: `packages/shared` schemas + `packages/cli` storage (`rating_snapshots.jsonl`, `schema.sql`), `computeMatchRatings()` 6-part validation gate, `rebuild`/`sync` allowlist wiring, and unit/integration tests covering all 7 edge cases.
2. **PR B — `feat(extension): capture Buckler /play per-character ratings during sync`**
   - Scope: `packages/extension` `/play` URL & payload parser, paced post-battlelog fetch, zero-new-matches `playSnapshot` delivery, extension parser/sync tests, and optional `summary.json` / UI fallback display.

### Verification Commands

```bash
bun run typecheck
bun test
bun run --cwd packages/extension build
bun run sf6 rebuild
bun run sf6 recap
bun run sf6 export
```
