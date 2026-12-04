#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  create-worktree.sh [--no-install] <branch-name> [base-ref]
  create-worktree.sh --sync-only <worktree-path>

Creates a git worktree under <main-repo>/.worktrees/<branch-name> (default base: main),
locks local git identity, copies local test data files listed in .worktreeinclude
from <main-repo>, and runs `bun install --frozen-lockfile` (unless --no-install is passed).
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
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SCRIPT_REPO_ROOT="$(cd "$SCRIPT_DIR/../../../.." && pwd -P)"

resolve_worktreeinclude() {
  if [[ -f "$MAIN_ROOT_REAL/.worktreeinclude" && ! -L "$MAIN_ROOT_REAL/.worktreeinclude" ]]; then
    echo "$MAIN_ROOT_REAL/.worktreeinclude"
    return 0
  fi
  if [[ -f "$SCRIPT_REPO_ROOT/.worktreeinclude" && ! -L "$SCRIPT_REPO_ROOT/.worktreeinclude" ]]; then
    echo "$SCRIPT_REPO_ROOT/.worktreeinclude"
    return 0
  fi
  echo "ERROR: .worktreeinclude not found in $MAIN_ROOT_REAL or $SCRIPT_REPO_ROOT" >&2
  return 1
}

FORBIDDEN_DATA_RE='(^data/inbox/|\.rebuild\.lock(-journal)?$|\.rebuild-[^/]+\.tmp(-wal|-shm|-journal)?$|(^|/)\.env($|\.[^e])|cookie|session)'

trim_whitespace() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

sync_local_data() {
  local src_root="$1"
  local dst_root="$2"
  local manifest_path
  manifest_path="$(resolve_worktreeinclude)"

  local patterns=()
  local raw_line
  while IFS= read -r raw_line || [[ -n "$raw_line" ]]; do
    raw_line="${raw_line%$'\r'}"
    local line
    line="$(trim_whitespace "$raw_line")"
    if [[ -z "$line" || "$line" == \#* ]]; then
      continue
    fi
    if [[ "$line" == /* || "$line" == *".."* ]]; then
      echo "ERROR: Unsafe .worktreeinclude pattern '$line' (must be relative without '..')." >&2
      exit 1
    fi
    if [[ "$line" =~ $FORBIDDEN_DATA_RE ]]; then
      echo "ERROR: Forbidden .worktreeinclude pattern '$line'." >&2
      exit 1
    fi
    patterns+=("$line")
  done < "$manifest_path"

  local had_nullglob=0
  if shopt -q nullglob; then
    had_nullglob=1
  fi
  shopt -s nullglob

  local copied=()
  local pat
  for pat in "${patterns[@]}"; do
    local matches=()
    while IFS= read -r rel_match; do
      matches+=("$rel_match")
    done < <(cd "$src_root" && compgen -G "$pat" || true)

    local rel
    for rel in "${matches[@]+"${matches[@]}"}"; do
      if [[ "$rel" =~ $FORBIDDEN_DATA_RE ]]; then
        continue
      fi
      local src="$src_root/$rel"
      local dst="$dst_root/$rel"
      if [[ -f "$src" && ! -L "$src" ]]; then
        local already=0
        local existing
        for existing in "${copied[@]+"${copied[@]}"}"; do
          if [[ "$existing" == "$rel" ]]; then
            already=1
            break
          fi
        done
        if [[ "$already" -eq 0 ]]; then
          mkdir -p "$(dirname "$dst")"
          cp -p "$src" "$dst"
          copied+=("$rel")
        fi
      fi
    done
  done

  if [[ "$had_nullglob" -eq 0 ]]; then
    shopt -u nullglob
  fi

  if [[ ${#copied[@]} -eq 0 ]]; then
    echo "No local data files found to copy."
  else
    echo "Copied ${#copied[@]} local data file(s) from .worktreeinclude to $dst_root:"
    local rel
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
