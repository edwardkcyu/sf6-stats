#!/usr/bin/env bash
set -euo pipefail

GH_TOKEN="$(gh auth token --user edwardkcyu)"
export GH_TOKEN
exec gh "$@"
