## Summary

<!-- 1–3 sentence overview of what changed, why, and the related spec PR (if applicable). -->

### Changes

<!-- Group bullets by package or area, naming concrete files and symbols. -->

- **`packages/...`**:
  - ...
- **Left untouched**: ...

### Verification

<!-- Record exact commands run and observed results. Include a `Verification Evidence` block for `packages/worker` or `packages/web` PRs (or note `n/a` when untouched). -->

- `bun run typecheck` —
- `bun run lint` —
- `bun run fmt:check` —
- `bun test` —
- `./.agents/skills/spec-status/scripts/check-spec-status.sh --ci` —
- `./.agents/skills/git-pr-workflow/scripts/check-public-safety.sh` —
- Runtime verification (`verify-sf6-stats`):
