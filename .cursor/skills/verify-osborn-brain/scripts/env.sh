# Sourced by the verify-osborn-brain helpers. Paths and ports only. No secrets here.
SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$SKILL_DIR/../../.." && pwd)"
CACHE_DIR="${VERIFY_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/verify-osborn-brain}"
VERIFY_ROOT="${VERIFY_ROOT:-${TMPDIR:-/tmp}/verify-osborn-brain}"
BUN_VERSION=1.3.13                              # packageManager / CI pin
BUN_DIR="$CACHE_DIR/bunbin"                      # a private single-link copy: the runtime tests refuse binaries with nlink != 1 (npm hard-links bun.exe)
CONSOLE_PORT="${VERIFY_PORT:-43128}"            # NOT 43127: that is the installed console's port
BASE_URL="http://127.0.0.1:$CONSOLE_PORT"
PG_PORT=55439                                   # pinned by scripts/verify-deletion-ledger.ts and the ledger tests
PG_PKG_DIR="$CACHE_DIR/pg"
PG_BIN="$PG_PKG_DIR/node_modules/@embedded-postgres/linux-x64/native/bin"
PG_CLIENT_BIN="$CACHE_DIR/pgbin"                # embedded server binaries + the box's pg_basebackup, for verify-managed-ledger.py
VERIFY_TOOLS_VENV="${VERIFY_TOOLS_VENV:-$CACHE_DIR/tools}"
PY="$VERIFY_TOOLS_VENV/bin/python"
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"
RUN_DIR="$VERIFY_ROOT/run"
LOG_DIR="$VERIFY_ROOT/logs"
EVIDENCE_ROOT="$VERIFY_ROOT/evidence"
export PATH="$BUN_DIR:$PATH"
