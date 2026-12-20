#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
if command -v bun >/dev/null 2>&1; then
  BUN_BIN="bun"
elif [[ -x "${HOME:-}/.bun/bin/bun" ]]; then
  BUN_BIN="${HOME}/.bun/bin/bun"
else
  echo "ERROR: 'bun' not found on PATH or at \$HOME/.bun/bin/bun." >&2
  exit 1
fi
exec "$BUN_BIN" run "$SCRIPT_DIR/check-public-safety.ts" "$@"
