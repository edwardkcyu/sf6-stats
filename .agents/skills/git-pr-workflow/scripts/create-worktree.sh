#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  create-worktree.sh [--no-install] <branch-name> [base-ref]
  create-worktree.sh --sync-only <worktree-path>

Creates a git worktree under <main-repo>/.worktrees/<branch-name> (default base: main),
locks local git identity, copies allow-listed local test data files from <main-repo>/data,
and runs `bun install --frozen-lockfile` (unless --no-install is passed).
EOF
}

if [[ $# -eq 0 ]]; then
  usage >&2
  exit 1
fi

SYNC_ONLY=0
NO_INSTALL=0
POSITIONAL=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --sync-only)
      SYNC_ONLY=1
      shift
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

COMMON_GIT_DIR="$(git rev-parse --path-format=absolute --git-common-dir)"
MAIN_ROOT="$(dirname "$COMMON_GIT_DIR")"
MAIN_ROOT_REAL="$(cd "$MAIN_ROOT" && pwd -P)"

copy_if_regular_file() {
  local src="$1"
  local dst="$2"
  if [[ -f "$src" && ! -L "$src" ]]; then
    mkdir -p "$(dirname "$dst")"
    cp -p "$src" "$dst"
    return 0
  fi
  return 1
}

sync_local_data() {
  local src_root="$1"
  local dst_root="$2"
  local copied=()

  local fixed_files=(
    "data/export/matches.parquet"
    "data/export/summary.json"
    "data/sf6_stats.db"
    "data/sf6_stats.db-wal"
    "data/sf6_stats.db-shm"
    "data/private/notes.json"
  )

  local rel
  for rel in "${fixed_files[@]}"; do
    if copy_if_regular_file "$src_root/$rel" "$dst_root/$rel"; then
      copied+=("$rel")
    fi
  done

  if [[ -d "$src_root/data/archive" && ! -L "$src_root/data/archive" ]]; then
    local prev_nullglob
    prev_nullglob="$(shopt -p nullglob || true)"
    shopt -s nullglob
    local jsonl
    for jsonl in "$src_root/data/archive"/*.jsonl; do
      local base
      base="$(basename "$jsonl")"
      if copy_if_regular_file "$jsonl" "$dst_root/data/archive/$base"; then
        copied+=("data/archive/$base")
      fi
    done
    eval "$prev_nullglob"
  fi

  if [[ ${#copied[@]} -eq 0 ]]; then
    echo "No local data files found to copy."
  else
    echo "Copied ${#copied[@]} local data file(s) to $dst_root:"
    for rel in "${copied[@]}"; do
      echo "  - $rel"
    done
  fi
  echo "Reminder: Copied data/archive/*.jsonl and data/export/* are for local testing only — stage explicit paths (avoid blind 'git add -A') in code-only PRs."
}

if [[ "$SYNC_ONLY" -eq 1 ]]; then
  if [[ ${#POSITIONAL[@]} -ne 1 ]]; then
    echo "ERROR: --sync-only requires exactly 1 <worktree-path> argument." >&2
    usage >&2
    exit 1
  fi

  RAW_TARGET="${POSITIONAL[0]}"
  if [[ -L "$RAW_TARGET" ]]; then
    echo "ERROR: Target worktree path must not be a symlink: $RAW_TARGET" >&2
    exit 1
  fi
  if [[ ! -d "$RAW_TARGET" ]]; then
    echo "ERROR: Target worktree directory does not exist: $RAW_TARGET" >&2
    exit 1
  fi

  TARGET_DIR="$(cd "$RAW_TARGET" && pwd -P)"
  if [[ "$TARGET_DIR" == "$MAIN_ROOT_REAL" ]]; then
    echo "ERROR: Refusing to sync onto the main repository root: $TARGET_DIR" >&2
    exit 1
  fi

  sync_local_data "$MAIN_ROOT_REAL" "$TARGET_DIR"
  exit 0
fi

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

TARGET_DIR="$MAIN_ROOT_REAL/.worktrees/$BRANCH"

"$MAIN_ROOT_REAL/.agents/skills/git-pr-workflow/scripts/ensure-git-identity.sh"
git -C "$MAIN_ROOT_REAL" worktree add -b "$BRANCH" "$TARGET_DIR" "$BASE_REF"
sync_local_data "$MAIN_ROOT_REAL" "$TARGET_DIR"

if [[ "$NO_INSTALL" -eq 0 ]]; then
  (cd "$TARGET_DIR" && bun install --frozen-lockfile)
fi
