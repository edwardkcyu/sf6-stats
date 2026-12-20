#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  worktree-push.sh <branch-name>

Locks local git identity inside <main-repo>/.worktrees/<branch-name> and pushes
the feature branch to origin with upstream tracking. Refuses main/master.
EOF
}

if [[ $# -eq 0 ]]; then
  usage >&2
  exit 1
fi

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

if [[ $# -ne 1 ]]; then
  echo "ERROR: Expected exactly one <branch-name> argument." >&2
  usage >&2
  exit 1
fi

BRANCH="$1"

if [[ -z "$BRANCH" || "$BRANCH" == -* || "$BRANCH" == *".."* || "$BRANCH" =~ [[:space:]] ]]; then
  echo "ERROR: Invalid branch name '$BRANCH'. Must be non-empty and must not start with '-', contain '..', or contain whitespace." >&2
  exit 1
fi

if [[ "$BRANCH" == "main" || "$BRANCH" == "master" ]]; then
  echo "ERROR: Refusing to push directly to protected branch '$BRANCH'." >&2
  exit 1
fi

COMMON_GIT_DIR="$(git rev-parse --path-format=absolute --git-common-dir)"
MAIN_ROOT="$(dirname "$COMMON_GIT_DIR")"
MAIN_ROOT_REAL="$(cd "$MAIN_ROOT" && pwd -P)"
WORKTREES_ROOT="$MAIN_ROOT_REAL/.worktrees"
TARGET_DIR="$WORKTREES_ROOT/$BRANCH"

if [[ ! -d "$TARGET_DIR" ]]; then
  echo "ERROR: Worktree directory does not exist: $TARGET_DIR" >&2
  exit 1
fi

TARGET_REAL="$(cd "$TARGET_DIR" && pwd -P)"
case "$TARGET_REAL" in
  "$WORKTREES_ROOT"/*) ;;
  *)
    echo "ERROR: Worktree path escapes $WORKTREES_ROOT: $TARGET_REAL" >&2
    exit 1
    ;;
esac

CURRENT_BRANCH="$(git -C "$TARGET_REAL" rev-parse --abbrev-ref HEAD)"
if [[ "$CURRENT_BRANCH" != "$BRANCH" ]]; then
  echo "ERROR: Worktree HEAD is '$CURRENT_BRANCH', expected '$BRANCH'." >&2
  exit 1
fi

cd "$TARGET_REAL"
"$MAIN_ROOT_REAL/.agents/skills/git-pr-workflow/scripts/ensure-git-identity.sh"
git push -u origin "$BRANCH"
