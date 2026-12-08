---
name: verify-osborn-brain
description: Verify OSBORN Brain (knowledge processing and evidence layer - Bun/TypeScript CLI `brain capture|doctor|timeline|today`, the local dev health console at 127.0.0.1, the deletion/managed ledger on PostgreSQL 17, the frozen gbrain engine) the way CI and a user do - drive the real console in Playwright chromium and the real CLI against throwaway runtime dirs, then run the repo's own gates (biome, tsc, bun test, docs lint, security surface, P0/P1 evals, canaries, ledger harnesses) - all inside a no-network namespace. Use to prove a change under src/, scripts/, ops/, migrations/ or schema-packs/ works, or when asked to "verify osborn-brain".
---

# verify-osborn-brain

Product: `@osborn/brain` (Bun 1.3.13, TypeScript, SQLite ledgers, no web framework). Surfaces a user touches:

- **CLI** `bun src/cli/brain.ts capture | doctor | timeline | today ...` against an absolute runtime dir.
- **Local console**: `bun run console` (`src/local-console/server.ts`) serves a read-only health page and `/api/health`
  on `OSBORN_CONSOLE_PORT` (default 43127 = the installed console; this skill uses **43128**). The full
  reading workbench (`brain-local-runtime serve --config`) needs real provider credentials and the pinned private
  Curator package, so it is covered only by the repo's own synthetic-transport tests (`repo-gates`).
- **Ledgers**: deletion ledger (HTTP server + PostgreSQL 17 on the pinned port **55439**) and the managed ledger
  (primary + physical standby).

## Ground rules

- Changes no product code and never weakens a check. It reads the repo and writes only git-ignored
  `node_modules/`, `vendor/gbrain` (the repo's own frozen submodule checkout) and `runtime/` (the repo's smoke and
  canary scripts write there; `cleanup.sh` removes it when nothing in it is tracked).
- Never connects out while driving. `session.sh` runs everything after `setup.sh` inside `unshare -rn`
  (loopback only) and, via a nested user namespace, as a non-root user: PostgreSQL refuses uid 0 and the runtime
  tests assert file ownership and modes. Anything that needs an external credential, a docker daemon, root, macOS or a
  host path of the repo author is BLOCKED, never PASS.
- Children run under `env -i` with a throwaway `HOME` (`$VERIFY_ROOT/run/home`), so no real `~/.gbrain`, Claude, DeepSeek,
  IMA or Telegram value can reach them. `doctor.sh` fails if a provider variable is present.
- Do not run `bun run console` on 43127 or restart installed workers; `launch.sh` refuses taken ports.
- A failing check stays FAIL and is reported, not fixed here.

## Quick start

```bash
.cursor/skills/verify-osborn-brain/scripts/session.sh                    # everything (~10 min)
.cursor/skills/verify-osborn-brain/scripts/session.sh console cli        # the user-facing part (~30 s)
```

`session.sh` = `setup.sh` (network, once; cached in `~/.cache/verify-osborn-brain`: Bun 1.3.13 as a single-link
copy, `bun install --frozen-lockfile`, `bootstrap:gbrain` = the pinned public gbrain commit, PostgreSQL 17 from
npm `@embedded-postgres`, a python venv with Playwright + chromium) then, in the namespace: `launch.sh` -> `doctor.sh`
-> `drive.py <features>` -> `cleanup.sh` (always, via trap). Exit 0 only if nothing FAILED and nothing is BLOCKED; with
the blocked list present the exit is 1 by design. Run the full session in the background and poll the log if
your shell has a time limit.

Pieces usable on their own: `setup.sh`, `launch.sh` (idempotent), `doctor.sh` (read-only),
`drive.py` (needs a launched stack; use `~/.cache/verify-osborn-brain/tools/bin/python`), `cleanup.sh`.

## Launch

`launch.sh`: `initdb` + `pg_ctl start` (throwaway data dir, trust auth, role `postgres`, 127.0.0.1:55439) and
`bun run src/local-console/server.ts` with `OSBORN_CONSOLE_PORT=43128`, `OSBORN_CONSOLE_RUNTIME_DIR=$RUN_DIR/console-runtime`
(empty, mode 0700), `OSBORN_CONSOLE_SOURCE_DIR=<repo>`. Ready = `/api/health` answers and the pid is alive.
Teardown = `cleanup.sh` (stops only the pids/data dir it started).

## Drive

Details and expected values in `features/README.md`.

| feature | what it does |
|---|---|
| `console` | health JSON, the page in chromium (title, cookie flags, no page error), CSP/security headers, foreign Host 403, POST 405, control API 401 without session |
| `cli` | `capture` (note + ledger written), idempotent re-capture, rejects public sensitivity and relative dirs, `doctor` (red on a capture-only runtime, with the exact issues), `timeline --rebuild` |
| `repo-gates` | `lint`, `typecheck`, `docs:lint`, `security:surface`, `test:linux` (CI job `runtime`, Linux leg) |
| `repo-evals` | `regression:p1`, `smoke:p0` on the frozen gbrain, `canary:schema-pack`, `canary:security` |
| `ledger` | `verify-deletion-ledger.ts` + real-ledger tests on PG 17 :55439, `verify-managed-ledger.py` (CI jobs `deletion-ledger`, `managed-ledger`) |
| `blocked` | everything needing providers, IMA, PA, root, docker, hosts |

## Evidence

`$VERIFY_ROOT/evidence/<stamp>-<feature>/summary.json` (+ `console-home.png`, one full log per command).
`$VERIFY_ROOT` defaults to `/tmp/verify-osborn-brain`; service logs in `$VERIFY_ROOT/logs`. A claim of
"verified" must cite a `summary.json` with 0 FAIL; BLOCKED counts are reported next to the passes. Proof standards:
the console is driven in a real browser, the CLI through its real entry point, and side effects (markdown note,
SQLite files, event offsets) are read back from disk.

## Cleanup

`cleanup.sh` stops the console and PostgreSQL it started and deletes `$VERIFY_ROOT/run`. Evidence and logs stay; the
tool cache stays on purpose.

## Known behaviour that is not a bug (recorded, not failed)

- `brain doctor` on a runtime that has only captures is `red` (exit 1): no gbrain projection or engine home exists yet.
- `bun run canary:security` hard-codes the author's `~/.gbrain/config.json` and a `~/.codex/attachments/...` file for its
  "production unchanged" check; without them it reports `isolation_changed` although every functional section passes.
  Recorded BLOCKED with that reason.
- `bun run test:linux` prints biome warnings (120) from `lint`; they do not fail the gate.
- The runtime tests require `bun` to be a regular file with one hard link; npm's `bun.exe` has two, so `setup.sh`
  installs a private copy.

## Maintain

When a feature changes: update the expected values in `drive.py` from `features/README.md`, rerun the affected
feature, and keep the map honest: what cannot be proven here stays BLOCKED with the reason. New CI jobs in
`.github/workflows/verify.yml` need a matching feature. Not covered: see the end of `features/README.md`.
