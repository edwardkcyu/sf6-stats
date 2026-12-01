#!/usr/bin/env bash
set -euo pipefail

CHECK_GITHUB=0
if [[ $# -gt 1 ]]; then
  echo "Usage: $0 [--github]" >&2
  exit 1
fi

if [[ $# -eq 1 ]]; then
  case "$1" in
    --github)
      CHECK_GITHUB=1
      ;;
    *)
      echo "Unknown option: $1" >&2
      echo "Usage: $0 [--github]" >&2
      exit 1
      ;;
  esac
fi

REPO_ROOT="$(git rev-parse --show-toplevel)"
SPEC_FILE="$REPO_ROOT/spec/PLAN.md"

if [[ ! -f "$SPEC_FILE" ]]; then
  echo "ERROR: Spec file not found at $SPEC_FILE" >&2
  exit 1
fi

PROGRESS_LINE="$(grep -m1 -E '^> \*\*Spec Progress\*\*:' "$SPEC_FILE" || true)"
if [[ -z "$PROGRESS_LINE" ]]; then
  echo "ERROR: Missing '> **Spec Progress**: ...' summary line in $SPEC_FILE" >&2
  exit 1
fi

REPORTED_COUNTS="$(printf '%s\n' "$PROGRESS_LINE" | sed -nE 's/^> \*\*Spec Progress\*\*: ([0-9]+) \/ ([0-9]+) PRs merged.*/\1 \2/p')"
if [[ -z "$REPORTED_COUNTS" ]]; then
  echo "ERROR: Unable to parse counts from Spec Progress line: $PROGRESS_LINE" >&2
  exit 1
fi

read -r REPORTED_DONE REPORTED_TOTAL <<< "$REPORTED_COUNTS"

TRACKER_SECTION="$(sed -n '/^### Implementation Progress Tracker$/,/^### /p' "$SPEC_FILE")"
ACTUAL_DONE="$(printf '%s\n' "$TRACKER_SECTION" | grep -cE '^\| PR #[0-9]+ \|.*\| ✅ Done \|' || true)"
ACTUAL_TOTAL="$(printf '%s\n' "$TRACKER_SECTION" | grep -cE '^\| PR #[0-9]+ \|' || true)"

echo "=== Spec Status Summary ==="
printf '%s\n\n' "$PROGRESS_LINE"
printf '%s\n' "$TRACKER_SECTION" | grep -E '^\|' || true
echo ""

if [[ "$REPORTED_DONE" -ne "$ACTUAL_DONE" || "$REPORTED_TOTAL" -ne "$ACTUAL_TOTAL" ]]; then
  echo "ERROR: Spec Progress mismatch! Reported ${REPORTED_DONE}/${REPORTED_TOTAL} PRs merged, but tracker table has ${ACTUAL_DONE} Done rows out of ${ACTUAL_TOTAL} PR rows." >&2
  exit 1
fi

echo "Verified tracker consistency: ${ACTUAL_DONE} / ${ACTUAL_TOTAL} PRs marked ✅ Done."
echo ""

echo "=== Active Git Worktrees ==="
git worktree list
echo ""

echo "=== Recent Commits on main ==="
if git rev-parse --verify main >/dev/null 2>&1; then
  git log main --oneline -n 12
else
  git log HEAD --oneline -n 12
fi

if [[ "$CHECK_GITHUB" -eq 1 ]]; then
  echo ""
  echo "=== Live GitHub PR States (edwardkcyu/sf6-stats) ==="
  bun -e '
    const res = await fetch(
      "https://api.github.com/repos/edwardkcyu/sf6-stats/pulls?state=all&per_page=20",
      { headers: { Accept: "application/vnd.github+json", "User-Agent": "sf6-stats-spec-status" } }
    );
    if (!res.ok) {
      console.error(`GitHub API error: ${res.status} ${res.statusText}`);
      process.exit(1);
    }
    const pulls = await res.json();
    const rows = pulls.map((pr) => ({
      number: pr.number,
      title: pr.title,
      state: pr.merged_at ? "MERGED" : String(pr.state).toUpperCase(),
      headRefName: pr.head?.ref ?? "",
      mergedAt: pr.merged_at ?? null,
    }));
    console.log(JSON.stringify(rows, null, 2));
  '
fi
