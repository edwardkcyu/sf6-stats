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

EXISTING_ID="$(
  "$GH_WRAPPER" api --paginate --slurp "repos/edwardkcyu/sf6-stats/issues/${PR_NUMBER}/comments" \
    | python3 -c '
import json, sys
marker = sys.argv[1]
raw = sys.stdin.read().strip()
pages = json.loads(raw) if raw else []
comments = [item for entry in pages for item in (entry if isinstance(entry, list) else [entry])]
for c in comments:
    if marker in (c.get("body") or ""):
        print(c["id"])
        break
' "$MARKER"
)"

if [[ -n "$EXISTING_ID" ]]; then
  python3 -c '
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    print(json.dumps({"body": f.read()}))
' "$BODY_FILE" | "$GH_WRAPPER" api --method PATCH \
    "repos/edwardkcyu/sf6-stats/issues/comments/${EXISTING_ID}" \
    --input - >/dev/null
  echo "Updated existing review comment #${EXISTING_ID} on PR #${PR_NUMBER}."
else
  "$GH_WRAPPER" pr comment "$PR_NUMBER" \
    --repo edwardkcyu/sf6-stats \
    --body-file "$BODY_FILE"
  echo "Posted new review comment on PR #${PR_NUMBER}."
fi
