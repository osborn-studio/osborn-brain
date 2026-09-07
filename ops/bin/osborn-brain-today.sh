#!/bin/zsh

set -euo pipefail
set +x
umask 077

readonly BRAIN_REPOSITORY="/Volumes/AIMATE_WORK/Developer/CodeX/Osborn-brain"
readonly BUN_EXECUTABLE="/opt/homebrew/bin/bun"
readonly DEFAULT_PA_ENV_FILE="/Volumes/AIMATE_WORK/Developer/CodeX/Osborn-PA/apps/web/.env.local"
readonly ACTION="${1:-}"

if [[ "$ACTION" != "deliver" && "$ACTION" != "receipts" && "$ACTION" != "backup" ]]; then
  print -u2 -- "usage: osborn-brain-today <deliver|receipts|backup>"
  exit 64
fi
if [[ ! -d "$BRAIN_REPOSITORY" || ! -x "$BUN_EXECUTABLE" ]]; then
  print -u2 -- "OSBORN Brain repository or Bun runtime is unavailable."
  exit 69
fi

readonly RUNTIME_DIRECTORY="${OSBORN_BRAIN_RUNTIME_DIR:-$BRAIN_REPOSITORY/runtime}"
readonly INPUT_PATH="${OSBORN_BRAIN_TODAY_INPUT:-$RUNTIME_DIRECTORY/today-input.json}"
readonly BACKUP_ROOT="${OSBORN_BRAIN_BACKUP_ROOT:-/Users/osborn/.osborn/backups/brain-today}"
readonly RETENTION_COUNT="${OSBORN_BRAIN_BACKUP_RETAIN_COUNT:-30}"

cd "$BRAIN_REPOSITORY"
if [[ "$ACTION" == "backup" ]]; then
  exec "$BUN_EXECUTABLE" run src/cli/brain.ts today backup \
    --runtime-dir "$RUNTIME_DIRECTORY" \
    --backup-root "$BACKUP_ROOT" \
    --retain "$RETENTION_COUNT" \
    --json
fi

readonly PA_ENV_FILE="${OSBORN_PA_ENV_FILE:-$DEFAULT_PA_ENV_FILE}"
if [[ ! -f "$PA_ENV_FILE" || -L "$PA_ENV_FILE" ]]; then
  print -u2 -- "Protected PA environment file is unavailable."
  exit 78
fi
readonly ENV_OWNER="$(stat -f '%u' "$PA_ENV_FILE")"
readonly ENV_MODE="$(stat -f '%Lp' "$PA_ENV_FILE")"
if [[ "$ENV_OWNER" != "$(id -u)" || "$ENV_MODE" != [0-7]00 ]]; then
  print -u2 -- "PA environment file ownership or permissions are unsafe."
  exit 78
fi

set -a
source "$PA_ENV_FILE"
set +a
if [[ -z "${CRON_SECRET:-}" ]]; then
  print -u2 -- "CRON_SECRET is unavailable."
  exit 78
fi

readonly PA_BASE_URL="${OSBORN_PA_BASE_URL:-https://humaner.me}"

if [[ "$ACTION" == "deliver" ]]; then
  "$BUN_EXECUTABLE" run src/cli/brain.ts today refresh \
    --runtime-dir "$RUNTIME_DIRECTORY" \
    --input "$INPUT_PATH" \
    --json
  exec "$BUN_EXECUTABLE" run src/cli/brain.ts today deliver \
    --runtime-dir "$RUNTIME_DIRECTORY" \
    --input "$INPUT_PATH" \
    --pa-base-url "$PA_BASE_URL" \
    --live \
    --json
fi

exec "$BUN_EXECUTABLE" run src/cli/brain.ts today receipts \
  --runtime-dir "$RUNTIME_DIRECTORY" \
  --pa-base-url "$PA_BASE_URL" \
  --json
