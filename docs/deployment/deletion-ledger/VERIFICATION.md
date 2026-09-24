# Verification and audit disposition — 2026-09-24

Source-preview evidence only. No production service, database, credential or flag was changed.

## Executed by Codex

- Brain full `verify`: 764 tests, 0 failures, 6,678 assertions; typecheck and documentation checks pass. Existing lint warnings remain. Subsequent provider hardening is covered by focused tests and the final integration run, not misreported as another full-suite run.
- Provider acceptance uses real PostgreSQL 17.10 locally, ordinary LOGIN client and a distinct NOLOGIN/non-superuser function owner. Tests verify persisted receipts across connections, same-operation replay, conflicting operations, exact SQLSTATE permission denials, known table/type shadowing exploit, forced row-lock contention across two backends, generation CAS/replay rejection, wrong/missing namespace, and real HTTP error mapping.
- PA cross-project acceptance uses the actual PA client, service, migration and policy worker. `pg_dump` is taken before clear, PA's disposable database is dropped/recreated and restored afterwards, and the separate ledger remains intact. State access removes resurrected profile/plans before serving. This is a logical backup restore in local synthetic databases, **not production PITR, real session authentication or TLS acceptance**.
- The standalone PA harness also passes after replacing manual row restoration with actual dump/restore. Its default ledger is still synthetic; the cross-project run explicitly uses Brain's PostgreSQL provider.
- PA focused HTTP/state/worker suite: 8 tests pass. Added malformed receipt, wrong namespace, stale generation, invalid retention and non-exact epoch rejection checks.
- Darwin's local `open_datasync` is not certified as power-loss durability. Production startup rejects a Darwin database lacking `fsync_writethrough`; test fixtures bypass server startup to exercise transactions, and separately verify that the durability startup gate rejects this configuration. No local database WAL settings were modified.

## Claude CLI audit

First actual tool-less call returned `modelUsage: claude-opus-5-5`, `is_error: false`. Claude inspected supplied source; it did not run tests. Raw receipts stay outside Git.

| Finding | Disposition |
|---|---|
| SECURITY DEFINER implicit pg_temp type precedence | Reproduced on the unfixed version: two tombstones became zero. Fixed explicit `pg_temp` last; installed only under NOLOGIN/non-superuser owner; fresh-session hostile-domain regression now passes. Revoke TEMPORARY operationally as additional protection. |
| Concurrency test used one connection | Replaced with distinct sessions held on a row lock; pg_stat_activity must show both waiting. Different operations produce one winner; duplicate operation returns identical receipts. |
| Generic rejects and SQLSTATE mapping | Match exact errno values, use real HTTP→Postgres conflict/malformed/fence tests; durability failure is 58000→503, fence is 55000→409, epoch conflict is 23505→409. |
| Timeout cancellation and JSON field types | Track expiration, return 408, catch cancellation rejection, require numeric generation. |
| Privileged deployment credential and development errors | Startup checks runtime role privileges; production mode and generic error handler are explicit. |
| WAL / replica / Mac durability overclaim | Check primary/fsync/full_page_writes and startup Darwin sync method; acknowledge only after commit; no crash/failover proof claimed. Production hardware and backup gates remain open. |
| Restore of the independent ledger itself | Explicitly prohibited without full recovery evidence; namespace cannot detect old same-namespace snapshots. Independent backup boundary and retained WAL remain operational requirements. |
| Operation ID uniqueness per subject | Intentional: user-scoped clear operation and pseudonymous subject are the idempotency key. No cross-user receipt reuse. |

Second actual CLI audit also returned `claude-opus-5-5`, `is_error: false`. It identified a standby-commit timeout acknowledgement problem and a synchronous subprocess deadlock in the test server. Cleared the statement timeout before COMMIT and explicitly restricted this preview to single-primary/no automatic failover; startup and RPC reject configured synchronous standbys. Switched the test bump to asynchronous subprocess execution, added operator lock timeout and exactly-once bump assertions, expanded privilege checks to TRIGGER/REFERENCES/function ownership, added inherited NOLOGIN-group testing and enforced verified TLS configuration for remote database URLs. The fresh joint PostgreSQL/PA test passes after these fixes. No third model sign-off or live standby/TLS test is claimed.

OSStack finite runs: `loop_df41d740-fc21-4a60-9ff3-6a2f3dd756a5` passed its one task; `loop_8611939a-bb75-4003-a908-636dea162fcc` discovered two queued tasks (including the prior one), both passed in one iteration each. No daemon was started. Subsequent second-audit fixes were run directly through typecheck and the joint acceptance harness. A static model review is not cloud acceptance.
