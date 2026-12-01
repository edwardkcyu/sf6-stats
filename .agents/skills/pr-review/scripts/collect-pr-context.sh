#!/usr/bin/env bash
set -euo pipefail

BASE_REF="${1:-origin/main}"
TARGET_DIR="${2:-.}"

if [[ ! -d "$TARGET_DIR" ]]; then
  echo "ERROR: Target directory not found: $TARGET_DIR" >&2
  exit 1
fi

TARGET_ABS="$(cd "$TARGET_DIR" && pwd)"

echo "=== Worktree & Branch ==="
echo "$TARGET_ABS"
git -C "$TARGET_ABS" status -sb
echo ""
echo "=== Commits (${BASE_REF}..HEAD) ==="
git -C "$TARGET_ABS" log --oneline "${BASE_REF}..HEAD"
echo ""
echo "=== Changed Files (${BASE_REF}...HEAD) ==="
git -C "$TARGET_ABS" diff --name-status "${BASE_REF}...HEAD"
echo ""
echo "=== Diff Stat (${BASE_REF}...HEAD) ==="
git -C "$TARGET_ABS" diff --stat "${BASE_REF}...HEAD"
