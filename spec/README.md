# SF6 Stats — Specification Index & Status Registry

> **Spec Registry**: 7 / 8 active specs done (31 / 32 tracked PRs merged) · Last updated: 2026-12-20

This registry gives AI agents and contributors a single entry point to see all architectural and feature specifications in `sf6-stats`, their current implementation status, and shipped post-roadmap PRs on `main`.

## Spec Registry

| Spec | Scope | Status | Progress | Last Updated | Summary |
| :--- | :--- | :--- | :--- | :--- | :--- |
| [`PLAN.md`](./PLAN.md) | Foundational Architecture (Phases 1–5) | ✅ Done | 12 / 12 PRs | 2026-12-08 | Pure Bun + `bun:sqlite` WAL + phase-partitioned `.jsonl` + Parquet/DuckDB-WASM stack, MV3 extension/bookmarklet, `sf6` CLI, 7-view web dashboard, `sf6 sync --push`, OBS overlay, and Sheets summary export. |
| [`PLAY_STATS_MR_PLAN.md`](./PLAY_STATS_MR_PLAN.md) | Tail-Match MR Settlement (`/play`) | ✅ Done | 2 / 2 PRs | 2026-12-08 | Captures `/profile/{cfnId}/play` per-character ratings into `rating_snapshots.jsonl`, runs a 6-part Elo validation gate to settle the newest match's MR, and surfaces `latestProfileMr` in `summary.json` and the web `KpiStrip`. |
| [`GAME_HISTORY_PLAN.md`](./GAME_HISTORY_PLAN.md) | Full Game History (First Page) | ✅ Done | 3 / 3 PRs | 2026-12-10 | Chronological match-by-match history as the default landing page tracking rivals (immutable `opp_cfn_id`, H2H badges, drill-down), MR/LP transitions, instant `summary.json` first paint, and 100k-scale DuckDB-WASM pagination. |
| [`AUTOMATED_SYNC_PLAN.md`](./AUTOMATED_SYNC_PLAN.md) | Automated Remote Sync & Lean Dashboard (v2) | ✅ Done | 4 / 4 PRs | 2026-12-10 | Locked v2 plan: Chrome MV3 background alarms + direct Buckler fetch -> Cloudflare Worker (API + Static Assets) + D1 free tier via `wrangler.jsonc`, Bun monorepo, public Match History + MR/LP Score Chart UI, code-only Workers deploy workflow, `sf6 pull` backup CLI, and `v1.0.0` tag checkpoint before pruning v1 views. |
| [`DAILY_PERFORMANCE_PLAN.md`](./DAILY_PERFORMANCE_PLAN.md) | Daily Performance Analytics | ✅ Done | 3 / 3 PRs | 2026-12-13 | Browser-local daily performance engine (`Net MR`/`LP`, W-L/Win%, Elo-adjusted edge, and implied Elo Performance Rating) in `@sf6-stats/shared`, epoch-bounded date filtering in `packages/worker`, and a dedicated Daily Performance dashboard section + Today KPI card + click-to-filter day drill-down in `packages/web`. |
| [`WORKER_CACHE_AND_D1_OPTIMIZATION_PLAN.md`](./WORKER_CACHE_AND_D1_OPTIMIZATION_PLAN.md) | Worker Caching & D1 Read Optimization | ✅ Done | 2 / 2 PRs | 2026-12-19 | Eliminates D1 full-table/index scans and double trajectory scans via trigger-maintained counter tables, `MIN`/`MAX` indexes, and single-pass KPI aggregation, and adds zoneless Cloudflare Workers Caching (`cache.enabled`) with `Cache-Tag` purge on `/api/ingest`. |
| [`AI_WORKFLOW_VERIFICATION_PLAN.md`](./AI_WORKFLOW_VERIFICATION_PLAN.md) | AI Workflow, Alignment & Self-Verification | ✅ Done | 3 / 3 PRs | 2026-12-20 | Adopts poteto/pstack principles: Trust Pyramid guardrails (pre-commit + CI privacy scan, architecture invariant tests, linter), `reframe` + `grill-me` upstream alignment skills, and `verify-sf6-stats` local `workerd`/D1/browser runtime verification with feature maps. |
| [`CORNER_PRESSURE_TRACKING_PLAN.md`](./CORNER_PRESSURE_TRACKING_PLAN.md) | Corner Pressure Tracking (`/play` Battle Stats) | 🚧 In Progress | 2 / 3 PRs | 2026-12-20 | Piggybacks `pageProps.play.battle_stats` onto existing `/play.json` syncs to persist rolling 100-match Corner Pressure (`corner_time` vs. `cornered_time`), 4 mode play-count watermarks, and strict-validated `extra_stats_json` in D1, served via cached `GET /api/play-stats` and visualized in a `KpiStrip` card + dedicated `CornerPressure` ECharts section. |

## Shipped Post-Roadmap & Workflow PRs

Notable PRs merged to `main` outside the numbered spec PR tables so AI agents have an accurate picture of current repository behavior:

| PR | Commit | Summary |
| :--- | :--- | :--- |
| [#5](https://github.com/edwardkcyu/sf6-stats/pull/5) | `42509e9` | `.coderabbit.yaml` noise tuning and 2-round triage budget. |
| [#9](https://github.com/edwardkcyu/sf6-stats/pull/9) | `91e3755` | Live `1155748759` pre-match MR default and Year 2/3/4 Buckler character IDs calibration. |
| [#14](https://github.com/edwardkcyu/sf6-stats/pull/14) | `01874c8` | `.worktreeinclude` local test data copy in `create-worktree.sh`. |
| [#16](https://github.com/edwardkcyu/sf6-stats/pull/16) | `fa74d2b` | Initial Phase 14 archive & web exports (155 matches). |
| [#19](https://github.com/edwardkcyu/sf6-stats/pull/19) | `3b006da` | Mandatory 90s post-PR/post-push CodeRabbit monitor timer in skills & `AGENTS.md`. |
| [#21](https://github.com/edwardkcyu/sf6-stats/pull/21) | `8ab69e7` | `sf6 sync --push` PR-branch routing for protected `main`. |
| [#22](https://github.com/edwardkcyu/sf6-stats/pull/22) | `607ee3b` | Live `rating_snapshots.jsonl` capture settling tail match `SJSCX8Y6B` (`1244 -> 1253 MR`). |
| [#28](https://github.com/edwardkcyu/sf6-stats/pull/28) | `7627820` | Phase 14 archive & web exports update (175 matches). |
| [#29](https://github.com/edwardkcyu/sf6-stats/pull/29) | `e4c1579` | Skip `data/archive/**` in `.coderabbit.yaml` so data-sync PRs bypass review. |

## Spec Lifecycle & Tracking Contract

- **Naming & Location**: Place every spec directly under `spec/` using `UPPER_SNAKE_CASE.md` (keep existing filenames stable so skill scripts and docs links never break).
- **Required Top-of-File Status Block**: Every spec under `spec/` must include:
  - `> **Spec Status**: <badge>`
  - `> **Spec Progress**: <done> / <total> PRs merged (...) · Last updated: YYYY-MM-DD`
  - `> **Spec Index**: [spec/README.md](./README.md)`
- **Required PR Tracker Table**: Every spec must include a `### Implementation Progress Tracker` section with a Markdown table (`| PR | ... | Status | Branch / PR | Notes |`).
- **Canonical Document Badges**: `📝 Draft`, `⬜ Not Started`, `🚧 In Progress` (partial PRs done), `✅ Done` (all PRs done), `🗄️ Superseded`
- **Canonical PR Row Badges**: `⬜ Not Started`, `✅ Done` (marked `✅ Done` directly inside the feature PR itself — no PR number, merge SHA, or follow-up sync PR needed)
- **Authoring & Verification**:
  - Author new specs using [`.agents/skills/spec-authoring/SKILL.md`](../.agents/skills/spec-authoring/SKILL.md).
  - Keep status synchronized using [`.agents/skills/spec-status/SKILL.md`](../.agents/skills/spec-status/SKILL.md).
  - Validate all specs and this registry with `./.agents/skills/spec-status/scripts/check-spec-status.sh`.
