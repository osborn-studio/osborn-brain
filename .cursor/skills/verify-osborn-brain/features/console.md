# console

The local dev health console (read-only).

## Sub-features

- `/api/health` JSON: mode 首版开发中, read_only, runtime/source/provider states
- `/` HTML page with a session cookie and CSRF header
- host/origin/method hardening
- control API gated by a session

## How to get to it (user POV)

Run `bun run console` with `OSBORN_CONSOLE_PORT` (never 43127) and open `http://127.0.0.1:<port>/` (the launched stack is on 43128).

## Driving it with drive.py

```bash
.cursor/skills/verify-osborn-brain/scripts/session.sh console
```

`drive.py console` uses urllib for the JSON/headers and Playwright chromium for the page (`page.goto('/')`, title `OSBORN Brain · 本地控制台`, cookie `osborn_session`: HttpOnly, SameSite=Strict, no `pageerror`). Screenshot: `console-home.png`.
Evidence: `$VERIFY_ROOT/evidence/<stamp>-console/summary.json`.

## Gotchas

`src/local-console/server.ts` accepts only the exact `127.0.0.1:<port>` (or `localhost:<port>`) authority, rejects query strings and `%`, answers 405 for non-GET on `/`, and routes everything else to `handleControlApi`, which is 401 without the session. The page is a health panel, not the knowledge workbench: that needs `brain-local-runtime serve --config` with real providers (BLOCKED). Provider state stays `not_checked`; nothing is probed.
