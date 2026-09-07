#!/bin/zsh

set -euo pipefail
set +x
umask 077

if [[ "${1:-}" != "--enable" || $# -ne 1 ]]; then
  print -u2 -- "usage: install-osborn-brain-today-launchd.sh --enable"
  exit 64
fi

readonly SOURCE_ROOT="$(cd "$(dirname "$0")/../.." && pwd -P)"
readonly USER_ID="$(id -u)"
readonly DOMAIN="gui/$USER_ID"
readonly INTERNAL_BIN="/Users/osborn/.osborn/bin"
readonly LOG_DIRECTORY="/Users/osborn/Library/Logs/osborn-brain"
readonly LAUNCH_AGENTS="/Users/osborn/Library/LaunchAgents"
readonly DELIVERY_LABEL="com.osborn.brain-today-delivery"
readonly RECEIPT_LABEL="com.osborn.brain-today-receipts"
readonly BACKUP_LABEL="com.osborn.brain-today-backup"

if [[ "$USER_ID" != "501" || "$SOURCE_ROOT" != "/Volumes/AIMATE_WORK/Developer/CodeX/Osborn-brain" ]]; then
  print -u2 -- "Refusing installation outside the audited OSBORN owner and repository."
  exit 78
fi

for label in "$DELIVERY_LABEL" "$RECEIPT_LABEL" "$BACKUP_LABEL"; do
  plutil -lint "$SOURCE_ROOT/ops/launchd/$label.plist" >/dev/null
done

readonly ROUTE_STATUS="$(curl --silent --show-error --max-time 15 \
  --output /dev/null --write-out '%{http_code}' \
  https://humaner.me/api/brain-today)"
if [[ "$ROUTE_STATUS" != "401" ]]; then
  print -u2 -- "Refusing activation: production /api/brain-today is not fail-closed and ready."
  exit 69
fi

install -d -m 700 "$INTERNAL_BIN" "$LOG_DIRECTORY"
if [[ ! -d "$LAUNCH_AGENTS" ]]; then
  install -d -m 700 "$LAUNCH_AGENTS"
fi
install -m 700 "$SOURCE_ROOT/ops/bin/osborn-brain-today.sh" \
  "$INTERNAL_BIN/osborn-brain-today"

for label in "$DELIVERY_LABEL" "$RECEIPT_LABEL" "$BACKUP_LABEL"; do
  target="$LAUNCH_AGENTS/$label.plist"
  install -m 600 "$SOURCE_ROOT/ops/launchd/$label.plist" "$target"
  if launchctl print "$DOMAIN/$label" >/dev/null 2>&1; then
    launchctl bootout "$DOMAIN" "$target"
  fi
  launchctl bootstrap "$DOMAIN" "$target"
  launchctl enable "$DOMAIN/$label"
done

print -- "Enabled OSBORN Brain Today delivery, receipt, and backup LaunchAgents."
