#!/usr/bin/env bash
# Start the verification stack, idempotent: PostgreSQL 17 on 127.0.0.1:55439 (own throwaway data dir, trust auth,
# role postgres) and the dev health console on 127.0.0.1:$CONSOLE_PORT (runtime dir under $RUN_DIR).
# Run inside the no-network namespace as a non-root user (session.sh does that). Ready = both answer.
set -euo pipefail
source "$(dirname "$0")/env.sh"
[[ "$(id -u)" != 0 ]] || { echo "refusing to run as uid 0 (postgres and the runtime tests need a non-root user)" >&2; exit 1; }
mkdir -p "$RUN_DIR/home" "$LOG_DIR" "$EVIDENCE_ROOT"
port_taken() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
if [[ -f "$RUN_DIR/console.pid" ]] && kill -0 "$(cat "$RUN_DIR/console.pid")" 2>/dev/null; then echo "already running (pid $(cat "$RUN_DIR/console.pid"))"; exit 0; fi
for p in "$CONSOLE_PORT" "$PG_PORT"; do port_taken "$p" && { echo "port $p is taken by something this skill did not start; refusing" >&2; exit 1; }; done
rm -rf "$RUN_DIR/pg" "$RUN_DIR/console-runtime"; mkdir -p "$RUN_DIR/console-runtime"; chmod 700 "$RUN_DIR/console-runtime"
"$PG_BIN/initdb" -D "$RUN_DIR/pg" -U postgres -A trust --no-sync -E UTF8 >"$LOG_DIR/initdb.log" 2>&1 || { echo "initdb failed; see $LOG_DIR/initdb.log" >&2; exit 1; }
"$PG_BIN/pg_ctl" -D "$RUN_DIR/pg" -l "$LOG_DIR/postgres.log" -w -t 60 \
  -o "-p $PG_PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=$RUN_DIR/pg" start >/dev/null \
  || { echo "postgres failed to start; see $LOG_DIR/postgres.log" >&2; exit 1; }
cd "$REPO_ROOT"
env -i PATH="$BUN_DIR:/usr/local/bin:/usr/bin:/bin" HOME="$RUN_DIR/home" \
  OSBORN_CONSOLE_PORT="$CONSOLE_PORT" OSBORN_CONSOLE_RUNTIME_DIR="$RUN_DIR/console-runtime" OSBORN_CONSOLE_SOURCE_DIR="$REPO_ROOT" \
  setsid bun run src/local-console/server.ts >"$LOG_DIR/console.log" 2>&1 &
echo $! >"$RUN_DIR/console.pid"
for _ in $(seq 1 60); do
  curl -fsS -m 2 "$BASE_URL/api/health" >/dev/null 2>&1 && { echo "ready: console $BASE_URL, postgres 127.0.0.1:$PG_PORT"; exit 0; }
  kill -0 "$(cat "$RUN_DIR/console.pid")" 2>/dev/null || { echo "console exited; see $LOG_DIR/console.log" >&2; exit 1; }
  sleep 0.5
done
echo "console not ready; see $LOG_DIR/console.log" >&2; exit 1
