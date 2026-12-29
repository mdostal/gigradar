#!/usr/bin/env bash
set -euo pipefail

cd /pantheon/state/gigradar/current
set -a
source /pantheon/state/gigradar/service.env
set +a
export GIGRADAR_DASHBOARD_PORT="${GIGRADAR_DASHBOARD_PORT:-3917}"

# While an update switches the code or restores data, nothing starts (#667).
if [[ "${1:-}" =~ ^(dashboard|scheduler|mcp)$ ]]; then
  while [[ -e /pantheon/state/gigradar/update.hold ]]; do sleep 2; done
  cd /pantheon/state/gigradar/current
fi

case "${1:-}" in
  dashboard) exec npm run start -- --port "$GIGRADAR_DASHBOARD_PORT" ;;
  scheduler) exec npm run scheduler ;;
  mcp) exec node --experimental-sqlite --import tsx src/mcp/server.ts ;;
  watchdog) exec node --experimental-sqlite --import tsx src/lib/status/watchdog.ts ;;
  import) exec bash deploy/systemd/import.sh ;;
  update) shift; exec node --experimental-sqlite --import tsx src/lib/update/main.ts "$@" ;;
  build)
    npm ci --no-audit --no-fund
    exec npm run build
    ;;
  *) printf 'Usage: %s {dashboard|scheduler|mcp|watchdog|import|build|update}\n' "$0" >&2; exit 2 ;;
esac
