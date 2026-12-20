---
name: reframe
description: >-
  Use this skill before planning, /grill-me, or spec-authoring in sf6-stats to
  inspect relevant codebase files and upgrade rough or ambiguous feature ideas
  into precise engineering and SF6 domain terminology, ranked concepts, and a
  rewritten high-density prompt.
---

# Reframe Problem & Domain Terminology (`sf6-stats`)

Turn a rough idea, vague UX request, or architectural hunch into a sharp, repository-grounded prompt before running `/grill-me` or [spec-authoring](../spec-authoring/SKILL.md).

## When to Use

- Before drafting a new feature spec under `spec/` when the problem statement is still fuzzy or conversational.
- When exploring an unfamiliar corner of `sf6-stats` (D1 queries, edge caching, rating math, React filter state, or MV3 capture) and you want the right technical vocabulary before designing.

## Protocol

### 1. Read Repository Context First (Never Frame in the Abstract)

Before proposing any term or rewrite, inspect the files that touch the request:

- Read `AGENTS.md`, [spec/README.md](../../../spec/README.md), and any related specs under `spec/`.
- Inspect the relevant implementation files under `packages/shared`, `packages/worker`, `packages/web`, `packages/extension`, or `packages/cli`.
- Ground every concept in actual `sf6-stats` files, D1 tables/indexes, API routes, and invariants rather than generic textbook advice.

### 2. Surface 8–12 Ranked Domain & Systems Terms

Return **8–12 terms** ranked from highest to lowest architectural leverage, drawing from adjacent fields relevant to `sf6-stats`:

- **Rating & SF6 Analytics**: Elo / K-factor calibration, Wilson score intervals, Empirical Bayes shrinkage, rolling averages, intra-`phase_id` `mr_delta` isolation, LP vs. MR scale separation.
- **SQLite / D1**: covering indexes, keyset pagination, trigger-maintained counters, `EXPLAIN QUERY PLAN` scan elimination, `replay_id` `PRIMARY KEY` idempotency.
- **Cloudflare Workers & Edge Caching**: surrogate-key (`Cache-Tag`) invalidation, `CDN-Cache-Control` / `Vary: Origin`, `workerd` CPU/subrequest budgets, `ASSETS.fetch` SPA fallback.
- **Frontend / React & Chrome MV3**: URL-as-source-of-truth (`searchParams` / `pushState`), abortable queries (`AbortController`), browser-local vs. UTC day boundaries, CSP-safe bundling, least-privilege MV3 capture (`__NEXT_DATA__` / `_next/data`).

For **each term**, write **one concrete line** explaining *how that concept changes what gets built in `sf6-stats`* — skip dictionary definitions.

### 3. Flag Invariant Collisions & YAGNI Scope Risks

Check the idea against `AGENTS.md` before rewriting:

- **Public-Repo Privacy**: no secrets, cookies, `INGEST_TOKEN`, `.env*`, `.dev.vars*`, `.wrangler/`, or `data/` files committed or logged.
- **Pure Bun & `workerd` Stack**: Bun built-ins only; `packages/worker/src/**` (excluding `src/scripts/**`) stays strictly Web Standard APIs.
- **SF6 Domain Rules**: `replay_id` `PRIMARY KEY` idempotency, intra-`phase_id` `mr_delta` isolation, LP vs. MR separation, and user-authenticated Buckler capture only.
- **YAGNI Cut List**: call out speculative fields, filters, or API parameters that can be deferred or dropped.

### 4. Emit a High-Density Rewritten Prompt

Finish with a copy-ready rewritten prompt that weaves together the top-ranked terms, concrete package/file touchpoints, and explicit constraints so it feeds directly into `/grill-me` or [spec-authoring](../spec-authoring/SKILL.md).

## Output Structure

```markdown
### Repo Context Reviewed
- `path/to/file` — one-line takeaway

### Ranked Terms & Architectural Impact (8–12)
1. **<Term>** — <one line: how this changes what gets built in sf6-stats>

### Invariant Checks & Scope Risks
- <invariant check or YAGNI cut>

### Rewritten Prompt
> <copy-ready prompt for /grill-me or spec-authoring>
```
