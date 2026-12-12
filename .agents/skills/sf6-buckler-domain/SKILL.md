---
name: sf6-buckler-domain
description: >-
  Use this skill when implementing or debugging SF6 data schemas, Buckler's Boot
  Camp battlelog parsing for CFN 1155748759, LP vs. MR delta logic, FT2 set
  reconstruction, session clustering, or Ryu-specific analytics.
---

# SF6 & Buckler's Boot Camp Domain Runbook (`1155748759`)

Enforce Street Fighter 6 ranked semantics and Buckler's Boot Camp constraints across `packages/shared`, `packages/worker`, `packages/cli`, `packages/extension`, and `packages/web`. See [buckler-field-map.md](./references/buckler-field-map.md) for payload routes, tiers, and grouping formulas.

## Key Invariants

1. **Browser-Authenticated Capture Only**: Never build headless Capcom ID login scrapers or anti-bot/CAPTCHA bypasses. Always extract `__NEXT_DATA__` / `_next/data` JSON using the user's authenticated browser session (MV3 extension service worker or tab) with >= 2.5s pacing and early-exit on known `replay_id`.
2. **Side Normalization (`1155748759`)**: Assign `my_side = 1` when `player1_info.player.short_id === 1155748759`, and `my_side = 2` when `player2_info.player.short_id === 1155748759`.
3. **Dual Rating & Phase Boundaries**: Keep `LP` (Rookie 1–Diamond 5) separate from `MR` (Master–Legend), and never compute `mr_delta` across a 3-month Phase reset (`phase_id` change).
4. **Deterministic Sets & Sessions**: Group sessions by 45-minute inactivity gaps (`2700s`) and FT2 sets by `<= 600s` against the same `opp_cfn_id` + matchup, explicitly separating `ONE_AND_DONE_WIN`/`ONE_AND_DONE_LOSS` from full Best-of-3 sets.
