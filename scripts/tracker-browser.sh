#!/usr/bin/env bash
set -euo pipefail

profile="${XDG_DATA_HOME:-$HOME/.local/share}/gigradar/tracker-browser"
browser=${GIGRADAR_CHROMIUM:-}
if [[ -z "$browser" ]]; then
  for candidate in chromium chromium-browser google-chrome google-chrome-stable; do
    if command -v "$candidate" >/dev/null; then
      browser=$candidate
      break
    fi
  done
fi
if [[ -z "$browser" ]]; then
  echo "Set GIGRADAR_CHROMIUM to the path of a Chrome or Chromium executable." >&2
  exit 1
fi

umask 077
mkdir -p -- "$profile"
chmod 700 -- "$profile"
exec "$browser" --user-data-dir="$profile" --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port=9222 --disable-gpu about:blank
