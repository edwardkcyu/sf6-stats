#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <pr_number>" >&2
  exit 1
fi

PR_NUMBER="$1"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GH_WRAPPER="$SCRIPT_DIR/../../git-pr-workflow/scripts/gh-edwardkcyu.sh"

python3 - "$GH_WRAPPER" "$PR_NUMBER" <<'PY'
import json
import subprocess
import sys

gh_wrapper, pr_number = sys.argv[1], sys.argv[2]
repo = "edwardkcyu/sf6-stats"

def run_gh_json(args):
    out = subprocess.check_output([gh_wrapper, *args], text=True).strip()
    return json.loads(out) if out else []

def run_gh_paginated(endpoint):
    pages = run_gh_json(["api", "--paginate", "--slurp", endpoint])
    items = []
    for entry in pages:
        if isinstance(entry, list):
            items.extend(entry)
        else:
            items.append(entry)
    return items

pr_meta = run_gh_json(["pr", "view", pr_number, "--repo", repo, "--json", "statusCheckRollup"])
checks = [
    c for c in (pr_meta.get("statusCheckRollup") or [])
    if "coderabbit" in (c.get("name") or c.get("context") or "").lower()
]

issue_comments = run_gh_paginated(f"repos/{repo}/issues/{pr_number}/comments")
reviews = run_gh_paginated(f"repos/{repo}/pulls/{pr_number}/reviews")
inline_comments = run_gh_paginated(f"repos/{repo}/pulls/{pr_number}/comments")

def is_coderabbit(item):
    login = ((item.get("user") or {}).get("login") or "").lower()
    return login == "coderabbitai[bot]"

cr_issue = [c for c in issue_comments if is_coderabbit(c)]
cr_reviews = [r for r in reviews if is_coderabbit(r)]
cr_inline = [c for c in inline_comments if is_coderabbit(c)]

print(f"=== CodeRabbit Status for {repo} PR #{pr_number} ===")
if checks:
    for chk in checks:
        name = chk.get("name") or chk.get("context")
        status = chk.get("status") or chk.get("state")
        conclusion = chk.get("conclusion") or "N/A"
        print(f"- Check: {name} | status={status} | conclusion={conclusion}")
else:
    print("- No CodeRabbit check runs recorded yet.")

if not (cr_issue or cr_reviews or cr_inline):
    print(f"\nNo CodeRabbit comments found yet on PR #{pr_number}.")
    sys.exit(0)

for r in cr_reviews:
    print(f"\n--- Review #{r.get('id')} ({r.get('state')}) ---")
    print((r.get("body") or "").strip())

for c in cr_issue:
    print(f"\n--- Issue Comment #{c.get('id')} ---")
    print((c.get("body") or "").strip())

for c in cr_inline:
    loc = f"{c.get('path')}:{c.get('line') or c.get('original_line') or '?'}"
    print(f"\n--- Inline Comment #{c.get('id')} at {loc} ---")
    print((c.get("body") or "").strip())
PY
