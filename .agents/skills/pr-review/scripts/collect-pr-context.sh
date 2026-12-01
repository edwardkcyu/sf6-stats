#!/usr/bin/env bash
set -euo pipefail

BASE_REF="${1:-origin/main}"

echo "=== Worktree & Branch ==="
pwd
git status -sb
echo ""
echo "=== Commits (${BASE_REF}..HEAD) ==="
git log --oneline "${BASE_REF}..HEAD"
echo ""
echo "=== Changed Files (${BASE_REF}...HEAD) ==="
git diff --name-status "${BASE_REF}...HEAD"
echo ""
echo "=== Diff Stat (${BASE_REF}...HEAD) ==="
git diff --stat "${BASE_REF}...HEAD"
