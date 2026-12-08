# sf6-stats

Local-first, `$0/month` **Street Fighter 6** Ranked match tracker and **Ryu** competitive analytics stack. Built on pure Bun (`bun:sqlite` WAL mode), phase-partitioned `.jsonl` backups, and static Parquet / DuckDB-WASM exports for GitHub Pages.

## Quick Start

```bash
bun install
bun run typecheck
bun test
bun run sf6 --help
```

## Documentation

- [Spec Index & Status Registry](./spec/README.md) — overview and live status of all architectural and feature specs
- [Architecture & 12-PR Implementation Plan](./spec/PLAN.md) — system design, SQLite schema, 100k-match scale targets, and live PR progress tracker
- [Buckler `/play` Stats Page — Latest MR Settlement Plan](./spec/PLAY_STATS_MR_PLAN.md) — using `/profile/{cfnId}/play` per-character ratings to settle the newest match's MR safely
- [Full Game History View (First Page) — Design, Spec & Implementation Plan](./spec/GAME_HISTORY_PLAN.md) — chronological match-by-match history tracking rivals, MR transitions, and instant first-page paint
- [Workspace Rules & Privacy Invariants](./AGENTS.md) — public-repo safety guardrails, pure Bun stack constraints, and SF6 domain rules
