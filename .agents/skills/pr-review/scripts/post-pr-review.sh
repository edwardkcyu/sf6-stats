#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 2 ]]; then
  echo "Usage: $0 <pr_number> <markdown_file>" >&2
  exit 1
fi

PR_NUMBER="$1"
BODY_FILE="$2"

if [[ ! -f "$BODY_FILE" ]]; then
  echo "ERROR: Review file not found: $BODY_FILE" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GH_WRAPPER="$SCRIPT_DIR/../../git-pr-workflow/scripts/gh-edwardkcyu.sh"
MARKER="<!-- sf6-antigravity-pr-review -->"

FIRST_LINE="$(awk '{ sub(/^[[:space:]]+/, ""); if (length) { print; exit } }' "$BODY_FILE")"
if [[ "$FIRST_LINE" != "$MARKER"* ]]; then
  echo "ERROR: Review file must start with marker: $MARKER" >&2
  exit 1
fi

AUTHOR_LOGIN="$("$GH_WRAPPER" api user --jq '.login')"
if [[ ! "$AUTHOR_LOGIN" =~ ^[A-Za-z0-9-]+$ ]]; then
  echo "ERROR: Unexpected GitHub login format: $AUTHOR_LOGIN" >&2
  exit 1
fi

JQ_FILTER='.[] | select(.user.login == "'"$AUTHOR_LOGIN"'" and ((.body // "") | sub("^[[:space:]]+"; "") | startswith("'"$MARKER"'"))) | .id'
MATCH_IDS_RAW="$("$GH_WRAPPER" api --paginate "repos/edwardkcyu/sf6-stats/issues/${PR_NUMBER}/comments" --jq "$JQ_FILTER")"

MATCH_IDS=()
while IFS= read -r line; do
  [[ -n "$line" ]] && MATCH_IDS+=("$line")
done <<< "$MATCH_IDS_RAW"

if [[ ${#MATCH_IDS[@]} -gt 0 ]]; then
  PRIMARY_ID="${MATCH_IDS[0]}"
  "$GH_WRAPPER" api --method PATCH \
    "repos/edwardkcyu/sf6-stats/issues/comments/${PRIMARY_ID}" \
    -F "body=@${BODY_FILE}" >/dev/null
  echo "Updated existing review comment #${PRIMARY_ID} on PR #${PR_NUMBER}."

  for dup_id in "${MATCH_IDS[@]:1}"; do
    "$GH_WRAPPER" api --method DELETE \
      "repos/edwardkcyu/sf6-stats/issues/comments/${dup_id}" >/dev/null
    echo "Removed duplicate review comment #${dup_id} on PR #${PR_NUMBER}."
  done
else
  "$GH_WRAPPER" pr comment "$PR_NUMBER" \
    --repo edwardkcyu/sf6-stats \
    --body-file "$BODY_FILE"
  echo "Posted new review comment on PR #${PR_NUMBER}."
fi
