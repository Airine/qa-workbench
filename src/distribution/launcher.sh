#!/usr/bin/env bash
# QA Workbench runner launcher
set -euo pipefail
umask 077
# __NODE_SETUP__
digest='__RUNNER_SHA256__'
store="${XDG_DATA_HOME:-$HOME/.local/share}/qa-workbench/cli"
release="$store/$digest"
main=src/runner/cli.mjs
if [[ -f "$release/$main" ]]; then exec "$runner_node" "$release/$main" "$@"; fi
echo "The qa-runner package is missing. Rerun the connection command from your QA Workbench." >&2
exit 1
