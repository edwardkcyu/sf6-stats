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

# Ensure every published report starts with the marker so future updates remain discoverable.
BODY_FILE="$BODY_FILE" MARKER="$MARKER" bun -e '
  const text = await Bun.file(Bun.env.BODY_FILE!).text();
  if (!text.trimStart().startsWith(Bun.env.MARKER!)) {
    console.error("ERROR: Review file must start with marker: " + Bun.env.MARKER);
    process.exit(1);
  }
'

AUTHOR_LOGIN="$("$GH_WRAPPER" api user --jq '.login')"

EXISTING_ID="$(
  "$GH_WRAPPER" api --paginate --slurp "repos/edwardkcyu/sf6-stats/issues/${PR_NUMBER}/comments" \
    | MARKER="$MARKER" AUTHOR_LOGIN="$AUTHOR_LOGIN" bun -e '
      const marker = Bun.env.MARKER!;
      const author = Bun.env.AUTHOR_LOGIN!;
      const raw = (await Bun.stdin.text()).trim();
      const pages = raw ? (JSON.parse(raw) as unknown[]) : [];
      const comments = pages.flatMap((p) => (Array.isArray(p) ? p : [p])) as Array<{
        id?: number;
        body?: string;
        user?: { login?: string };
      }>;
      const match = comments.find(
        (c) =>
          (c.user?.login ?? "") === author &&
          (c.body ?? "").trimStart().startsWith(marker),
      );
      if (match?.id !== undefined) console.log(match.id);
    '
)"

if [[ -n "$EXISTING_ID" ]]; then
  BODY_FILE="$BODY_FILE" bun -e '
    const body = await Bun.file(Bun.env.BODY_FILE!).text();
    console.log(JSON.stringify({ body }));
  ' | "$GH_WRAPPER" api --method PATCH \
    "repos/edwardkcyu/sf6-stats/issues/comments/${EXISTING_ID}" \
    --input - >/dev/null
  echo "Updated existing review comment #${EXISTING_ID} on PR #${PR_NUMBER}."
else
  "$GH_WRAPPER" pr comment "$PR_NUMBER" \
    --repo edwardkcyu/sf6-stats \
    --body-file "$BODY_FILE"
  echo "Posted new review comment on PR #${PR_NUMBER}."
fi
