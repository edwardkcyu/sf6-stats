# <Feature or Architecture Title>

> **Spec Status**: 📝 Draft  
> **Spec Progress**: 0 / 0 PRs merged (scoping) · Last updated: YYYY-MM-DD  
> **Spec Index**: [spec/README.md](./README.md) · **Related Specs**: [PLAN.md](./PLAN.md)

<!--
Template guidance (remove this comment block before merging):
- Valid Spec Status badges: 📝 Draft | ⬜ Not Started | 🚧 In Progress | ✅ Done | 🗄️ Superseded
- Valid PR row Status badges: ⬜ Not Started | ✅ Done (marked ✅ Done directly inside the feature PR)
- Once PRs are scoped, set Spec Status to ⬜ Not Started and update Spec Progress to `0 / N PRs merged (...) · Last updated: YYYY-MM-DD`.
- Register this file in spec/README.md and validate with `./.agents/skills/spec-status/scripts/check-spec-status.sh`.
-->

---

## 1. Problem Statement & Goals

Describe the concrete problem, user/player need, and measurable success criteria.

---

## 2. Architecture & Data Flow

Explain how data flows across `packages/shared`, `packages/worker`, `packages/cli`, `packages/extension`, and `packages/web`, and include a Mermaid diagram if helpful.

---

## 3. Decisions & Non-Goals

### Decisions

- Record resolved `/grill-me` design-tree decisions and trade-offs here.

### Non-Goals

- List explicit out-of-scope items and rejected speculative surface area here.

---

## 4. Domain, Privacy & Stack Invariants

Confirm compliance with `AGENTS.md`:
- **Public-Repo Privacy**: No secrets, cookies, `INGEST_TOKEN`, `.env*`, `.dev.vars*`, `.wrangler/`, or `data/` / local `.db*` files committed or exported.
- **Pure Bun & `workerd` Stack**: Uses Bun built-ins (`bun:sqlite`, `Bun.serve()`, `Bun.file()`, `bun test`, `bun build`), while `packages/worker` targets Web Standard APIs (`workerd`) + Cloudflare D1 (`env.DB`).
- **SF6 Domain Rules**: `replay_id` idempotency, intra-`phase_id` `mr_delta` isolation, and browser-authenticated Buckler capture only.

---

## 5. Package-by-Package File Changes

- **`packages/shared`**: ...
- **`packages/worker`**: ...
- **`packages/cli`**: ...
- **`packages/extension`**: ...
- **`packages/web`**: ...

---

## 6. Phased PR Breakdown & Verification Plan

### Implementation Progress Tracker

| PR | Scope | Title | Status | Branch / PR | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |

<!--
Example PR row when ready to move from 📝 Draft to ⬜ Not Started:
| PR A | Shared + CLI | `feat(cli): ...` | ⬜ Not Started | — | Pending implementation. |
-->

### PR Scope Breakdown

1. **PR A — `feat(...): ...`**
   - Scope & acceptance criteria.

### Runtime Verification Plan

- **Local `workerd` / API checks** *(if touching `packages/worker` or API contracts)*: endpoints, auth/CORS, `Cache-Tag` / `CDN-Cache-Control` headers, and D1 query plans.
- **Browser / DOM / console checks** *(if touching `packages/web` or `packages/extension`)*: rendered views, interactive flows, URL round-trips, and zero console/network errors.
- **Feature map updates**: feature map file(s) to add or update under `.agents/skills/verify-sf6-stats/features/`.

### Verification Commands

```bash
bun run typecheck
bun run lint
bun run fmt:check
bun test
./.agents/skills/spec-status/scripts/check-spec-status.sh --ci
./.agents/skills/git-pr-workflow/scripts/check-public-safety.sh
```
