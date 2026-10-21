# Independent deletion ledger / 独立清除账本

Status: source preview, **not enabled in production**. An isolated managed PostgreSQL database is now prepared, but HA compatibility and recovery remain gated; see [managed PostgreSQL preparation](MANAGED-POSTGRES.md). PA reading remains off by default. This provider belongs to Brain's operations boundary; it contains no articles or interests. PA remains on Vercel.

Managed-sync development and its separate gates: [MANAGED-SYNC.md](MANAGED-SYNC.md).

## What this adds / 本次能力

PA's “clear personalization” survives restoration of an older PA backup. A separate PostgreSQL primary records only pseudonymous subject, epoch, operation UUID, receipt UUID and time. PA consults it before reading personalization. The API acknowledges only after synchronous commit. Requests carry an enrolled namespace UUID and deployment generation; a stale instance is rejected before it writes.

Database privileges enforce indefinite retention against application credentials: no update, delete, truncate, table creation or administrative endpoint is granted. Epoch floors and duplicate-operation receipts never expire. `retention_days=36500` is the contract's minimum guarantee for this no-expiry policy, not a scheduled deletion. This is **not storage Object Lock/WORM**, and cannot defend against a trusted DBA, disk loss, or an administrator restoring the ledger itself. Those are infrastructure recovery gates, not claims proven by this code.

The namespace catches accidental replacement with a newly initialized database. It cannot detect restoration of an older copy with the same namespace. Never roll the ledger back with PA or the Brain VM. Its independent backup/WAL retention and failover durability must be verified separately.

This initial provider supports **one primary with automatic replica failover disabled**. Startup and every ledger call reject nonempty `synchronous_standby_names` and any connected replica; HA/standby durability is not certified. A managed service that requires standby failover cannot use this preview until replica-aware acknowledgement is implemented and tested. Statement timeout is cleared before COMMIT; cancellation or connection loss at commit means outcome unknown and requires same-operation reconciliation, never rollback assumptions.

## Deployment checklist / 安装清单

1. Allocate an independent PostgreSQL 17+ primary outside PA backups **and outside any Brain/Daoplatform whole-VM restore boundary**. API may run on Tencent's Brain host; ledger storage must survive that host's replacement. Record server identity, recovery boundary and operator. The managed database preparation is recorded separately; provisioning does not satisfy these recovery gates.
2. Use a non-login schema owner and pre-create `brain_deletion_client NOLOGIN`. Grant the schema owner CREATE on this dedicated database for installation. Revoke database TEMPORARY from PUBLIC and schema public CREATE as defense in depth. Install [schema.sql](../../../ops/deletion-ledger/schema.sql) once using `SET ROLE` to that owner in the dedicated DB. Do not grant the runtime owner/admin membership, table privileges, CREATE or superuser. Give an ordinary runtime login only membership in `brain_deletion_client`, CONNECT and access to this database. Administrative credentials stay outside both applications. Restrict network access and use verified TLS for remote DB connections.
3. Read `namespace_id` and `generation` as administrator; enroll the UUID once in independent deployment configuration. Never auto-discover/replace this expected identity at startup.
4. API environment: `DELETION_LEDGER_DATABASE_URL`, `DELETION_LEDGER_TOKEN` (random, >=32 characters), `DELETION_LEDGER_NAMESPACE`. [Service template](../../../ops/deletion-ledger/brain-deletion-ledger.service) is a starting point: resolve Bun path/user/project install location and resource budget before installing. The process checks runtime role privileges and WAL configuration; a Darwin database without `fsync_writethrough` is rejected. This still does not prove physical disk/failover survival. It binds only `127.0.0.1:43218`. Place an authenticated HTTPS reverse proxy in front, expose only POST `/v1/deletion-ledger`, cap body 2048 bytes, requests/concurrency and timeouts, disable caching and request-body/header logging. Do not expose the local console or PostgreSQL.
5. PA environment additionally requires `BRAIN_READING_LEDGER_NAMESPACE`, matching token/HTTPS URL, stable independent index key, backup window and runtime generation. Both requests and replies include namespace/generation. Upgrade PA and provider together before enablement; old clients fail closed.
6. Perform acceptance below. Only then set `BRAIN_READING_LEDGER_VERIFIED=on`. That flag is operator attestation, not automatic infrastructure proof. Enable owner-only recommendation separately after all PA deployment checks pass.

## Restore and rollback / 恢复与回退

Pause PA recommendation and drain requests. Before restoring PA or replacing a Brain host, run [advance-generation.sql](../../../ops/deletion-ledger/advance-generation.sql) against the **live independent ledger** as the schema owner (or a controlled administrator), with its enrolled UUID and expected old generation. The script limits lock waiting to five seconds; retry only after investigating contention. Never cancel an in-flight commit and assume it did not commit. Its compare-and-swap fails if another operator already advanced. Commit first, then set PA's deployment generation to the returned value; restore PA, test reconciliation, reopen only after old-instance requests fail. Never reset generation or reconstruct empty ledger because a connection is unavailable.

A production ledger outage keeps personalization closed. Pause flags allow state/clear recovery when the ledger returns; do not bypass its check. Rolling back code means pausing recommendation while retaining the independent DB, namespace, generation, stable HMAC key and receipts. There is deliberately no destructive down migration.

Evidence and audit disposition: [VERIFICATION.md](VERIFICATION.md).

## Acceptance / 验收

Local: `bun run scripts/verify-deletion-ledger.ts` uses only `127.0.0.1:55439`, an unpredictable disposable DB and login. It checks permission denials, idempotency/conflicts, concurrent separate connections, persisted readback, old generation, wrong/missing namespace and HTTP error boundaries. It removes only its own test DB/role.

Cross-project local: set `PA_READING_TEST_WORKSPACE` to the PA worktree containing `apps/web/scripts/test-brain-reading-db.mjs`. The same command then exercises actual PA client/service/migrations against the real separate ledger, including pg_dump → clear → drop/recreate PA test DB → restore → reconcile. Only the synthetic harness substitutes loopback HTTP for TLS and supplies an administrative generation-bump endpoint; neither exception exists in the production server.

Production still needs: credential privilege audit; verified HTTPS and DB TLS; WAL/fsync/failover checks; durable readback after restart; retention policy and denied mutation evidence; authenticated old-generation rejection; an actual provider-independent PA backup/restore drill; outage/retry and no-secrets logging checks. Local success is not evidence of these cloud properties.

Implementation references: [PostgreSQL SECURITY DEFINER](https://www.postgresql.org/docs/17/sql-createfunction.html), [WAL durability settings](https://www.postgresql.org/docs/17/runtime-config-wal.html), [Bun SQL transactions](https://bun.sh/docs/runtime/sql). Runtime is pinned by this repo to Bun 1.3.13 and verified locally; documentation's current release is not an automatic upgrade.

Synthetic container ingress and actual-region/PA recovery evidence: [HTTPS rehearsal](HTTPS-REHEARSAL.md). Container wildcard binding is explicit and isolated; the default host listener remains loopback. Personal traffic stays disabled.

## Tombstone chain (P3-d)

Table `deletion_private.brain_tombstone` is one global, append-only chain; `seq` is assigned under the namespace row lock (gapless, globally unique). Actions (same `POST /v1/deletion-ledger` envelope, `namespace_id` and `runtime_generation` fences apply):

- `tombstone_append {namespace, op_id, subject, expected_prev_head_hash, log_head_hash}`: first replay by `(namespace, op_id)` (same `subject` and `log_head_hash` returns the original record with `replayed:true` and no CAS; different content is `LEDGER_CONFLICT`), then CAS of `expected_prev_head_hash` against the ledger head `hash` (genesis is 64 zeros), then insert.
- `tombstone_head` returns `{max_seq, hash, log_head_hash}`; `tombstone_chain {since_seq}` returns entries with `seq > since_seq` ascending (at most 500, `truncated` set when more remain).
- Chain hash: `sha256_hex(utf8(join("\n", [seq, namespace, op_id, subject, prev_head_hash, log_head_hash, created_at])))`, with `created_at` as UTC ISO-8601 with microseconds and a trailing `Z`, exactly as returned.

Existing installs: run `upgrade-tombstone.sql` once as the schema owner (after `upgrade-durability.sql`). Test: `bun test tests/deletion-ledger/tombstone-chain.test.ts` (real PostgreSQL on `127.0.0.1:55439`, skipped when unreachable).
