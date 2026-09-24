# Managed synchronous ledger / 托管同步账本

Status: **implementation preview; no production reading enablement**. Extends the
[prepared database](MANAGED-POSTGRES.md); it does not certify Tencent failover,
ledger self-restore or every managed PostgreSQL topology.

## Supported topology and acknowledgment

The operator enrolls exactly one physical synchronous standby by its independently
verified application name. Only a simple, single-name `synchronous_standby_names`
setting is accepted. Wildcards, quorum, multiple connections, missing stats,
wrong name, async mode and recovery servers are rejected. The database owner
needs `pg_read_all_stats`; the runtime must not inherit it, `pg_monitor` or
`pg_signal_backend`. A synchronous WAL archival receiver is not a promotion target:
SQL cannot establish this identity, so control-plane verification is mandatory.

A managed request owns one `SQL({max:1})` client; at most four are active. It locks
the namespace, writes a fresh barrier even for `latest` and duplicate operations,
and commits with `synchronous_commit=on`. No response is released merely because
COMMIT returned: cancellation or configuration changes can end replication waits
without rollback. The connection records its backend PID/start time and a random
session nonce inside the transaction. After COMMIT it captures the locally
**flushed** WAL position and requires the enrolled standby's flush position to
cover it, checking session identity and topology on every poll.

Flush confirmation is the durability condition; replay can lag without losing
committed data on promotion. The post-commit target can include concurrent WAL,
so admission is conservative. It cannot prove that a cloud operator will promote
the correct standby or that the standby's hardware/fsync configuration is safe.

The 4.5-second request deadline forcibly closes only the request-owned SQL client.
No reserved/shared connection is returned while its commit outcome is unknown.
The runtime login should have CONNECTION LIMIT 8; admission rejects limits outside 4–8. A timeout, changed backend,
missing proof, fence mismatch or database conflict returns generic 503. Managed
mode deliberately does not turn **unproven database state** into a 409. Independent
input errors can return 400; the static HTTP namespace gate can still return 409.
A lost response requires reconciliation with the **same operation_id**, not a new
operation or a guessed rollback. After repeated 503s, call `latest` once the gate
is healthy to reconcile a stale epoch; do not retry blindly forever. Every return path is bounded; server-side locks
may survive a lost socket until PostgreSQL notices it, so lock timeouts and the
role connection limit remain necessary.

## Install and upgrade

Keep API paused/drained and PA verification flag off. Use `psql -X -v
ON_ERROR_STOP=1` with explicit host/database and verified TLS. Never pass passwords
in command arguments or put them in Git.

1. Fresh installation uses [schema.sql](../../../ops/deletion-ledger/schema.sql)
   as a non-login owner. Its relative `functions.sql` include must be shipped with
   it. Do not execute it again on an existing database.
2. Existing legacy installations use
   [upgrade-durability.sql](../../../ops/deletion-ledger/upgrade-durability.sql)
   **once**, as the existing non-login owner. It preserves namespace, generation
   and tombstones and initially pins `single_primary`. Duplicate execution fails
   rather than silently reinitializing anything. Both provider modes require the
   upgraded schema; deploy schema before restarting a provider.
3. An administrator grants `pg_read_all_stats` to that owner with inheritance,
   never to the runtime. Verify the managed platform permits this restricted grant;
   do not substitute a superuser application credential. Keep the runtime's
   function-only privileges and CONNECTION LIMIT 8.
4. Verify that the observed named standby is the control-plane promotion target,
   has durable WAL settings and cannot degrade to async. Run
   [enroll-managed.sql](../../../ops/deletion-ledger/enroll-managed.sql) as owner
   with `namespace_id`, `expected_generation`, and `standby_name` psql variables.
   Its post-commit proof must succeed. A failure after COMMIT is an unknown
   enrollment outcome: inspect existing state; never rebuild the namespace.
5. Runtime requires `DELETION_LEDGER_DURABILITY_MODE=managed_sync`, independent
   `DELETION_LEDGER_DATABASE_URL` (`sslmode=verify-full` remotely),
   `DELETION_LEDGER_CA_FILE` when using the provider CA, enrolled namespace and
   bearer token. The API remains loopback-only on 43218; deploy the separately
   designed authenticated HTTPS ingress and DB egress boundary before PA access.

No automatic mode downgrade or repinning exists. After promotion/rebuild, a missing
or renamed standby closes the API until an operator verifies the new topology and
re-pins it through an explicit recovery procedure. Initial enrollment is one-shot
and rejects repeated enrollment. Availability during that interval is intentionally sacrificed.

For controlled recovery, drain API processes, establish that the promoted primary
contains every acknowledged receipt, and independently verify its replacement
standby. Run [recover-managed.sql](../../../ops/deletion-ledger/recover-managed.sql)
as the exact non-login owner, using `namespace_id`, `expected_generation`,
`expected_standby` (old pin), and `standby_name` (verified new pin). The script
compares the old state under locks and atomically changes the pin and increments
the generation. A post-commit flush proof is required before reporting success.
Wrong or replayed expected state fails; no automatic retry or repin occurs.
Use an authorized administrative login with `-c 'SET ROLE brain_deletion_owner'`
before `-f recover-managed.sql`; the non-login database owner needs TEMP privilege.
The existing pin may be kept deliberately when only fencing an old generation.

A disconnect or failure after COMMIT means **unknown outcome**: keep the API
closed, inspect namespace/generation/pin and acknowledged history, and obtain a
fresh durability proof before updating clients to the observed new generation.
Pass `-v verify_only=true` with the **original** expected generation and intended
new pin. This compares generation to expected+1 and pin to the intended target,
writes a fresh WAL barrier, and proves it without incrementing again. It is safe
to repeat this verification while APIs remain drained. Do not blindly increment again. Administrative COMMIT deliberately has no SQL
statement timeout because cancellation cannot prove rollback; operators must
monitor replication waits. This procedure cannot recover missing tombstones.

## Acceptance and remaining gates

Run `BRAIN_TEST_PG_BIN=<PostgreSQL17/bin> python3 scripts/verify-managed-ledger.py`.
It creates and removes only its own unpredictable `/tmp/bdl-*` cluster, binds
loopback ephemeral ports and uses synthetic data. It requires server binaries,
not the standalone libpq client package. Linux CI runs this physical-replication
fixture in addition to the existing single-primary acceptance.

Extra backup or logical WAL senders also close the exactly-one gate; expect temporary
503s during such provider activity. Timed-out backend processes may retain their
connection slots until replication recovers or an administrator terminates them;
an HTTP timeout never proves server-side rollback.

The fixture tests a real physical standby, legacy upgrade preserving identity
and receipts, mode enrollment, successful writes/read/retry, concurrent CAS,
paused WAL reception, cancelled SyncRep COMMIT, silent waiter release by clearing
standby names, retry reconciliation, and wrong pin/runtime privilege rejection.
The harness then stops the primary, promotes the acknowledged standby, builds
a replacement, and verifies preserved history, old-pin rejection, atomic
repin/generation changes, failed and repeated recovery, and stale-client fencing.
Unit tests cover transparent reconnect/missing nonce rejection and the four-call
admission limit recovering after timeout. These are local software tests, not
cloud disaster-recovery evidence.

Before real PA enablement, still required:

- Managed-cloud grant/enrollment, measured request timing and credential checks.
- Controlled primary failover with every acknowledged synthetic receipt checked;
  reconnect and re-enrollment must fail closed until independently validated.
- PA backup restoration against the live independent ledger, alerts and outage
  behaviour, HTTPS authentication/rate limits, and safe deployment rollback.
- Cloud execution of the managed recovery runbook. Local promotion acceptance
  does not certify provider failover. The existing `advance-generation.sql`
  intentionally rejects replicas; use the separate owner-only managed procedure.

A ledger PITR/clone can restore the same namespace and lower floors. This preview
cannot detect that automatically and must remain closed if completeness of prior
acknowledgments is unknown. A counter persisted only in PA backups would roll back
too; no claim of independent rollback protection is made. Generation increments
alone do not reconstruct missing tombstones.

## Singapore latency measurement

[Actual Singapore-host measurement](SINGAPORE-LATENCY.md) reached the database,
but six of eleven baseline requests hit the unchanged 4.5-second deadline.
The deployment latency gate is **not passed**. Fixed transaction settings are
batched to reduce four round trips; this is not evidence that the gate is resolved.

## Audit disposition

Claude CLI `claude-opus-5-5` completed design review. Adopted: flush-based proof,
backend identity, pinned promotion target, rejecting unproven conflicts, per-call
owned connections, and restricted stats privileges. A suggested durable consumer
watermark needs a separate trusted persistence boundary and is not presented as
implemented. Second code review identified mode-binding, upgrade-shape, replication-view
consistency and privilege-allowlist issues; these were fixed. A third focused
review reported no blockers within the preview scope. Its remaining enrollment
and identity-format hardening was also applied. Measured deployment receipts are
recorded in [MANAGED-SYNC-AUDIT.md](MANAGED-SYNC-AUDIT.md); model reasoning is never counted as an executed test.

References: [PostgreSQL replication settings](https://www.postgresql.org/docs/18/runtime-config-replication.html),
[WAL durability](https://www.postgresql.org/docs/18/runtime-config-wal.html),
[PostgreSQL cancellation implementation](https://github.com/postgres/postgres/blob/master/src/backend/replication/syncrep.c),
[Bun SQL lifecycle](https://bun.sh/docs/runtime/sql). Local runtime remains pinned
by this repository; newer documentation does not silently upgrade it.
