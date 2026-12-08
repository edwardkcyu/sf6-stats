# Street Fighter 6 (Ryu) Ranked Match Tracker — Architecture & Implementation Plan

> **Spec Status**: ✅ Done  
> **Spec Progress**: 12 / 12 PRs merged (all phases complete) · Last updated: 2026-12-08  
> **Spec Index**: [spec/README.md](./README.md) · **Companion Specs**: [PLAY_STATS_MR_PLAN.md](./PLAY_STATS_MR_PLAN.md)

## 1. Executive Summary & Target Player Profile

This document defines a **$0.00/month, local-first architectural design and implementation plan** to capture, store, reconstruct, and analyze up to **100,000 Street Fighter 6 (SF6) Ranked Match records**—tailored specifically to leveling up **Ryu** while staying character-agnostic for secondary picks.

### Target Player Configuration
- **Buckler's Boot Camp Profile**: `https://www.streetfighter.com/6/buckler/en/profile/1155748759`
- **Capcom User Code (`my_cfn_id` / `short_id`)**: `1155748759`
- **Buckler Locale**: `en`
- **Primary Character**: **Ryu** (`my_char_id: "ryu"`, Buckler `character_id: 1`)
- **Scale Target**: **100,000 ranked matches** (~5+ years of heavy daily grinding at ~50 matches/day), yielding roughly **40,000–55,000 FT2 sets** and **2,000–5,000 play sessions**.
- **Budget**: **$0.00/month** across primary storage, cloud backups, and analytics dashboard hosting.

### Recommended Storage Architecture (3-Tier Hybrid Free Stack)
Rather than forcing 100,000 rows into a spreadsheet or a single monolithic JSON file, this architecture separates **transactional querying**, **immutable backup**, and **zero-server web analytics**:

1. **Primary Operational & Query Store — Local SQLite 3 via `bun:sqlite` (`data/sf6_stats.db`, WAL Mode)**
   - **Footprint at 100k rows**: ~30–35 MB including all composite indexes.
   - **Performance**: Sub-5 ms analytical SQL queries, window functions, and instant joins via Bun's built-in synchronous `bun:sqlite` driver.
   - **Integrity**: Strict `PRIMARY KEY (replay_id)` deduplication and ACID transactions.
2. **Immutable Archive & Cloud Backup — Phase-Partitioned JSON Lines (`data/archive/phase_XX.jsonl`)**
   - **Footprint at 100k rows**: ~25–30 MB uncompressed across multiple ~1.5–4 MB per-phase files (~7 MB gzipped).
   - **Sync & Durability**: Append-only line-delimited JSON stored for free in a **Public GitHub Repository (Recommended — see Section 8.2; Private Repo also supported)**, well beneath GitHub's 100 MB per-file cap and multi-GB repo soft limits. Personal/salty rival or tilt notes are isolated in git-ignored `data/private/notes.json`, keeping committed `.jsonl` records strictly objective.
   - **Reproducibility**: `data/sf6_stats.db` is git-ignored and **100% deterministically rebuildable** from `data/archive/*.jsonl` at any time.
3. **Zero-Server Web Analytics Export — Static Parquet (`data/export/matches.parquet`) & Pre-Aggregated JSON**
   - **Footprint at 100k rows**: ~4–5 MB columnar compressed.
   - **Hosting**: Deployed free on **GitHub Pages** (native on Public repos) or **Cloudflare Pages** ($0) and queried directly in the browser via **DuckDB-WASM** or static JSON summaries—accessible on both desktop and mobile with zero backend servers or cold starts.

---

## 2. Free Storage Options Trade-Off Matrix (Evaluated at 100,000 Records)

| Storage Option | Size @ 100k Rows | Query Speed @ 100k | Free Limits & Bottlenecks | Offline / Backup | Verdict |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`bun:sqlite` (SQLite 3 WAL) + Phase-Split `.jsonl`** | ~32 MB DB + ~28 MB JSONL (~7 MB `.gz`) | **< 5 ms** (indexed B-tree) | Practically unlimited local disk; GitHub free backup (`< 100 MB/file` cap never hit; unlimited CI & Pages on Public repo). | Full offline; Git diffs + instant DB rebuild | **Recommended Primary + Archive** |
| **DuckDB + Apache Parquet** | ~4–5 MB `.parquet` | **~5–15 ms** (columnar scan) | Read-optimized; less suited for single-row `INSERT OR IGNORE` deduplication than SQLite. | Full offline; trivial static hosting | **Adopt for Web Dashboard Export** |
| **Google Sheets** | 100k × 25 cols = **2.5M cells** | **2–15+ sec lag** / freezes | Hard limit is 10M cells, *but* browser Canvas/DOM rendering & `QUERY`/`XLOOKUP` formulas degrade severely past **30k–50k rows**; API rate limit 60–300 req/min. | Cloud-hosted only; hard to version | **Reject for 100k raw rows**; optional for **< 1,000-row summary tabs** |
| **Single Monolithic `.json`** | ~50–65 MB single array | Requires full file parse (`O(N)`) | Every match append rewrites 50+ MB (`O(N)` write amplification), risks file corruption on crash, unreadable Git diffs, approaches GitHub 100 MB file ceiling. | Local file | **Reject monolithic `.json`** (use split `.jsonl` instead) |
| **Turso (libSQL) / Cloudflare D1** | ~35 MB | ~20–80 ms network + <5 ms replica | Free tiers offer 5 GB storage, generous read/write quotas, and native SQLite compatibility. | Cloud + local embedded replica | **Optional Phase 5 Cloud Mirror** for multi-device auto-sync |
| **Supabase Free (PostgreSQL)** | ~45–60 MB | ~30–100 ms | 500 MB free limit, **but pauses after 7 days of inactivity**, breaking automated sync after a short break from SF6. | Cloud-only | **Not recommended** due to 7-day auto-pause |

> **Why Google Sheets fails as the raw 100k-row store:** While 100,000 rows × 25 columns (2.5M cells) technically fits inside Google Sheets' 10M-cell cap, spreadsheets evaluate formulas, sorting, and conditional formatting inside the browser's client-side JavaScript engine. By 50k+ rows, filtering, scrolling, and cross-sheet `QUERY` formulas stall. Keeping raw matches in SQLite/JSONL and pushing only **aggregated summaries (< 1,000 rows)** gives you the best of both worlds if you still want a quick mobile spreadsheet view.

---

## 3. System Architecture Diagram

```mermaid
flowchart LR
    subgraph Sources["Ingestion Sources (CFN 1155748759)"]
        Ext["Chrome Extension / Bookmarklet (Buckler __NEXT_DATA__)"]
        CliPoll["CLI Inbox Watcher (Post-Session Sync)"]
        Manual["Manual CLI / CSV Fallback (Offline / Replay Notes)"]
    end

    subgraph Engine["Ingestion & Enrichment Pipeline"]
        Validate["Zod Schema Validator & Replay ID Deduplicator"]
        Norm["Side Normalizer (short_id 1155748759 to my_side)"]
        Sessionizer["Session Grouper (45-min inactivity threshold)"]
        SetBuilder["FT2 Set Reconstructor (Best-of-3 grouping)"]
        Elo["MR / LP Delta & Elo Expected Win% Calculator"]
    end

    subgraph Storage["Free Storage Layer ($0/mo)"]
        SQLite[("data/sf6_stats.db (SQLite 3 WAL, ~32 MB @ 100k)")]
        JSONL["data/archive/phase_XX.jsonl (Append-Only Git Backup)"]
        Parquet["data/export/matches.parquet (Columnar Export, ~4 MB)"]
    end

    subgraph Presentation["Analytics & Outputs"]
        Recap["Terminal Post-Session Recap Card"]
        WebUI["Static Ryu Dashboard (GitHub Pages + DuckDB-WASM)"]
        Sheets["Optional Google Sheets Sync (< 1,000 Summary Rows)"]
    end

    Ext --> Validate
    CliPoll --> Validate
    Manual --> Validate
    Validate --> Norm --> Sessionizer --> SetBuilder --> Elo
    Elo --> SQLite
    Elo --> JSONL
    SQLite --> Parquet
    SQLite --> Recap
    Parquet --> WebUI
    SQLite -.-> Sheets
```

---

## 4. Street Fighter 6 & Buckler's Boot Camp Domain Constraints

Designing specifically around SF6 and your profile (`1155748759`) prevents the most common pitfalls in fighting-game trackers:

### 4.1 Exact Buckler's Boot Camp Routes for Profile `1155748759`
- **Web Battlelog Page**:
  `https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank`
  Displays ranked matches paginated across **pages `1` to `10`** (10 matches per page).
- **Internal Next.js Page-Data Route**:
  Buckler is a Next.js application that embeds page JSON in `<script id="__NEXT_DATA__">` on initial load and fetches subsequent pages via:
  `https://www.streetfighter.com/6/buckler/_next/data/<buildId>/en/profile/1155748759/battlelog/rank.json?sid=1155748759&page=<1..10>`
  *(Note: `<buildId>` rotates whenever Capcom deploys a site update, so the browser helper always reads `window.__NEXT_DATA__.buildId` dynamically from the active tab rather than hardcoding it.)*

### 4.2 The 100-Match Rolling History Ceiling
Capcom only preserves roughly the **most recent 100 ranked matches** on Buckler's Boot Camp. If you play 120 matches over a long weekend without syncing, the oldest 20 matches permanently roll off Capcom's web view.
- **Architectural Mitigation**:
  - Run a quick 1-click sync after every session (or mid-session during long marathons).
  - Paginate from Page 1 upward with a polite 2–3 second jittered delay and **early-exit immediately** as soon as the fetcher encounters a `replay_id` already saved in SQLite—meaning typical post-session syncs fetch only 1–3 pages (10–30 matches).

### 4.3 Authentication & Anti-Bot Safe Capture (Browser-First Design)
Buckler's Boot Camp has no public OAuth API and sits behind Capcom ID login cookies and anti-bot protections. Headless scrapers constantly break on login flows or trigger security challenges.
- **Architectural Mitigation**: Use a lightweight **Manifest V3 Chrome Extension (or Bookmarklet)** inside your own already-authenticated Chrome session on `streetfighter.com/6/buckler`:
  - You log in normally as a human when needed.
  - Clicking **"Sync Ranked Matches"** reads the authenticated Next.js battlelog pages inside that tab, downloads a timestamped JSON batch (or `POST`s directly to `http://127.0.0.1:47654/ingest` when the local listener is running), and saves zero credentials on disk.

### 4.4 Deterministic P1 / P2 Side & Opponent Normalization
Each Buckler match entry provides `player1_info` and `player2_info`, each carrying `player.short_id`, `character_id`, `battle_input_type` (Classic vs. Modern), `master_rating`, `league_point`, and `round_results`.
- **Rule**: Compare `short_id === 1155748759`:
  - If `player1_info.player.short_id === 1155748759` → `my_side = 1` (Left / 1P), opponent = `player2_info`.
  - If `player2_info.player.short_id === 1155748759` → `my_side = 2` (Right / 2P), opponent = `player1_info`.
- This guarantees **100% accurate side tracking** for auditing 1P vs. 2P execution (crucial for Ryu crosscut DPs and Super inputs).

### 4.5 Dual Rating Regimes (`LP` vs. `MR`)
- **Rookie 1 → Diamond 5**: Tracked via **League Points (`LP`)**, monotonic climb with win-streak bonuses; does not reset between phases.
- **Master League**: Tracked via **Master Rate (`MR`)**, a zero-sum Elo rating starting around `1500 MR` with sub-tiers: **Master** (`< 1600`), **High Master** (`1600+`), **Grand Master** (`1700+`), **Ultimate Master** (`1800+`), and **Legend** (Top 500 globally).
- **Mitigation**: Store `rating_type` (`"MR"` | `"LP"`) explicitly alongside separate nullable `my_mr_*` and `my_lp_*` columns so queries never conflate `25,000 LP` with `1,500 MR`.

### 4.6 Three-Month Ranked Phases & Balance Patches
SF6 resets MR roughly every **3 months** (February, May, August, November), applying a compressed soft reset anchored to the prior phase's ending MR, while major Season patches modify frame data and matchup dynamics.
- **Mitigation**: Model `phases` as a first-class table (`phase_id`, `season`, `patch_version`, `starts_at`, `ends_at`). **Never compute MR deltas across a Phase boundary**, and partition analytics by Phase and Patch.

### 4.7 Immutable `cfn_id` vs. Mutable Fighter Names
Players frequently rename their Fighter Name, but their 10-digit **Capcom User Code (`cfn_id`)** never changes.
- **Mitigation**: Key rival records and head-to-head histories on `opp_cfn_id` (`INTEGER`) while storing `opp_name_snapshot` per match so name changes never fragment your rival stats.

---

## 5. Database Schema & Data Model (100k-Scale Optimized)

### Entity-Relationship Diagram

```mermaid
erDiagram
    PHASES ||--o{ SESSIONS : "contains"
    PHASES ||--o{ SETS : "scopes"
    PHASES ||--o{ MATCHES : "scopes"
    SESSIONS ||--o{ SETS : "groups"
    SESSIONS ||--o{ MATCHES : "includes"
    SETS ||--o{ MATCHES : "consists_of"
    PLAYERS ||--o{ SETS : "opponent_in"
    PLAYERS ||--o{ MATCHES : "opponent_in"

    PHASES {
        integer phase_id PK
        integer season
        text name
        text patch_version
        integer starts_at
        integer ends_at
        integer starting_mr
        integer peak_mr
        integer ending_mr
    }

    PLAYERS {
        integer cfn_id PK
        text latest_name
        integer first_seen_at
        integer last_seen_at
        integer is_rival
        text notes
    }

    SESSIONS {
        text session_id PK
        integer phase_id FK
        integer started_at
        integer ended_at
        integer matches_played
        integer wins
        integer losses
        integer start_mr
        integer end_mr
        integer peak_mr
        integer low_mr
        integer mr_delta
        text focus_goal
        text notes
    }

    SETS {
        text set_id PK
        integer phase_id FK
        text session_id FK
        integer played_at
        text my_char_id
        integer opp_cfn_id FK
        text opp_char_id
        text opp_control_type
        text set_outcome
        integer games_won
        integer games_lost
        integer net_mr_delta
        integer net_lp_delta
    }

    MATCHES {
        text replay_id PK
        integer played_at
        integer phase_id FK
        text session_id FK
        text set_id FK
        integer game_in_set
        integer my_cfn_id
        text my_char_id
        text my_control_type
        integer my_side
        integer result
        integer rounds_won
        integer rounds_lost
        text round_finishes
        text rating_type
        integer my_mr_before
        integer my_mr_after
        integer mr_delta
        integer my_lp_before
        integer my_lp_after
        integer lp_delta
        integer my_rank_code
        integer opp_cfn_id FK
        text opp_name_snapshot
        text opp_char_id
        text opp_control_type
        integer opp_mr
        integer opp_lp
        integer opp_rank_code
        text tags
        text notes
        text raw_source
        integer ingested_at
    }
```

### Complete SQLite 3 DDL (`schema.sql`)

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA temp_store = MEMORY;

CREATE TABLE IF NOT EXISTS phases (
    phase_id      INTEGER PRIMARY KEY,
    season        INTEGER NOT NULL,
    name          TEXT NOT NULL,
    patch_version TEXT NOT NULL,
    starts_at     INTEGER NOT NULL,
    ends_at       INTEGER,
    starting_mr   INTEGER,
    peak_mr       INTEGER,
    ending_mr     INTEGER
);

CREATE TABLE IF NOT EXISTS players (
    cfn_id        INTEGER PRIMARY KEY,
    latest_name   TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL,
    last_seen_at  INTEGER NOT NULL,
    is_rival      INTEGER NOT NULL DEFAULT 0 CHECK (is_rival IN (0, 1)),
    notes         TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
    session_id     TEXT PRIMARY KEY,
    phase_id       INTEGER NOT NULL REFERENCES phases(phase_id),
    started_at     INTEGER NOT NULL,
    ended_at       INTEGER NOT NULL,
    matches_played INTEGER NOT NULL DEFAULT 0,
    wins           INTEGER NOT NULL DEFAULT 0,
    losses         INTEGER NOT NULL DEFAULT 0,
    start_mr       INTEGER,
    end_mr         INTEGER,
    peak_mr        INTEGER,
    low_mr         INTEGER,
    mr_delta       INTEGER,
    focus_goal     TEXT,
    notes          TEXT
);

CREATE TABLE IF NOT EXISTS sets (
    set_id           TEXT PRIMARY KEY,
    phase_id         INTEGER NOT NULL REFERENCES phases(phase_id),
    session_id       TEXT NOT NULL REFERENCES sessions(session_id),
    played_at        INTEGER NOT NULL,
    my_char_id       TEXT NOT NULL DEFAULT 'ryu',
    opp_cfn_id       INTEGER NOT NULL REFERENCES players(cfn_id),
    opp_char_id      TEXT NOT NULL,
    opp_control_type TEXT NOT NULL CHECK (opp_control_type IN ('classic', 'modern', 'dynamic')),
    set_outcome      TEXT NOT NULL CHECK (set_outcome IN (
        'WIN', 'LOSS', 'ONE_AND_DONE_WIN', 'ONE_AND_DONE_LOSS', 'DRAW'
    )),
    games_won        INTEGER NOT NULL,
    games_lost       INTEGER NOT NULL,
    net_mr_delta     INTEGER NOT NULL DEFAULT 0,
    net_lp_delta     INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS matches (
    replay_id         TEXT PRIMARY KEY,
    played_at         INTEGER NOT NULL,
    phase_id          INTEGER NOT NULL REFERENCES phases(phase_id),
    session_id        TEXT NOT NULL REFERENCES sessions(session_id),
    set_id            TEXT NOT NULL REFERENCES sets(set_id),
    game_in_set       INTEGER NOT NULL CHECK (game_in_set IN (1, 2, 3)),

    my_cfn_id         INTEGER NOT NULL DEFAULT 1155748759,
    my_char_id        TEXT NOT NULL DEFAULT 'ryu',
    my_control_type   TEXT NOT NULL DEFAULT 'classic' CHECK (my_control_type IN ('classic', 'modern')),
    my_side           INTEGER CHECK (my_side IN (1, 2)),

    result            INTEGER NOT NULL CHECK (result IN (0, 1, 2)), -- 0=Loss, 1=Win, 2=Draw
    rounds_won        INTEGER NOT NULL,
    rounds_lost       INTEGER NOT NULL,
    round_finishes    TEXT, -- JSON array e.g. '["W:SA3","L:KO","W:CA"]'

    rating_type       TEXT NOT NULL CHECK (rating_type IN ('MR', 'LP')),
    my_mr_before      INTEGER,
    my_mr_after       INTEGER,
    mr_delta          INTEGER,
    my_lp_before      INTEGER,
    my_lp_after       INTEGER,
    lp_delta          INTEGER,
    my_rank_code      INTEGER NOT NULL, -- Numeric tier enum: Rookie 1..Legend

    opp_cfn_id        INTEGER NOT NULL REFERENCES players(cfn_id),
    opp_name_snapshot TEXT NOT NULL,
    opp_char_id       TEXT NOT NULL,
    opp_control_type  TEXT NOT NULL CHECK (opp_control_type IN ('classic', 'modern', 'dynamic')),
    opp_mr            INTEGER,
    opp_lp            INTEGER,
    opp_rank_code     INTEGER,

    tags              TEXT, -- JSON array e.g. '["anti-air-drop","burnout-win"]'
    notes             TEXT,
    raw_source        TEXT NOT NULL, -- 'buckler-ext' | 'manual-cli' | 'csv-import'
    ingested_at       INTEGER NOT NULL
);

-- Composite Indexes Optimized for 100k-Row Analytical Queries
CREATE INDEX IF NOT EXISTS idx_matches_char_phase_time
    ON matches(my_char_id, phase_id, played_at DESC);

CREATE INDEX IF NOT EXISTS idx_matches_matchup
    ON matches(my_char_id, phase_id, opp_char_id, opp_control_type, result);

CREATE INDEX IF NOT EXISTS idx_matches_opp_cfn
    ON matches(opp_cfn_id, played_at DESC);

CREATE INDEX IF NOT EXISTS idx_matches_session
    ON matches(session_id, played_at ASC);

CREATE INDEX IF NOT EXISTS idx_matches_side
    ON matches(my_char_id, phase_id, my_side, result);

CREATE INDEX IF NOT EXISTS idx_sets_matchup
    ON sets(my_char_id, phase_id, opp_char_id, opp_control_type, set_outcome);
```

### Storage Capacity Math @ 100,000 Rows
- **Row Payload**: ~180–220 bytes/row on average for `matches` (~18–22 MB raw table pages).
- **Index Overhead**: 5 composite B-tree indexes + PK (~100–130 bytes/row = ~10–13 MB).
- **Derived Tables (`sets` ~45k rows, `sessions` ~3k rows, `players` ~25k rows)**: ~5–7 MB.
- **Total `sf6_stats.db` Size @ 100,000 matches**: **~33–42 MB** (fits entirely inside OS filesystem page cache and SQLite memory map).

### Canonical Archive Record (`data/archive/phase_XX.jsonl`)
Each match is appended as one compact single-line JSON object (no derived `session_id` or `set_id` required in the raw archive, because sessions and sets are deterministically recomputable on `db:rebuild`):

```json
{"v":1,"replay_id":"3N8K9P2QX","played_at":1795730400,"phase_id":14,"my_cfn_id":1155748759,"my_char_id":"ryu","my_control_type":"classic","my_side":1,"result":1,"rounds_won":2,"rounds_lost":1,"round_finishes":["W:KO","L:OD","W:CA"],"rating_type":"MR","my_mr_reported":1684,"my_lp_reported":null,"my_rank_code":37,"opp_cfn_id":2948103741,"opp_name":"KenMainJP","opp_char_id":"ken","opp_control_type":"classic","opp_mr":1702,"opp_lp":null,"opp_rank_code":38,"raw_source":"buckler-ext","ingested_at":1795731200}
```

---

## 6. Data Pipeline, Deduplication & Set/Session Reconstruction

### End-to-End Ingestion Sequence

```mermaid
sequenceDiagram
    actor Player as "Ryu Player (1155748759)"
    participant Buckler as "Buckler Boot Camp (Logged-in Chrome)"
    participant Ext as "Manifest V3 Extension / Bookmarklet"
    participant Ingest as "Local CLI Ingester"
    participant DB as "SQLite 3 (sf6_stats.db)"
    participant Archive as "JSONL & Parquet Exporter"

    Player->>Buckler: Finish Ranked Session, click Sync
    Ext->>Buckler: Fetch _next/data/.../1155748759/battlelog/rank.json?page=1..N
    Buckler-->>Ext: Battlelog match pages (10 matches/page)
    Ext->>Ingest: Send battlelog payload (HTTP 127.0.0.1 or inbox/*.json)
    Ingest->>DB: Query known replay_ids (early-exit check)
    Ingest->>Ingest: Validate Zod schema & map short_id 1155748759 to my_side
    Ingest->>DB: BEGIN TRANSACTION -> UPSERT players -> INSERT OR IGNORE matches
    Ingest->>DB: Recompute MR deltas, Sessions (45m gap), & FT2 Sets
    DB-->>Ingest: Commit complete (new matches count)
    Ingest->>Archive: Append new matches to data/archive/phase_XX.jsonl
    Ingest->>Archive: Refresh data/export/matches.parquet & summary.json
    Ingest-->>Player: Print Post-Session Terminal Recap Card
```

### Deterministic Reconstruction Rules

1. **Idempotent Deduplication**:
   - Every match uses Capcom's immutable `replay_id` as `PRIMARY KEY`. Re-ingesting overlapping 100-match Buckler windows performs `INSERT OR IGNORE` and only appends genuinely unseen `replay_id`s to `phase_XX.jsonl`.
2. **Session Clustering (`45-Minute Gap`)**:
   - Sort matches for `(my_cfn_id, my_char_id)` chronologically ascending by `played_at`.
   - Start a new `session_id` (e.g., `sess_YYYYMMDD_HHMM_<hash>`) whenever:
     - `played_at - prev.played_at > 2700` seconds (45 minutes), **or**
     - `phase_id !== prev.phase_id`.
3. **FT2 (Best-of-3) Set Reconstruction**:
   - Within the same `session_id` and `phase_id`, group consecutive matches into a `set_id` when all of the following hold:
     - `opp_cfn_id === prev.opp_cfn_id`
     - `my_char_id === prev.my_char_id && opp_char_id === prev.opp_char_id`
     - `played_at - prev.played_at <= 600` seconds (10 minutes)
     - Current set has not already reached 2 game wins for either player and has fewer than 3 games recorded (`games_won < 2 && games_lost < 2 && games_count < 3`, matching `CHECK (game_in_set IN (1, 2, 3))`).
   - **Outcome Classification**:
     - `WIN`: `games_won === 2`
     - `LOSS`: `games_lost === 2`
     - `ONE_AND_DONE_WIN`: 1 game played (`1–0`), next match is a different opponent or > 10 min gap
     - `ONE_AND_DONE_LOSS`: 1 game played (`0–1`), next match is a different opponent or > 10 min gap
     - `DRAW`: Set ended in draw / disconnect
   - Separating one-and-dones from completed FT2 sets prevents skewed "set win%" metrics.
4. **Chronological MR & LP Delta Calculation**:
   - Buckler battlelog snapshots record a player's rating snapshot per match card. During chronological pass per `(my_cfn_id, my_char_id, phase_id)`:
     - Verify whether Buckler's captured field reflects **pre-match** or **post-match** MR by calibrating against the player's current profile header MR during Phase 2 extension testing.
     - Compute `mr_delta = my_mr_after - my_mr_before` strictly within the same `phase_id` (never diffing across Phase soft-resets).
     - Cross-check anomalous jumps against expected Elo formula ($\Delta MR \approx K \cdot (S - E)$, where $E = \frac{1}{1 + 10^{(R_{opp} - R_{me})/400}}$ and $K \approx 16$).

---

## 7. Ryu-Focused Competitive Analytics & Dashboard Specification

The dashboard transforms raw match logs into actionable training priorities for a Ryu main:

| View / Metric | Underlying Data & Formula | Why It Matters for Leveling Up Ryu |
| :--- | :--- | :--- |
| **1. Phase MR Trajectory & Milestone Bands** | `played_at` vs. `my_mr_after`, 25-match & 100-match EMA, Peak MR watermark, bands at `1500` (Master), `1600` (High), `1700` (Grand), `1800` (Ultimate). | Separates true skill growth (EMA slope) from daily ±50 MR variance and tracks distance to the next Master tier. |
| **2. Matchup Matrix (`Opp Char × Classic/Modern`)** | Match Win%, FT2 Set Win%, Net MR Gained/Lost, and **Elo-Adjusted Edge** (`Actual Win% - Expected Win%` using `opp_mr`). | Identifies your biggest "MR Tax" matchups (e.g., Guile/JP fireball wars, Akuma/Cammy walk speed, or Modern Zangief/Luke 1-button DPs/Supers). |
| **3. FT2 Set Adaptation Curve** | `Game 1 Win%`, `Game 2 Win% (after G1 Win)`, `Game 2 Adaptation% (after G1 Loss)`, `Game 3 Clutch Win%`. | Tests whether your Ryu neutral & fireball/spacing traps get stronger as you download habits, or if opponents adapt to your flowchart by Game 2. |
| **4. 1P (Left) vs. 2P (Right) Execution Audit** | `my_side = 1` vs. `my_side = 2`: Win%, Round Win%, and `SA3/CA` finish rate. | Immediately exposes directional execution asymmetry (e.g., missed 2P crosscut Shoryuken or 2P double-quarter-circle Super cancels). |
| **5. Round Finish & Meter Cash-Out Profile** | Breakdown of `round_finishes`: `SA3/CA`, `OD`, `SA1/SA2`, `Perfect KO`, `Time Over`, `Chip/Burnout`. | Measures whether you convert Drive/Super gauge into round-closing kills (Hashogeki / Shin Shoryuken cash-outs) or die sitting on Level 3. |
| **6. Session Stamina & Tilt Guardrail** | Win% & Avg MR Delta bucketed by session match index (`1–10`, `11–20`, `21–30`, `31+`) plus Win% immediately after 3 consecutive losses. | Empirically reveals your fatigue cliff (e.g., "Win% drops from 54% to 41% after Game 22") so you know when to stop queuing. |
| **7. Regional Rival Tracker (`opp_cfn_id`)** | Lifetime & current-phase W–L, Net MR exchanged, and personal matchup notes keyed by immutable `cfn_id`. | Tracks recurring Master-rank gatekeepers and training partners in your matchmaking region regardless of name changes. |

---

## 8. Recommended Tech Stack, Repo Visibility & Layout

### 8.1 Primary Stack: Pure Bun TypeScript Monorepo (`Bun 1.4+`)
Standardizing 100% on **Bun** eliminates Node/pnpm/toolchain friction and lets the **Manifest V3 Chrome Extension**, **CLI Sync & Rebuild Pipeline**, and **Static Web Dashboard** share one TypeScript codebase (`zod` schemas, character/rank enums, and Elo math) with zero native C++ build headaches:

- **`bun:sqlite` (Built-in)**: Native synchronous SQLite 3 driver supporting WAL mode, prepared statements, and `db.transaction()` — zero `node-gyp` or C++ toolchain builds across macOS and Linux CI runners.
- **`Bun.serve()` (Built-in)**: Zero-dependency local HTTP listener (`127.0.0.1:47654`) handling extension `/ingest`, `/known-replays`, and the optional `/overlay` OBS stream widget.
- **`Bun.file()` / `Bun.write()` (Built-in)**: Fast streaming/appending for `data/archive/phase_XX.jsonl` and `data/inbox/` payloads.
- **`bun test` & `bun build` (Built-in)**: Native TypeScript test runner (including 100k performance benchmarks) and zero-config bundler for `packages/extension` Manifest V3 scripts.
- **Bun Workspaces (`"workspaces": ["packages/*"]` + `bun.lock`)**: Resolves `@sf6-stats/shared` `.ts` modules directly in dev/test without extra compile steps.
- **Static Parquet & Web Dashboard**: DuckDB CLI / WASM Parquet export + **Vite + React + Apache ECharts + DuckDB-WASM** (`bun run --cwd packages/web build`), deployed statically for **$0** on GitHub Pages.

### 8.2 Repository Visibility: Should This Repo Be Public? (Verdict: YES)

On the **GitHub Free** plan, making `sf6-stats` **Public** unlocks major platform benefits that are otherwise restricted or metered on Private repos:

| Feature / Benefit (GitHub Free) | Public Repository | Private Repository | Impact on `sf6-stats` |
| :--- | :--- | :--- | :--- |
| **GitHub Pages Hosting** | **Free & Built-In** (`username.github.io/sf6-stats`) | **Unavailable** on Free personal accounts (requires GitHub Pro/Team or external Cloudflare Pages) | Directly powers zero-server mobile & desktop Ryu dashboard hosting. |
| **GitHub Actions CI/CD Minutes** | **Unlimited free** standard runner minutes | **Capped** (~2,000 Linux min/mo & 500 MB artifact storage) | Enables unlimited PR CI runs (`bun test`, typecheck, dashboard deploys). |
| **Branch Rulesets & Security** | Free **Branch Protection Rulesets**, CodeQL, & Secret Scanning | Restricted on Free personal accounts | Enforces clean PR gating (`bun test` must pass before merging to `main`). |
| **FGC Sharing & Reusability** | Shareable live Ryu dashboard URL for Discord/coach review; easy forkability | Owner-only | Other SF6 players can fork and swap `config/player.json` with their own CFN ID. |

#### Privacy & Security Guardrails for Keeping the Repo Public
1. **Ranked Telemetry Is Already Public in SF6**: `replay_id`, `cfn_id` (`1155748759`), Fighter Names, characters, and MR/LP are already publicly searchable in-game via Capcom Fighters Network (CFN).
2. **Zero Auth Credentials Touch Disk or Git**: The Manifest V3 Extension / Bookmarklet operates inside your already-authenticated Chrome session; Capcom ID cookies or session tokens are never stored in files (enforced by `.gitignore` and GitHub Secret Scanning).
3. **Separate Personal Notes from Public Archive**: Keep personal, blunt annotations (`players.notes`, `sessions.notes`, `matches.notes` — e.g., rival habits or salt notes) inside git-ignored `data/private/notes.json`, merged locally during `sf6 rebuild` / `sf6 recap` and excluded from `data/archive/phase_XX.jsonl` and `matches.parquet`. *(If you ever want exact match timestamps `played_at` private as well, keep the code repo Public and store `data/archive/` in a Private git submodule or Google Drive while keeping the GitHub Pages dashboard workflow working.)*

### 8.3 Repository Layout

```text
sf6-stats/
├── AGENTS.md                       # Always-on workspace rules (edwardkcyu git, privacy, Bun)
├── .agents/
│   └── skills/                     # Project skills (git-pr-workflow, sf6-buckler-domain, bun-sqlite-perf, spec-status, spec-authoring, pr-review, coderabbit-triage)
├── spec/
│   ├── README.md                   # Spec index & status registry
│   ├── PLAN.md                     # This architectural design & 12-PR roadmap
│   └── PLAY_STATS_MR_PLAN.md       # Buckler /play tail-match MR settlement plan
├── package.json                    # Bun workspace root ("workspaces": ["packages/*"])
├── bun.lock                        # Bun deterministic lockfile
├── tsconfig.json                   # Strict shared TypeScript configuration
├── .gitignore                      # Ignores sf6_stats.db*, data/inbox/, data/private/, .env*
├── config/
│   ├── player.json                 # { "cfnId": 1155748759, "mainChar": "ryu", "locale": "en" }
│   └── phases.json                 # SF6 Phase IDs, Seasons, Patches & reset timestamps
├── data/
│   ├── archive/
│   │   ├── phase_XX.jsonl          # Git-tracked immutable match logs (~1.5-4 MB/phase)
│   │   └── rating_snapshots.jsonl  # Git-tracked Buckler /play rating snapshots
│   ├── private/
│   │   └── notes.json              # Git-ignored local-only rival/session notes overlay
│   ├── inbox/                      # Git-ignored drop folder for manual/extension JSON batches
│   ├── export/
│   │   ├── matches.parquet         # Sanitized columnar export (~4 MB @ 100k) for web dashboard
│   │   └── summary.json            # Pre-aggregated KPIs for instant initial page paint
│   └── sf6_stats.db                # Git-ignored SQLite 3 WAL DB (rebuildable from archive/)
├── packages/
│   ├── shared/                     # Shared Zod schemas, CFN character/rank enums, Elo helpers
│   ├── cli/                        # `sf6` Bun CLI: ingest, listen, rebuild, recap, export, bench
│   ├── extension/                  # Manifest V3 Chrome Extension for Buckler profile 1155748759
│   └── web/                        # Static Ryu Analytics Dashboard (Vite + ECharts + DuckDB-WASM)
└── .github/
    └── workflows/
        ├── ci.yml                  # PR checks: bun install, typecheck, bun test, extension build
        └── deploy-pages.yml        # Free GitHub Pages build & deploy on push to main
```

---

## 9. Phased Implementation Plan (12 Actionable Pull Requests)

To keep reviews crisp, testable, and safe under branch protection on a Public repo, implementation is split into **12 small, focused PRs** (~150–400 LOC each) across 5 phases.

```mermaid
flowchart LR
    subgraph P1["Phase 1: Foundation & Storage"]
        PR1["PR #1: Bun Monorepo & CI"]
        PR2["PR #2: Shared Schemas & Elo"]
        PR3["PR #3: bun:sqlite & JSONL"]
        PR4["PR #4: Rebuild & 100k Bench"]
    end

    subgraph P2["Phase 2: Engine & Ingestion"]
        PR5["PR #5: Session & FT2 Engine"]
        PR6["PR #6: Normalizer & Bun.serve()"]
        PR7["PR #7: Buckler MV3 Extension"]
    end

    subgraph P3["Phase 3: CLI & Export"]
        PR8["PR #8: sf6 recap & Rivals CLI"]
        PR9["PR #9: Parquet & Summary Export"]
    end

    subgraph P4["Phase 4: Web Dashboard & Pages"]
        PR10["PR #10: Web Shell, MR & Matchups"]
        PR11["PR #11: Remaining 5 Views & Pages CI"]
    end

    subgraph P5["Phase 5: Sync & Extras"]
        PR12["PR #12: Git Sync, OBS & Sheets"]
    end

    PR1 --> PR2 --> PR3 --> PR4 --> PR5 --> PR6 --> PR7
    PR5 --> PR8
    PR5 --> PR9 --> PR10 --> PR11 --> PR12
```

### Implementation Progress Tracker

| PR | Phase | Title | Status | Branch / PR | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| PR #1 | Phase 1 | `chore: bootstrap Bun workspace, configs, and GitHub Actions CI` | ✅ Done | [#1](https://github.com/edwardkcyu/sf6-stats/pull/1) (`27950da`) | Merged to `main`; Bun 1.4.5, root `tsconfig.json`, native `bun check` CI, review/triage skills. |
| PR #2 | Phase 1 | `feat(shared): add SF6 constants, Zod schemas, and Elo math` | ✅ Done | [#2](https://github.com/edwardkcyu/sf6-stats/pull/2) (`65d72b2`) | Merged to `main`; `@sf6-stats/shared` constants, Zod v4 schemas, Elo math, `spec-status` & auto-triage skills, root `README.md`. |
| PR #3 | Phase 1 | `feat(cli): implement bun:sqlite WAL database and JSONL archiver` | ✅ Done | [#3](https://github.com/edwardkcyu/sf6-stats/pull/3) (`8eeaab6`) | Merged to `main`; `bun:sqlite` WAL client, archive-wide JSONL writer/reader, private notes overlay, `packages/cli/test/db.test.ts`. |
| PR #4 | Phase 1 | `perf(cli): add sf6 rebuild command and 100k synthetic benchmark` | ✅ Done | [#4](https://github.com/edwardkcyu/sf6-stats/pull/4) (`a050fa1`) | Merged to `main`; transactional 100k rebuild & 7-query performance benchmark (< 5s rebuild, < 10 ms queries). |
| PR #5 | Phase 2 | `feat(cli): implement sessionizer, FT2 set builder, and MR delta calculator` | ✅ Done | [#6](https://github.com/edwardkcyu/sf6-stats/pull/6) (`8242601`) | Merged to `main`; modular `packages/cli/src/engine/` reconstruction engine & `packages/cli/test/reconstruct.test.ts`. |
| PR #6 | Phase 2 | `feat(cli): add Buckler normalizer, inbox watcher, and Bun.serve() ingest server` | ✅ Done | [#7](https://github.com/edwardkcyu/sf6-stats/pull/7) (`65ac1f6`) | Merged to `main`; Buckler normalizer, inbox ingest pipeline & watcher, `Bun.serve()` ingest server, and `sf6 log`. |
| PR #7 | Phase 2 | `feat(extension): build Manifest V3 Chrome extension & bookmarklet with bun build` | ✅ Done | [#8](https://github.com/edwardkcyu/sf6-stats/pull/8) (`392f900`) | Merged to `main`; MV3 extension, bookmarklet, and live `1155748759` calibration (`pre-match` MR default + Year 2/3/4 character IDs, finalized in [#9](https://github.com/edwardkcyu/sf6-stats/pull/9) `91e3755`). |
| PR #8 | Phase 3 | `feat(cli): add sf6 recap session summary card and rival lookup` | ✅ Done | [#10](https://github.com/edwardkcyu/sf6-stats/pull/10) (`ae94b47`) | Merged to `main`; `sf6 recap` session summary card & `sf6 rivals` H2H lookup. |
| PR #9 | Phase 3 | `feat(cli): implement Parquet and summary.json static exporter` | ✅ Done | [#11](https://github.com/edwardkcyu/sf6-stats/pull/11) (`03cd36b`) | Merged to `main`; `hyparquet-writer` Parquet & `summary.json` static exporter stripping all private notes/overlay fields. |
| PR #10 | Phase 4 | `feat(web): scaffold Vite + ECharts + DuckDB-WASM app with MR & Matchup views` | ✅ Done | [#12](https://github.com/edwardkcyu/sf6-stats/pull/12) (`6d7caae`) | Merged to `main`; Vite + React + ECharts + DuckDB-WASM dashboard with FilterBar, MR Trajectory, and Matchup Matrix. |
| PR #11 | Phase 4 | `feat(web): add adaptation, 1P/2P, finish, stamina & rival views + Pages deploy` | ✅ Done | [#13](https://github.com/edwardkcyu/sf6-stats/pull/13) (`c970d9d`) | Merged to `main`; FT2 Adaptation, 1P/2P Side Audit, Round Finishes, Session Stamina & Tilt, Regional Rivals, and GitHub Pages deploy workflow. |
| PR #12 | Phase 5 | `feat(cli): add sf6 sync --push automation, OBS overlay, and Sheets summary export` | ✅ Done | [#15](https://github.com/edwardkcyu/sf6-stats/pull/15) (`c6e862f`) | Merged to `main`; `sf6 sync --push` automation (PR-branch routing for protected `main` added in [#21](https://github.com/edwardkcyu/sf6-stats/pull/21) `8ab69e7`), local OBS `/overlay` widget, and `< 1,000`-row Google Sheets CSV/API exporter. |

### Phase 1 — Foundation & Storage Core

#### PR #1: `chore: bootstrap Bun workspace, configs, and GitHub Actions CI`
- **Scope**: ~150 LOC | **Files**: `package.json`, `tsconfig.base.json`, `.gitignore`, `config/player.json`, `config/phases.json`, `.github/workflows/ci.yml`
- **Deliverables**:
  - Configure Bun workspaces (`packages/*`), base strict TypeScript config, and `sf6` bin script aliases.
  - Pre-populate `config/player.json` (`cfnId: 1155748759`, `mainChar: "ryu"`, `locale: "en"`) and `config/phases.json`.
  - Configure `.gitignore` to protect `data/sf6_stats.db*`, `data/inbox/`, `data/private/`, and `.env*`.
  - Add GitHub Actions CI running `bun install --frozen-lockfile`, typecheck, and `bun test` on every PR.
- **Verification**: `bun install && bun run typecheck && bun test`

#### PR #2: `feat(shared): add SF6 constants, Zod schemas, and Elo math`
- **Scope**: ~250 LOC | **Files**: `packages/shared/src/constants.ts`, `schemas.ts`, `elo.ts`, `index.ts`, `test/elo.test.ts`
- **Deliverables**:
  - SF6 Buckler `character_id` ↔ slug map (including `1: "ryu"`), numeric rank tier enums (Rookie 1 through Legend), and control-type enums.
  - Strict Zod schemas: `ArchiveMatchSchema`, `BucklerRawMatchSchema`, and `PrivateNotesSchema`.
  - Expected win probability & Elo delta helpers (`expectedWinRate`, `estimatedMrDelta`).
- **Verification**: `bun test packages/shared`

#### PR #3: `feat(cli): implement bun:sqlite WAL database and JSONL archiver`
- **Scope**: ~300 LOC | **Files**: `packages/cli/src/db/schema.sql`, `client.ts`, `archive.ts`, `notes.ts`, `test/db.test.ts`
- **Deliverables**:
  - Open `data/sf6_stats.db` via `bun:sqlite` with WAL mode, foreign keys, and all Section 5 tables & composite indexes.
  - Implement append-only `phase_XX.jsonl` writer (`Bun.write` / file append) and line-streaming reader (`Bun.file`) skipping known `replay_id`s.
  - Load optional local-only `data/private/notes.json` overlay without ever touching `data/archive/`.
- **Verification**: `bun test packages/cli/test/db.test.ts`

#### PR #4: `perf(cli): add sf6 rebuild command and 100k synthetic benchmark`
- **Scope**: ~250 LOC | **Files**: `packages/cli/src/commands/rebuild.ts`, `packages/cli/src/bench/seed100k.ts`, `test/bench.test.ts`
- **Deliverables**:
  - `sf6 rebuild`: populates a staging SQLite database inside `db.transaction()` from `data/archive/*.jsonl` + `data/private/notes.json`, then atomically publishes it over `sf6_stats.db` via `rename()` (SQL rollback covers staging only; failures before `rename()` leave any existing DB intact, and post-rename cleanup is reported separately).
  - `sf6 bench:100k`: generates 100,000 realistic Ryu Ranked matches across multiple Phases and benchmarks rebuild time and all 7 analytical queries.
- **Acceptance & Verification**: `bun run sf6 bench:100k` asserts `sf6_stats.db < 45 MB`, full 100k rebuild `< 5s`, and every indexed analytical query `< 10 ms`.

### Phase 2 — Reconstruction Engine & Buckler `1155748759` Ingestion

#### PR #5: `feat(cli): implement sessionizer, FT2 set builder, and MR delta calculator`
- **Scope**: ~350 LOC | **Files**: `packages/cli/src/engine/sessions.ts`, `sets.ts`, `ratings.ts`, `reconstruct.ts`, `test/reconstruct.test.ts`
- **Deliverables**:
  - Deterministic 45-minute inactivity gap session clustering (`sessions` table).
  - Best-of-3 `FT2` set grouping separating completed `WIN`/`LOSS` sets from `ONE_AND_DONE_WIN`/`ONE_AND_DONE_LOSS` and `DRAW`.
  - Chronological intra-phase `my_mr_before`, `my_mr_after`, and `mr_delta` calculation strictly isolated within each `phase_id`.
- **Verification**: `bun test packages/cli/src/engine` (covering disconnects, consecutive sets vs. same opponent, and phase-reset boundaries).

#### PR #6: `feat(cli): add Buckler normalizer, inbox watcher, and Bun.serve() ingest server`
- **Scope**: ~350 LOC | **Files**: `packages/cli/src/ingest/normalize.ts`, `pipeline.ts`, `server.ts`, `commands/log.ts`, `test/ingest.test.ts`
- **Deliverables**:
  - Buckler raw match normalizer matching `short_id === 1155748759` to assign `my_side = 1 | 2`, `my_*`, and `opp_*` fields.
  - `sf6 ingest`: processes `data/inbox/*.json` idempotently (`INSERT OR IGNORE` + append unseen matches to `phase_XX.jsonl` + run reconstructor).
  - `sf6 listen`: local HTTP server via `Bun.serve()` (`127.0.0.1:47654`) exposing `GET /health`, `GET /known-replays`, and `POST /ingest`.
  - `sf6 log`: interactive/flag-based CLI manual logger fallback.
- **Verification**: `bun test packages/cli/src/ingest`

#### PR #7: `feat(extension): build Manifest V3 Chrome extension & bookmarklet with bun build`
- **Scope**: ~300 LOC | **Files**: `packages/extension/manifest.json`, `src/background.ts`, `src/content.ts`, `src/popup.ts`, `build.ts`, `test/parser.test.ts`
- **Deliverables**:
  - Chrome Manifest V3 extension (plus bookmarklet snippet) reading `window.__NEXT_DATA__.buildId` on `streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank`.
  - Fetches `/_next/data/<buildId>/en/profile/1155748759/battlelog/rank.json?sid=1155748759&page=1..10` with 2.5s jittered pacing and early-exit against `/known-replays`.
  - Posts batch to `http://127.0.0.1:47654/ingest` (or falls back to downloading `buckler_batch_<ts>.json` into `data/inbox/`).
  - Verify against a live capture of `1155748759` to lock in pre-match vs. post-match MR field calibration.
- **Verification**: `bun run --cwd packages/extension build && bun test packages/extension`

### Phase 3 — CLI Analytics & Static Export

#### PR #8: `feat(cli): add sf6 recap session summary card and rival lookup`
- **Scope**: ~250 LOC | **Files**: `packages/cli/src/commands/recap.ts`, `rivals.ts`, `test/recap.test.ts`
- **Deliverables**:
  - `sf6 recap` terminal card printing last session W–L, Net MR, Peak MR, best/worst matchups, FT2 adaptation split, and 1P vs. 2P win rate.
  - `sf6 rivals` showing lifetime & current-phase head-to-head records by immutable `opp_cfn_id` plus private notes.
- **Verification**: `bun test packages/cli/src/commands`

#### PR #9: `feat(cli): implement Parquet and summary.json static exporter`
- **Scope**: ~250 LOC | **Files**: `packages/cli/src/commands/export.ts`, `test/export.test.ts`
- **Deliverables**:
  - `sf6 export` generates `data/export/matches.parquet` (~4 MB @ 100k rows) and `data/export/summary.json` directly from `sf6_stats.db`.
  - Explicitly strips `data/private/notes.json` fields so exported web artifacts remain 100% safe for Public GitHub Pages hosting.
- **Verification**: `bun run sf6 export && bun test packages/cli/test/export.test.ts`

### Phase 4 — Static Ryu Web Dashboard & GitHub Pages

#### PR #10: `feat(web): scaffold Vite + ECharts + DuckDB-WASM app with MR & Matchup views`
- **Scope**: ~400 LOC | **Files**: `packages/web/package.json`, `src/db/duckdb.ts`, `src/components/FilterBar.tsx`, `src/views/MrTrajectory.tsx`, `src/views/MatchupMatrix.tsx`
- **Deliverables**:
  - Vite + React + Apache ECharts app powered in-browser by DuckDB-WASM loading `matches.parquet` (with `summary.json` instant initial KPIs).
  - Global filters: Phase, Patch, Opponent Control Type (`Classic`/`Modern`), and Date Range.
  - **View 1**: Phase MR Trajectory + 25/100 EMA + Milestone Bands (`1500/1600/1700/1800`).
  - **View 2**: Matchup Matrix (`Opponent × Classic/Modern`, Match/FT2 Win%, Net MR, Elo Edge).
- **Verification**: `bun run --cwd packages/web build && bun test packages/web`

#### PR #11: `feat(web): add adaptation, 1P/2P, finish, stamina & rival views + Pages deploy`
- **Scope**: ~400 LOC | **Files**: `packages/web/src/views/Ft2Adaptation.tsx`, `SideAudit.tsx`, `RoundFinishes.tsx`, `SessionStamina.tsx`, `RivalsTable.tsx`, `.github/workflows/deploy-pages.yml`
- **Deliverables**:
  - Implement remaining 5 Ryu views from Section 7 (**FT2 Adaptation**, **1P vs. 2P Side Audit**, **Round Finish Profile**, **Session Stamina & Tilt Cliff**, **Regional Rival Table**).
  - Add `.github/workflows/deploy-pages.yml` bundling `packages/web` with `data/export/*` and deploying free to GitHub Pages on push to `main`.
- **Verification**: `bun run --cwd packages/web test && bun run --cwd packages/web build` (tested against 100k exported Parquet `< 200 ms` filter updates).

### Phase 5 — Sync Automation & Optional Integrations

#### PR #12: `feat(cli): add sf6 sync --push automation, OBS overlay, and Sheets summary export`
- **Scope**: ~300 LOC | **Files**: `packages/cli/src/commands/sync.ts`, `packages/cli/src/ingest/overlay.ts`, `packages/cli/src/commands/export-sheets.ts`
- **Deliverables**:
  - `sf6 sync --push`: runs `ingest` → `export` → commits updated `data/archive/phase_XX.jsonl` & `data/export/*` → pushes to GitHub (triggering Pages auto-deploy).
  - Local OBS Browser Source widget (`http://127.0.0.1:47654/overlay`) on `Bun.serve()` showing live Session W–L and Net MR.
  - Optional `< 1,000-row` Google Sheets summary CSV/API pusher (Phase rollups, daily summary, Matchup Matrix).
- **Verification**: `bun test` (full workspace suite green).
