#!/usr/bin/env bash
set -euo pipefail

git config --local user.name "edwardkcyu"
git config --local user.email "edwardkcyu@gmail.com"
git config --local core.sshCommand "ssh -i ~/.ssh/github_edwardkcyu -o IdentitiesOnly=yes"
git config --local core.hooksPath .githooks

TARGET_ORIGIN="git@github.com:edwardkcyu/sf6-stats.git"
if git remote get-url origin >/dev/null 2>&1; then
  git remote set-url origin "$TARGET_ORIGIN"
else
  git remote add origin "$TARGET_ORIGIN"
fi

echo "Configured local git identity: $(git config --local user.name) <$(git config --local user.email)>"
echo "Origin: $(git config --local remote.origin.url)"
echo "Hooks path: $(git config --local core.hooksPath)"
