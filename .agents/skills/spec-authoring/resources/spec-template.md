# <Feature or Architecture Title>

> **Spec Status**: 📝 Draft  
> **Spec Progress**: 0 / 0 PRs merged (scoping) · Last updated: YYYY-MM-DD  
> **Spec Index**: [spec/README.md](./README.md) · **Related Specs**: [PLAN.md](./PLAN.md)

<!--
Template guidance (remove this comment block before merging):
- Valid Spec Status badges: 📝 Draft | ⬜ Not Started | 🚧 In Progress | 👀 In Review | ✅ Done | ⏸️ Blocked | 🗄️ Superseded
- Use 📝 Draft when the Implementation Progress Tracker has 0 PR rows.
- Once PRs are scoped, set Spec Status to ⬜ Not Started (or 🚧 In Progress) and update Spec Progress to `0 / N PRs merged (...) · Last updated: YYYY-MM-DD`.
- Register this file in spec/README.md and validate with `./.agents/skills/spec-status/scripts/check-spec-status.sh`.
-->

---

## 1. Problem Statement & Goals

Describe the concrete problem, user/player need, and measurable success criteria.

---

## 2. Architecture & Data Flow

Explain how data flows across `packages/shared`, `packages/cli`, `packages/extension`, and `packages/web`, and include a Mermaid diagram if helpful.

---

## 3. Domain, Privacy & Stack Invariants

Confirm compliance with `AGENTS.md`:
- **Public-Repo Privacy**: No secrets, cookies, `.env*`, `data/sf6_stats.db*`, `data/inbox/`, or `data/private/` notes committed or exported.
- **Pure Bun Stack**: Uses Bun built-ins (`bun:sqlite`, `Bun.serve()`, `Bun.file()`, `bun test`, `bun build`).
- **SF6 Domain Rules**: `replay_id` idempotency, intra-`phase_id` `mr_delta` isolation, and browser-authenticated Buckler capture only.

---

## 4. Package-by-Package File Changes

- **`packages/shared`**: ...
- **`packages/cli`**: ...
- **`packages/extension`**: ...
- **`packages/web`**: ...

---

## 5. Phased PR Breakdown & Verification Plan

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

### Verification Commands

```bash
bun run typecheck
bun test
./.agents/skills/spec-status/scripts/check-spec-status.sh --ci
```
