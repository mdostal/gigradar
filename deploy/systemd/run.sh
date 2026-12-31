#!/usr/bin/env bash
set -euo pipefail

cd /pantheon/state/gigradar/current
set -a
source /pantheon/state/gigradar/service.env
set +a
# The port this install used before the system started picking one. Nothing is
# served there any more: the dashboard redirects it to the current address for a
# while. To keep a fixed port instead, set GIGRADAR_PORT in service.env.
export GIGRADAR_DASHBOARD_PORT="${GIGRADAR_DASHBOARD_PORT:-3917}"

case "${1:-}" in
  dashboard) exec npm run start ;;
  address) exec node server/address.mjs "${2:-url}" ;;
  scheduler) exec npm run scheduler ;;
  mcp) exec node --experimental-sqlite --import tsx src/mcp/server.ts ;;
  watchdog) exec node --experimental-sqlite --import tsx src/lib/status/watchdog.ts ;;
  import) exec bash deploy/systemd/import.sh ;;
  build)
    npm ci --no-audit --no-fund
    exec npm run build
    ;;
  *) printf 'Usage: %s {dashboard|address|scheduler|mcp|watchdog|import|build}\n' "$0" >&2; exit 2 ;;
esac
