# Buckler's Boot Camp & SF6 Domain Reference

## 1. Profile & Next.js Battlelog Endpoints (`1155748759`)
- **Profile URL**: `https://www.streetfighter.com/6/buckler/en/profile/1155748759`
- **Ranked Battlelog Page**: `https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank`
- **Internal Next.js JSON Route** (read `buildId` dynamically from `window.__NEXT_DATA__.buildId`):
  `https://www.streetfighter.com/6/buckler/_next/data/<buildId>/en/profile/1155748759/battlelog/rank.json?sid=1155748759&page=<1..10>`
- **History Cap**: ~100 most recent Ranked matches (10 pages × 10 matches). Sync post-session and early-exit once a known `replay_id` is encountered.

## 2. Side Normalization & Player Keys
- **Immutable Player Key**: `short_id` (`cfn_id`, 10-digit integer). Store `opp_name_snapshot` per match because Fighter Names can change.
- **Side Rule**:
  - `player1_info.player.short_id === 1155748759` → `my_side = 1` (1P / Left), opponent = `player2_info`
  - `player2_info.player.short_id === 1155748759` → `my_side = 2` (2P / Right), opponent = `player1_info`
- **Character Identifiers**:
  - Primary main: **Ryu** (`"ryu"`, Buckler `character_id: 1`).
  - Buckler payloads/routes use lowercase internal slugs (e.g., `"ryu"`, `"luke"`, `"kimberly"`, `"marisa"`, plus historical internal tags like `"gouki"` for Akuma and `"vega"` for M. Bison); verify exact numeric `character_id` ↔ slug pairs against a captured `__NEXT_DATA__` payload in PR #2 / PR #7.
- **Control Types**: `'classic'` | `'modern'` | `'dynamic'` (ranked uses `'classic'` or `'modern'`).

## 3. Dual Rating Regimes & Master Sub-Tiers
- **`LP` (League Points)**: Rookie 1 through Diamond 5; cumulative progression with no phase resets.
- **`MR` (Master Rate)**: Master League Elo-style rating (baseline ~`1500 MR`):
  - **Master**: baseline / `< 1600 MR`
  - **High Master**: `1600+ MR`
  - **Grand Master**: `1700+ MR`
  - **Ultimate Master**: `1800+ MR`
  - **Legend**: Top 500 globally during the active Phase
- **Phases**: ~3-month competitive windows (Feb, May, Aug, Nov) with soft MR resets scaled from the previous phase's final MR. Never compute `mr_delta` across different `phase_id`s.

## 4. Round Finish Codes & Set / Session Clustering
- **Round Finish Tags**: `KO`, `OD` (Overdrive), `SA1`, `SA2`, `SA3`, `CA` (Critical Art), `P` (Perfect), `TO` (Time Over), `CHIP` (Burnout chip KO).
- **Session Clustering**: Chronological `played_at` gap `> 2700s` (45 min) or `phase_id` change starts a new `session_id`.
- **FT2 Set Grouping**: Within the same `session_id` & `phase_id`, consecutive games with identical `opp_cfn_id`, `my_char_id`, and `opp_char_id`, `played_at - prev.played_at <= 600s` (10 min), and `games_won < 2 && games_lost < 2`.
  - Outcomes: `'WIN'` (2-x), `'LOSS'` (x-2), `'ONE_AND_DONE_WIN'` (1-0), `'ONE_AND_DONE_LOSS'` (0-1), `'DRAW'`.
