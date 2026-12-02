#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <pr_number>" >&2
  exit 1
fi

PR_NUMBER="$1"
if ! [[ "$PR_NUMBER" =~ ^[1-9][0-9]*$ ]]; then
  echo "Error: pr_number must be a positive integer (got: '$PR_NUMBER')" >&2
  exit 1
fi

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

LATEST_REVIEW="$(
  "$GH_WRAPPER" api --paginate "repos/${REPO}/pulls/${PR_NUMBER}/reviews" \
    | jq -s -r '
      (add // [])
      | map(select(.user.login == "coderabbitai[bot]"))
      | if length == 0 then empty else last | "\n--- Latest Review #\(.id) (\(.state)) commit=\(.commit_id // "?") ---\n\((.body // "") | sub("^[[:space:]]+"; "") | sub("[[:space:]]+$"; ""))" end
    '
)"

GRAPHQL_QUERY='query($pr: Int!, $endCursor: String) {
  repository(owner: "edwardkcyu", name: "sf6-stats") {
    pullRequest(number: $pr) {
      reviewThreads(first: 100, after: $endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          comments(first: 20) {
            nodes {
              databaseId
              author { login }
              body
            }
          }
        }
      }
    }
  }
}'

UNRESOLVED_THREADS="$(
  "$GH_WRAPPER" api graphql --paginate -F pr="$PR_NUMBER" -f query="$GRAPHQL_QUERY" \
    | jq -s -r '
      [ .[].data.repository.pullRequest.reviewThreads.nodes[]? ] as $all
      | ($all | map(select(any(.comments.nodes[]?; .author.login == "coderabbitai" or .author.login == "coderabbitai[bot]")))) as $cr
      | ($cr | map(select(.isResolved == false))) as $unresolved
      | "\nUnresolved CodeRabbit threads: \($unresolved | length) / \($cr | length) total",
        (
          $unresolved[]
          | (.comments.nodes | map(select(.author.login == "coderabbitai" or .author.login == "coderabbitai[bot]"))) as $cr_comments
          | "\n--- Thread \(.id) at \(.path // "?"):\(.line // .originalLine // "?") (outdated=\(.isOutdated), comment_id=\($cr_comments[0].databaseId // "?")) ---\n"
            + ($cr_comments | map((.body // "") | sub("^[[:space:]]+"; "") | sub("[[:space:]]+$"; "")) | join("\n\n"))
        )
    '
)"

if [[ -n "$LATEST_REVIEW" ]]; then
  printf '%s\n' "$LATEST_REVIEW"
else
  printf '\nNo CodeRabbit reviews found yet on PR #%s.\n' "$PR_NUMBER"
fi

if [[ -n "$UNRESOLVED_THREADS" ]]; then
  printf '%s\n' "$UNRESOLVED_THREADS"
fi
