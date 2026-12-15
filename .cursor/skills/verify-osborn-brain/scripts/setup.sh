#!/usr/bin/env bash
# One-time deps (needs network). Idempotent. Everything after this runs in a no-network namespace.
set -euo pipefail
source "$(dirname "$0")/env.sh"
for t in node npm git curl psql python3 uv unshare pg_basebackup; do command -v "$t" >/dev/null || { echo "missing tool: $t" >&2; exit 1; }; done
mkdir -p "$CACHE_DIR/bunpkg" "$LOG_DIR" "$PG_CLIENT_BIN"
if [[ "$("$BUN_DIR/bun" --version 2>/dev/null || true)" != "$BUN_VERSION" || "$(stat -c %h "$BUN_DIR/bun" 2>/dev/null)" != 1 ]]; then
  (cd "$CACHE_DIR/bunpkg" && { [[ -f package.json ]] || npm init -y >/dev/null; } && npm i --silent --no-audit --no-fund "bun@$BUN_VERSION") >"$LOG_DIR/bun-install.log" 2>&1 \
    || { echo "bun install failed; see $LOG_DIR/bun-install.log" >&2; exit 1; }
  mkdir -p "$BUN_DIR" && cp --remove-destination "$(readlink -f "$CACHE_DIR/bunpkg/node_modules/.bin/bun")" "$BUN_DIR/bun" && chmod 755 "$BUN_DIR/bun"
fi
cd "$REPO_ROOT"
bun install --frozen-lockfile >"$LOG_DIR/bun-frozen.log" 2>&1 || { echo "bun install failed; see $LOG_DIR/bun-frozen.log" >&2; exit 1; }
bun run bootstrap:gbrain >"$LOG_DIR/bootstrap-gbrain.log" 2>&1 || { echo "bootstrap:gbrain failed; see $LOG_DIR/bootstrap-gbrain.log" >&2; exit 1; }
if [[ ! -x "$PG_BIN/postgres" ]]; then
  npm i --silent --no-audit --no-fund --prefix "$PG_PKG_DIR" @embedded-postgres/linux-x64@17.12.0-beta.19 >"$LOG_DIR/pg-install.log" 2>&1 \
    || { echo "postgres install failed; see $LOG_DIR/pg-install.log" >&2; exit 1; }
fi
for b in initdb pg_ctl postgres; do ln -sf "$PG_BIN/$b" "$PG_CLIENT_BIN/$b"; done
ln -sf "$(command -v pg_basebackup)" "$PG_CLIENT_BIN/pg_basebackup"
ln -sf "$(command -v psql)" "$PG_CLIENT_BIN/psql"
if ! "$PY" -c 'import playwright' 2>/dev/null; then
  [[ -x "$PY" ]] || uv venv -q --python 3.12 "$VERIFY_TOOLS_VENV"
  VIRTUAL_ENV="$VERIFY_TOOLS_VENV" uv pip install -q playwright==1.55.0
fi
"$PY" -c 'import os,sys; from playwright.sync_api import sync_playwright
p=sync_playwright().start(); ok=os.path.exists(p.chromium.executable_path); p.stop(); sys.exit(0 if ok else 1)' 2>/dev/null \
  || "$VERIFY_TOOLS_VENV/bin/playwright" install chromium >"$LOG_DIR/playwright-install.log" 2>&1 \
  || { echo "playwright install failed; see $LOG_DIR/playwright-install.log" >&2; exit 1; }
echo "deps ok: bun $(bun --version), $("$PG_BIN/postgres" --version | awk '{print $3}'), pg_basebackup $(pg_basebackup --version | awk '{print $3}'), playwright(py) $("$PY" -c 'import importlib.metadata as m;print(m.version("playwright"))')"
