#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  verify-local-d1.sh [--keep-state] [branch-name]

Applies local D1 migrations, runs seed:local twice to verify idempotency, prints
row counts across matches/rating_snapshots/match_char_stats/match_phase_stats,
and removes temporary packages/worker/.wrangler state unless --keep-state is set.
EOF
}

KEEP_STATE=0
POSITIONAL=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --keep-state)
      KEEP_STATE=1
      shift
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

if [[ ${#POSITIONAL[@]} -gt 1 ]]; then
  echo "ERROR: Expected at most one [branch-name] argument." >&2
  usage >&2
  exit 1
fi

COMMON_GIT_DIR="$(git rev-parse --path-format=absolute --git-common-dir)"
MAIN_ROOT="$(dirname "$COMMON_GIT_DIR")"
MAIN_ROOT_REAL="$(cd "$MAIN_ROOT" && pwd -P)"
WORKTREES_ROOT="$MAIN_ROOT_REAL/.worktrees"

if [[ ${#POSITIONAL[@]} -eq 1 ]]; then
  BRANCH="${POSITIONAL[0]}"
  if [[ -z "$BRANCH" || "$BRANCH" == -* || "$BRANCH" == *".."* || "$BRANCH" =~ [[:space:]] ]]; then
    echo "ERROR: Invalid branch name '$BRANCH'. Must be non-empty and must not start with '-', contain '..', or contain whitespace." >&2
    exit 1
  fi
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
else
  TARGET_REAL="$MAIN_ROOT_REAL"
fi

WORKER_DIR="$TARGET_REAL/packages/worker"
if [[ ! -d "$WORKER_DIR" ]]; then
  echo "ERROR: Worker directory not found: $WORKER_DIR" >&2
  exit 1
fi

cleanup() {
  if [[ "$KEEP_STATE" -eq 0 ]]; then
    rm -rf "$WORKER_DIR/.wrangler"
  fi
}
trap cleanup EXIT

cd "$WORKER_DIR"
printf 'y\n' | bunx wrangler d1 migrations apply sf6-stats --local
bun run seed:local
bun run seed:local
bunx wrangler d1 execute sf6-stats --local --command "SELECT (SELECT COUNT(*) FROM matches) AS matches, (SELECT COUNT(*) FROM rating_snapshots) AS snapshots, (SELECT COUNT(*) FROM battle_stats_snapshots) AS battle_stats_snapshots, (SELECT SUM(games) FROM match_char_stats) AS char_games, (SELECT SUM(games) FROM match_phase_stats) AS phase_games;"
