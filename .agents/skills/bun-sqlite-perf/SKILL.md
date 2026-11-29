---
name: bun-sqlite-perf
description: >-
  Use this skill when writing or modifying bun:sqlite schemas, indexes,
  phase_XX.jsonl archiving, sf6 rebuild, Parquet exports, or 100k-match
  performance benchmarks in sf6-stats.
---

# `bun:sqlite` & 100k-Record Performance Runbook

Maintain sub-10 ms query latency and < 45 MB SQLite footprint across 100,000 SF6 Ranked match records using Bun's built-in primitives.

## Mandatory SQLite Pragmas

Apply these immediately upon opening `data/sf6_stats.db` with `new Database(path, { create: true })`:
```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA temp_store = MEMORY;
```

## Storage & Rebuild Rules

1. **Batch Mutations in `db.transaction()`**: Never insert or update matches row-by-row in autocommit mode during `sf6 rebuild` or `sf6 bench:100k`.
2. **Idempotent Ingestion**: Rely on `INSERT OR IGNORE` keyed by `replay_id` and append only genuinely unseen records to `data/archive/phase_XX.jsonl` via `Bun.write` / file append.
3. **Private Notes Isolation**: Merge `data/private/notes.json` strictly into the local SQLite tables at rebuild time; never write `notes` into `data/archive/*.jsonl`, `data/export/matches.parquet`, or `data/export/summary.json`.
4. **Zero Full-Table Scans on `matches`**: Every analytical query must hit one of the composite indexes (`idx_matches_char_phase_time`, `idx_matches_matchup`, `idx_matches_opp_cfn`, `idx_matches_session`, `idx_matches_side`).

## Verification Steps

1. Run `EXPLAIN QUERY PLAN <sql>` on all 7 dashboard queries and confirm `SEARCH matches USING INDEX ...` (flag any `SCAN matches`).
2. Run the 100k synthetic benchmark (`bun run sf6 bench:100k`) and verify:
   - `data/sf6_stats.db` size `< 45 MB`
   - Full `sf6 rebuild` from 100k `.jsonl` rows `< 5s`
   - All 7 analytical queries execute in `< 10 ms`
