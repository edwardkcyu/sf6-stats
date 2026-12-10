#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  create-worktree.sh [--no-install] <branch-name> [base-ref]

Creates a git worktree under <main-repo>/.worktrees/<branch-name> (default base: main),
locks local git identity, and runs `bun install --frozen-lockfile` (unless --no-install is passed).
EOF
}

if [[ $# -eq 0 ]]; then
  usage >&2
  exit 1
fi

NO_INSTALL=0
POSITIONAL=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --no-install)
      NO_INSTALL=1
      shift
      ;;
    --)
      shift
      while [[ $# -gt 0 ]]; do
        POSITIONAL+=("$1")
        shift
      done
      ;;
    -*)
      echo "ERROR: Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

if [[ ${#POSITIONAL[@]} -lt 1 || ${#POSITIONAL[@]} -gt 2 ]]; then
  echo "ERROR: Expected <branch-name> [base-ref]." >&2
  usage >&2
  exit 1
fi

BRANCH="${POSITIONAL[0]}"
BASE_REF="${POSITIONAL[1]:-main}"

if [[ -z "$BRANCH" || "$BRANCH" == -* || "$BRANCH" == *".."* || "$BRANCH" =~ [[:space:]] ]]; then
  echo "ERROR: Invalid branch name '$BRANCH'. Must be non-empty and must not start with '-', contain '..', or contain whitespace." >&2
  exit 1
fi

COMMON_GIT_DIR="$(git rev-parse --path-format=absolute --git-common-dir)"
MAIN_ROOT="$(dirname "$COMMON_GIT_DIR")"
MAIN_ROOT_REAL="$(cd "$MAIN_ROOT" && pwd -P)"
TARGET_DIR="$MAIN_ROOT_REAL/.worktrees/$BRANCH"

"$MAIN_ROOT_REAL/.agents/skills/git-pr-workflow/scripts/ensure-git-identity.sh"
git -C "$MAIN_ROOT_REAL" worktree add -b "$BRANCH" "$TARGET_DIR" "$BASE_REF"

if [[ "$NO_INSTALL" -eq 0 ]]; then
  (cd "$TARGET_DIR" && bun install --frozen-lockfile)
fi

echo "Created worktree '$BRANCH' (base: $BASE_REF) at $TARGET_DIR"
