#!/usr/bin/env bash
set -euo pipefail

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

# 1. Block forbidden private/runtime file paths
FORBIDDEN_PATHS='(^data/|\.db(-wal|-shm|-journal)?$|\.rebuild\.lock(-journal)?$|\.rebuild-[^/]+\.tmp(-wal|-shm|-journal)?$|\.sqlite3?|cookie|(^|/)\.DS_Store$|(^|/)\.env($|\.[^e])|(^|/)\.dev\.vars($|\.)|(^|/)\.wrangler/)'
FORBIDDEN_MATCHES=()
for path in "${STAGED_FILES[@]}"; do
  if [[ "$path" =~ $FORBIDDEN_PATHS ]]; then
    FORBIDDEN_MATCHES+=("$path")
  fi
done
if [[ ${#FORBIDDEN_MATCHES[@]} -gt 0 ]]; then
  echo "ERROR: Forbidden private or runtime file staged for public commit:"
  printf '%s\n' "${FORBIDDEN_MATCHES[@]}"
  exit 1
fi

# 2. Scan staged diff content (excluding this script itself) for secrets or work email leaks
SELF_PATH=".agents/skills/git-pr-workflow/scripts/check-public-safety.sh"
SECRET_PATTERN='(gh[opsu]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|BEGIN (OPENSSH|RSA|EC) PRIVATE KEY|whakaata''maori)'
if git diff --cached -- ":(exclude)$SELF_PATH" | grep -E "$SECRET_PATTERN" >/dev/null; then
  echo "ERROR: Staged diff contains a potential secret, private key, or work email domain!"
  exit 1
fi

echo "Public-repo safety check passed for edwardkcyu <edwardkcyu@gmail.com>."
