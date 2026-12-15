#!/usr/bin/env bash
# Read-only: is this instance worth driving? Exit 0 = healthy.
source "$(dirname "$0")/env.sh"
bad=0
chk() { if eval "$2"; then printf 'ok       %s\n' "$1"; else printf 'FAIL     %s\n' "$1"; bad=1; fi; }
chk "non-root (uid $(id -u))" '[[ "$(id -u)" != 0 ]]'
chk "bun is $BUN_VERSION" '[[ "$(bun --version 2>/dev/null)" == "$BUN_VERSION" ]]'
pid="$(cat "$RUN_DIR/console.pid" 2>/dev/null || true)"
chk "console process $pid is alive (launch.sh)" '[[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null'
body="$(curl -fsS -m 3 "$BASE_URL/api/health" 2>/dev/null || true)"
chk "GET /api/health on $BASE_URL is read_only JSON" 'python3 -c "import json,sys; h=json.loads(sys.argv[1]); assert h[\"read_only\"] is True and \"runtime\" in h" "$body" 2>/dev/null'
chk "port $CONSOLE_PORT is not the installed console (43127)" '[[ "$CONSOLE_PORT" != 43127 ]]'
chk "postgres answers on 127.0.0.1:$PG_PORT" "psql -X -h 127.0.0.1 -p $PG_PORT -U postgres -d postgres -Atc 'select 1' >/dev/null 2>&1"
chk "no provider credentials in this environment" '! env | grep -qE "^(ANTHROPIC|DEEPSEEK|OPENAI|CLAUDE|TELEGRAM|IMA)[A-Z_]*="'
exit $bad
