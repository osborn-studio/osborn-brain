# repo-gates

The CI job `runtime` (Linux leg, `verify:linux`) plus `security:surface`.

## Sub-features

- biome `lint`
- `tsc --noEmit`
- `docs:lint` (Markdown + JSON Schemas)
- `test:linux` (~1200 bun tests incl. the synthetic-transport runtime tests)
- `security:surface`

## How to get to it (user POV)

Developer / CI: `bun run verify:linux`.

## Driving it with drive.py

```bash
.cursor/skills/verify-osborn-brain/scripts/session.sh repo-gates
```

`drive.py repo-gates` runs each as its own command in the namespace, as a non-root user, with the bun 1.3.13 copy and saves a log per command.
Evidence: `$VERIFY_ROOT/evidence/<stamp>-repo-gates/summary.json`.

## Gotchas

- `ops/cloud/test_bootstrap_host.py::Engine::test_a_unit_repaired_under_a_running_service_is_not_reported_as_converged` (run by `tests/local-console/deepseek-egress.test.ts` "Unix relay enforces ...") fails deterministically on this box: the test starts a fake unit with `started_at = time.time()` and then rewrites a unit file; ext4 file mtimes lag `time.time()` by about 4 ms, so a file written inside that window is not newer than `started_at` and `apply` returns `applied` instead of `restart_required`. Test-timing issue, not product code; reported as FAIL, not fixed.
- `test:linux` runs with `PGUSER=postgres` so the real-PostgreSQL suites use the stand-in PG on 55439 (CI's runtime job has no PG and skips them).
Two real-PostgreSQL suites inside `test:linux` (`tests/security/ledger-real.test.ts`, `tests/deletion-ledger/tombstone-chain.test.ts`) need the PG on 55439 that `launch.sh` starts with real durability settings (`fsync=on`); with fsync off the repo's durability gate closes and they fail. `tests/ops/local-console-install.test.ts` and `packaged-cli.test.ts` are macOS-only and excluded by CI too.
