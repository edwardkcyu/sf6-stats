#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <pr_number>" >&2
  exit 1
fi

PR_NUMBER="$1"
REPO="edwardkcyu/sf6-stats"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GH_WRAPPER="$SCRIPT_DIR/../../git-pr-workflow/scripts/gh-edwardkcyu.sh"

echo "=== CodeRabbit Status for ${REPO} PR #${PR_NUMBER} ==="
CHECKS="$(
  "$GH_WRAPPER" pr view "$PR_NUMBER" --repo "$REPO" --json statusCheckRollup --jq '
    (.statusCheckRollup // [])
    | map(select(((.name // .context // "") | ascii_downcase) | contains("coderabbit")))
    | .[]
    | "- Check: \(.name // .context) | status=\(.status // .state) | conclusion=\(.conclusion // "N/A")"
  '
)"
if [[ -n "$CHECKS" ]]; then
  printf '%s\n' "$CHECKS"
else
  echo "- No CodeRabbit check runs recorded yet."
fi

REVIEWS="$(
  "$GH_WRAPPER" api --paginate "repos/${REPO}/pulls/${PR_NUMBER}/reviews" --jq '
    .[] | select(.user.login == "coderabbitai[bot]")
    | "\n--- Review #\(.id) (\(.state)) ---\n\((.body // "") | sub("^[[:space:]]+"; "") | sub("[[:space:]]+$"; ""))"
  '
)"
ISSUE_COMMENTS="$(
  "$GH_WRAPPER" api --paginate "repos/${REPO}/issues/${PR_NUMBER}/comments" --jq '
    .[] | select(.user.login == "coderabbitai[bot]")
    | "\n--- Issue Comment #\(.id) ---\n\((.body // "") | sub("^[[:space:]]+"; "") | sub("[[:space:]]+$"; ""))"
  '
)"
INLINE_COMMENTS="$(
  "$GH_WRAPPER" api --paginate "repos/${REPO}/pulls/${PR_NUMBER}/comments" --jq '
    .[] | select(.user.login == "coderabbitai[bot]")
    | "\n--- Inline Comment #\(.id) at \(.path):\(.line // .original_line // "?") ---\n\((.body // "") | sub("^[[:space:]]+"; "") | sub("[[:space:]]+$"; ""))"
  '
)"

if [[ -z "$REVIEWS" && -z "$ISSUE_COMMENTS" && -z "$INLINE_COMMENTS" ]]; then
  printf '\nNo CodeRabbit comments found yet on PR #%s.\n' "$PR_NUMBER"
  exit 0
fi

if [[ -n "$REVIEWS" ]]; then
  printf '%s\n' "$REVIEWS"
fi
if [[ -n "$ISSUE_COMMENTS" ]]; then
  printf '%s\n' "$ISSUE_COMMENTS"
fi
if [[ -n "$INLINE_COMMENTS" ]]; then
  printf '%s\n' "$INLINE_COMMENTS"
fi
