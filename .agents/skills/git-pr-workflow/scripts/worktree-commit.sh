#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  worktree-commit.sh <branch-name> -m <commit-message> -- <file1> [file2 ...]

Stages explicit file paths inside <main-repo>/.worktrees/<branch-name>, locks local
git identity, runs check-public-safety.sh, and commits with the provided message.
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

BRANCH="$1"
shift

if [[ -z "$BRANCH" || "$BRANCH" == -* || "$BRANCH" == *".."* || "$BRANCH" =~ [[:space:]] ]]; then
  echo "ERROR: Invalid branch name '$BRANCH'. Must be non-empty and must not start with '-', contain '..', or contain whitespace." >&2
  exit 1
fi

if [[ "$BRANCH" == "main" || "$BRANCH" == "master" ]]; then
  echo "ERROR: Refusing to commit directly on protected branch '$BRANCH'." >&2
  exit 1
fi

MESSAGE=""
FILES=()
SAW_SEPARATOR=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    -m)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "ERROR: -m requires a non-empty commit message." >&2
        exit 1
      fi
      MESSAGE="$2"
      shift 2
      ;;
    --)
      SAW_SEPARATOR=1
      shift
      while [[ $# -gt 0 ]]; do
        FILES+=("$1")
        shift
      done
      ;;
    *)
      echo "ERROR: Unexpected argument '$1'. Use: worktree-commit.sh <branch> -m <message> -- <files...>" >&2
      exit 1
      ;;
  esac
done

if [[ -z "$MESSAGE" ]]; then
  echo "ERROR: Commit message (-m <message>) is required." >&2
  exit 1
fi

if [[ "$SAW_SEPARATOR" -ne 1 || ${#FILES[@]} -eq 0 ]]; then
  echo "ERROR: At least one explicit file path is required after '--'." >&2
  exit 1
fi

for f in "${FILES[@]}"; do
  if [[ -z "$f" || "$f" == "." || "$f" == "./" || "$f" == "-A" || "$f" == "--all" || "$f" == -* ]]; then
    echo "ERROR: Refusing blind or flag-like staging argument '$f'. Specify explicit file paths." >&2
    exit 1
  fi
done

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
if [[ "$CURRENT_BRANCH" == "main" || "$CURRENT_BRANCH" == "master" ]]; then
  echo "ERROR: Refusing to commit on protected branch '$CURRENT_BRANCH'." >&2
  exit 1
fi
if [[ "$CURRENT_BRANCH" != "$BRANCH" ]]; then
  echo "ERROR: Worktree HEAD is '$CURRENT_BRANCH', expected '$BRANCH'." >&2
  exit 1
fi

cd "$TARGET_REAL"
"$MAIN_ROOT_REAL/.agents/skills/git-pr-workflow/scripts/ensure-git-identity.sh"
git add -- "${FILES[@]}"
"$MAIN_ROOT_REAL/.agents/skills/git-pr-workflow/scripts/check-public-safety.sh"
git commit -m "$MESSAGE"
