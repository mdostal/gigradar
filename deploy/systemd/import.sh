#!/usr/bin/env bash
set -euo pipefail

: "${GIGRADAR_LINKEDIN_IMPORT:?Set the path to the LinkedIn queue import executable}"
: "${GIGRADAR_APPLICATIONS_IMPORT:?Set the path to the applications log import executable}"
stamp="${GIGRADAR_IMPORT_STAMP:-/pantheon/state/gigradar/last-import}"

# Try both even when one fails. Advance freshness only when both succeed.
result=0
"$GIGRADAR_LINKEDIN_IMPORT" || result=1
"$GIGRADAR_APPLICATIONS_IMPORT" || result=1
if (( result != 0 )); then
  exit "$result"
fi

pending=$(mktemp "${stamp}.XXXXXX")
trap 'rm -f -- "$pending"' EXIT
date -u +'%Y-%m-%dT%H:%M:%SZ' > "$pending"
# Replace the exact path atomically on both macOS and Linux.
node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' -- "$pending" "$stamp"
