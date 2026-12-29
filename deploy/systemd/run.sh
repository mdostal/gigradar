#!/usr/bin/env bash
set -euo pipefail

cd /pantheon/state/gigradar/current
set -a
source /pantheon/state/gigradar/service.env
set +a
export GIGRADAR_DASHBOARD_PORT="${GIGRADAR_DASHBOARD_PORT:-3917}"

# While an update switches the code or restores data, nothing starts (#667).
if [[ "${1:-}" =~ ^(dashboard|scheduler|mcp)$ ]]; then
  hold=/pantheon/state/gigradar/update.hold
  while [[ -e "$hold" ]]; do
    # The hold names the updater's pid. An updater that died left it behind.
    holder="$(cat "$hold" 2>/dev/null || true)"
    if [[ "$holder" =~ ^[0-9]+$ ]] && ! kill -0 "$holder" 2>/dev/null; then
      rm -f "$hold"
      break
    fi
    sleep 2
  done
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
