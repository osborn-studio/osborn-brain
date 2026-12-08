#!/usr/bin/env bash
# Stop only what launch.sh started, then delete $RUN_DIR (data dirs). Evidence and logs stay.
set -uo pipefail
source "$(dirname "$0")/env.sh"
stop() { local pid="$1"; kill -0 "$pid" 2>/dev/null || return 0; kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null
  for _ in $(seq 1 40); do kill -0 "$pid" 2>/dev/null || return 0; sleep 0.25; done; kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null; }
[[ -f "$RUN_DIR/console.pid" ]] && stop "$(cat "$RUN_DIR/console.pid")"
[[ -f "$RUN_DIR/pg/postmaster.pid" ]] && "$PG_BIN/pg_ctl" -D "$RUN_DIR/pg" -m fast -w -t 30 stop >/dev/null 2>&1
rm -rf "$RUN_DIR"
# runtime/ is written inside the repo by the repo's own smoke and canary scripts; remove it only when nothing in it is tracked
if [[ -d "$REPO_ROOT/runtime" && -z "$(git -C "$REPO_ROOT" ls-files runtime)" ]]; then rm -rf "$REPO_ROOT/runtime"; fi
echo "stopped; evidence kept in $EVIDENCE_ROOT"
ls -1 "$EVIDENCE_ROOT" 2>/dev/null | tail -10
