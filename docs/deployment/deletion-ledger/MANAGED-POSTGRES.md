> Historical preparation snapshot. Current source, cloud latency results and rollout order: [owner beta rollout](OWNER-BETA-ROLLOUT.md). Managed mode, audits and phase measurements now exist; production activation remains gated.

# Managed PostgreSQL preparation / 托管 PostgreSQL 准备

2026-09-24. **Prepared infrastructure, not an enabled ledger service.**
The user retired the old finance project and authorized reuse of its existing
Tencent PostgreSQL instance. This avoids buying another database; it does not
make the initial single-primary ledger compatible with managed failover.

## Deployment boundary

- PA remains on Vercel/Supabase; Brain compute remains on Tencent Singapore.
- The reusable PostgreSQL instance is in **Shanghai**, not Singapore. Cross-region
  database-query latency remains to be measured. Three probes from the running
  Brain article-worker network namespace failed with `Network is unreachable`;
  this isolation is preserved. Host-network probes initially timed out. After
  adding a dedicated DB ingress security group for the Daoplatform public `/32`
  address and PostgreSQL internal port 5432, three host TLS 1.3 handshakes with
  certificate verification passed (633/221/1324 ms including connection setup).
  The existing shared security group was not edited; Mac TLS access was retested.
  These three probes are not a latency SLO or application authentication test.
- `brain_deletion_ledger` is a dedicated database for deletion epochs and receipts,
  not a migration destination for all Brain articles or PA tables.
- It is outside PA application backups and the Brain VM restore boundary. Its own
  backup restore can still lose acknowledged deletion epochs; generation fencing
  alone cannot reconstruct them. Leave personalization closed if completeness
  cannot be established.

## Applied preparation

The empty instance was changed from async replication to Tencent `Semi-sync`,
with both async-degradation thresholds omitted. API readback reports those
thresholds null, and SQL shows a streaming synchronous standby. `fsync` and
`full_page_writes` are on. This is configuration evidence, **not failover evidence**.

A dedicated non-login owner owns the schema. A non-login client role grants only
function execution and schema usage; an ordinary runtime login inherits that
client role and receives CONNECT. PUBLIC database privileges and public-schema
CREATE are revoked. The original administrator is retained separately; neither
PA nor Brain receives that administrator credential. Credentials and provider CA
are held outside Git in private operator storage.

The installed schema is the existing main revision, which intentionally rejects
nonempty `synchronous_standby_names`. No ledger HTTP endpoint, PA production
variable, recommendation switch or existing Brain worker was changed here.

## Observed acceptance

- `psql` connected with `sslmode=verify-full`; `pg_stat_ssl` confirmed TLS.
- Bun connected using the provider CA with certificate verification enabled;
  the real `verifyRuntimeRole` accepted the restricted runtime credential.
- The runtime credential can see the existence of the connected replica. Seven
  direct table/DDL/owner-escalation attempts returned permission-denied SQLSTATE
  `42501`, including reading and truncating the tombstone table.
- The current SQL function rejected a synthetic request with `58000`; the patched
  startup checker also rejected managed HA. No deletion receipt was issued.
- An administrator-created, owner-only synthetic probe committed with
  `synchronous_commit=remote_apply` and was read back through a fresh connection.
  Its temporary probe schema was then removed. This tests SQL acknowledgement,
  **not application receipt durability after failure**.
- Local PostgreSQL integration passed idempotency, contended CAS, permission
  denial and namespace/generation fencing. No cloud failover or restore was run.

## Source correction

An empty `synchronous_standby_names` does **not** identify a standalone server:
the observed original Tencent configuration had a streaming async standby with
that setting empty. Startup and the SQL function now also reject any connected
replica visible in `pg_stat_replication`. Failure to read the startup result is
closed, not interpreted as no replicas.

This is a conservative exclusion, not a general topology detector: an offline
standby or cloud control plane can be invisible to SQL. Operators must still
prove automatic failover is disabled before using the single-primary preview.
The managed database remains ineligible for that preview even when healthy.

## Next implementation gates, in order

Update: [managed-sync source implementation](MANAGED-SYNC.md) now exists with local
physical-replication tests and a completed first Opus review. The below sequence
still gates production; this preparation snapshot does not prove deployment.


1. Implement an explicit managed-sync provider mode, with mode pinned in both
   installation and runtime configuration. Do not silently remove existing gates.
   Define commit acknowledgement, unknown outcomes, bounded resource use and
   drift/outage handling. For synchronous replication, cancelling COMMIT can
   yield a locally committed transaction whose remote acknowledgement is unknown.
2. Independently audit the implementation. The requested Claude CLI Opus 5.5
   invocation in this preparation failed authentication before model execution:
   OAuth session expired and refresh failed. No model review is claimed.
3. Define a separate ledger service network boundary with narrowly scoped DB
   egress; the existing article worker namespace cannot reach the DB. Preserve
   that worker isolation. Exercise actual runtime credentials and verified TLS
   from the ledger service namespace. Install an authenticated, rate-limited HTTPS boundary;
   never expose PostgreSQL or the loopback console as the application API.
4. In a synthetic enrollment, verify idempotency, concurrent CAS, missing/wrong
   namespace, old generations, denied mutation, loss of response, replica outage
   and control-plane drift. Perform a controlled primary failover and verify
   **every acknowledged receipt**, including concurrent writes around promotion.
5. Separately rehearse PA backup restoration against the independent live ledger.
   Demonstrate alerts, operator pause and failure-closed behaviour. A ledger's
   own point-in-time restore remains a separate, stricter recovery procedure.
6. Review/deploy the complete PA production delta and migrations, then enroll
   immutable namespace, generation and server-side secrets. Enable owner-only
   reading only after the above evidence is accepted. Keep W4b auto-promotion off.

## Source verification

OSStack finite Loop Engineering completed `bun run verify` successfully, including
lint, typecheck, tests and documentation checks. An earlier run hit the 120-second
wrapper timeout; the rerun used 600 seconds. Loop evidence is stored outside the
repository so its generated state is not treated as application source by lint.
The real local PostgreSQL acceptance script also passed. Source remains in draft
PR review; the preparation-stage Claude call was blocked by expired login. Login was later
restored and [three managed-sync reviews](MANAGED-SYNC-AUDIT.md) completed.

## References

- [Tencent HA configuration API](https://www.tencentcloud.com/document/api/409/57239/):
  omitting both sync-degradation thresholds disallows fallback to async.
- [PostgreSQL synchronous replication](https://www.postgresql.org/docs/17/warm-standby.html#SYNCHRONOUS-REPLICATION):
  commit acknowledgement and standby behaviour.
- [Provider acceptance](README.md#acceptance--验收) and
  [deployment topology](../TOPOLOGY.md).

Private preparation receipts live in the operator's
`~/.osborn/verification/brain-managed-pg-20260924/`; they contain environment
identifiers and are deliberately not committed. Test and inspection evidence
must be distinguished from physical crash, failover and restore proof.
