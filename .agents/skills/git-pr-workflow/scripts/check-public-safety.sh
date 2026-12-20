#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  check-public-safety.sh [--ci [--base <ref>]]

Default mode verifies local git identity (edwardkcyu) and scans staged changes.
--ci mode skips local git identity checks and scans all tracked files plus an
optional diff range against --base <ref> (or origin/$GITHUB_BASE_REF / origin/main).
EOF
}

CI_MODE=0
EXPLICIT_BASE_REF=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --ci)
      CI_MODE=1
      shift
      ;;
    --base)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "ERROR: --base requires a git ref argument." >&2
        usage >&2
        exit 1
      fi
      EXPLICIT_BASE_REF="$2"
      shift 2
      ;;
    *)
      echo "ERROR: Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ -n "$EXPLICIT_BASE_REF" && "$CI_MODE" -ne 1 ]]; then
  echo "ERROR: --base can only be used with --ci." >&2
  usage >&2
  exit 1
fi

# 1. Forbidden private/runtime file paths and secret patterns
FORBIDDEN_PATHS='(^data/|\.db(-wal|-shm|-journal)?$|\.rebuild\.lock(-journal)?$|\.rebuild-[^/]+\.tmp(-wal|-shm|-journal)?$|\.sqlite3?|cookie|(^|/)\.DS_Store$|(^|/)\.env($|\.[^e])|(^|/)\.dev\.vars($|\.)|(^|/)\.wrangler/)'
SELF_PATH=".agents/skills/git-pr-workflow/scripts/check-public-safety.sh"
SECRET_PATTERN='(gh[opsu]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|BEGIN (OPENSSH|RSA|EC) PRIVATE KEY|whakaata''maori)'

check_forbidden_paths() {
  local label="$1"
  shift
  local matches=()
  local path
  for path in "$@"; do
    if [[ "$path" =~ $FORBIDDEN_PATHS ]]; then
      matches+=("$path")
    fi
  done
  if [[ ${#matches[@]} -gt 0 ]]; then
    echo "ERROR: Forbidden private or runtime file $label:"
    printf '%s\n' "${matches[@]}"
    exit 1
  fi
}

if [[ "$CI_MODE" -eq 1 ]]; then
  TRACKED_FILES=()
  while IFS= read -r -d '' path; do
    TRACKED_FILES+=("$path")
  done < <(git ls-files -z)

  if [[ ${#TRACKED_FILES[@]} -gt 0 ]]; then
    check_forbidden_paths "tracked in repository" "${TRACKED_FILES[@]}"
  fi

  set +e
  git grep -E -I "$SECRET_PATTERN" -- ":(exclude)$SELF_PATH" >/dev/null
  GREP_STATUS=$?
  set -e
  if [[ "$GREP_STATUS" -eq 0 ]]; then
    echo "ERROR: Tracked files contain a potential secret, private key, or work email domain!"
    exit 1
  elif [[ "$GREP_STATUS" -ne 1 ]]; then
    echo "ERROR: git grep failed with exit code $GREP_STATUS."
    exit 1
  fi

  BASE_REF=""
  if [[ -n "$EXPLICIT_BASE_REF" ]]; then
    if ! git rev-parse --verify --quiet "$EXPLICIT_BASE_REF" >/dev/null; then
      echo "ERROR: Invalid --base ref '$EXPLICIT_BASE_REF'." >&2
      exit 1
    fi
    BASE_REF="$EXPLICIT_BASE_REF"
  elif [[ -n "${GITHUB_BASE_REF:-}" ]] && git rev-parse --verify --quiet "origin/${GITHUB_BASE_REF}" >/dev/null; then
    BASE_REF="origin/${GITHUB_BASE_REF}"
  elif git rev-parse --verify --quiet "origin/main" >/dev/null; then
    HEAD_SHA="$(git rev-parse HEAD)"
    ORIGIN_MAIN_SHA="$(git rev-parse origin/main)"
    if [[ "$HEAD_SHA" != "$ORIGIN_MAIN_SHA" ]]; then
      BASE_REF="origin/main"
    fi
  fi

  if [[ -n "$BASE_REF" ]]; then
    DIFF_FILES=()
    while IFS= read -r -d '' path; do
      DIFF_FILES+=("$path")
    done < <(git diff --name-only --diff-filter=d -z "$BASE_REF...HEAD")

    if [[ ${#DIFF_FILES[@]} -gt 0 ]]; then
      check_forbidden_paths "changed in $BASE_REF...HEAD" "${DIFF_FILES[@]}"
    fi

    if git diff "$BASE_REF...HEAD" -- ":(exclude)$SELF_PATH" | grep -E "$SECRET_PATTERN" >/dev/null; then
      echo "ERROR: Diff $BASE_REF...HEAD contains a potential secret, private key, or work email domain!"
      exit 1
    fi
  fi

  echo "Public-repo safety check passed (CI mode)."
  exit 0
fi

NAME="$(git config --local user.name || true)"
EMAIL="$(git config --local user.email || true)"

if [[ "$NAME" != "edwardkcyu" || "$EMAIL" != "edwardkcyu@gmail.com" ]]; then
  echo "ERROR: Local git identity must be 'edwardkcyu <edwardkcyu@gmail.com>', got '$NAME <$EMAIL>'."
  echo "Run ./.agents/skills/git-pr-workflow/scripts/ensure-git-identity.sh first."
  exit 1
fi

STAGED_FILES=()
while IFS= read -r -d '' path; do
  STAGED_FILES+=("$path")
done < <(git diff --cached --name-only --diff-filter=d -z)

if [[ ${#STAGED_FILES[@]} -eq 0 ]]; then
  echo "No staged files to check."
  exit 0
fi

check_forbidden_paths "staged for public commit" "${STAGED_FILES[@]}"

# 2. Scan staged diff content (excluding this script itself) for secrets or work email leaks
if git diff --cached -- ":(exclude)$SELF_PATH" | grep -E "$SECRET_PATTERN" >/dev/null; then
  echo "ERROR: Staged diff contains a potential secret, private key, or work email domain!"
  exit 1
fi

echo "Public-repo safety check passed for edwardkcyu <edwardkcyu@gmail.com>."
