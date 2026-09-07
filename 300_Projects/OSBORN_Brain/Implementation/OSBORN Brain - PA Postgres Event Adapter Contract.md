---
type: architecture_contract
status: reviewed
topic: OSBORN Brain PA Postgres event adapter
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: ADR-002, PA repository audit at commit 97db51d355c59b06a827799064abdc0fe0d73272, and C-01 canary
related:
  - "[[ADR-002 - Event Ledger and Deterministic Export]]"
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[2026-07-18-C-01-pa-postgres-adapter]]"
tags:
  - "#osborn/brain"
  - "#architecture"
  - "#event-ledger"
  - "#postgres"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — PA Postgres Event Adapter Contract

## Status

**Accepted as a tested P1 adapter candidate; not deployed.** `PostgresEventLedger` preserves the P0 `EventLedger` interface and delegates persistence to `BunSqlPostgresEventStore`. Construction requires an already configured Bun `SQL` client. The adapter never reads environment variables, creates credentials, connects to PA implicitly, or runs a migration from its constructor.

## PA Audit Finding

The protected PA repository was read at commit `97db51d355c59b06a827799064abdc0fe0d73272`. Its root instruction makes PA Cloud canonical and favors additive contracts. Its existing Supabase `activity_events` table is a user-scoped product timeline with a `bigserial` display ID and general metadata; it does not implement OSBORN's global idempotency key, continuous authoritative offset, immutable envelope, checksum recovery, or projection checkpoint contract.

C-01 therefore does not overload `activity_events` or edit PA. It introduces an isolated `osborn_brain` Postgres schema in this repository. PA's current multi-tenant/RLS policy and the owner of the future OSBORN authority schema must be decided during an explicit production change; this canary is not evidence that service-role-only tables are ready for production.

## Preserved Semantics

| Contract | PostgreSQL implementation |
|---|---|
| Continuous offset | One `ledger_head` row is locked `FOR UPDATE`; next offset is `last_offset + 1` |
| No rollback gaps | Offset is data in the same transaction, not a non-transactional sequence |
| Retry idempotency | The head lock serializes writers; globally unique `idempotency_key` returns the first event |
| Stable event identity | Unique validated `evt_` ID; a collision rolls back without advancing the head |
| Append-only | Database triggers reject every `UPDATE` and `DELETE` on `osborn_brain.events` |
| Direct-write defense | Insert trigger requires the next continuous offset; JSONB/column identity checks agree |
| Recovery | Verified checksum JSONL imports only into an empty head and advances it transactionally |
| Reads | Ordered, bounded `readAfter`; head and integer values must be nonnegative safe integers |
| Error boundary | Database/constraint detail is replaced by generic `storage_error`; event body is never copied |

All dynamic SQL values use Bun's parameterized tagged templates. Schema and table identifiers are static. No user content is concatenated into SQL.

## Migration Boundary

The candidate migration and rollback files are:

- `migrations/postgres/001_osborn_brain_event_ledger.sql`
- `migrations/postgres/001_osborn_brain_event_ledger.rollback.sql`

The migration is additive and schema-confined. The exported migration helper is explicit and idempotent; the destructive rollback helper requires the exact canary confirmation. The standalone rollback SQL remains an operator action and must never be applied to a target selected by an unresolved variable or broad path.

Production handoff remains separate:

1. approve PA tenant/role/RLS and backup policy;
2. stop SQLite appends;
3. verify the full checksum JSONL chain;
4. apply the migration to a named non-production target;
5. import and compare count, last offset, event IDs, and head checksum;
6. rebuild read models and re-run Gate B queries/deletion checks;
7. explicitly approve the authority switch;
8. retain SQLite/JSONL read-only through the rollback window.

Continuous dual-write is prohibited because two databases cannot truthfully share one atomic authority.

## Reproducible Canary

`bun run canary:postgres-ledger` allocates a random loopback port, starts the pinned pgvector/Postgres 16 image on tmpfs, runs the real Bun SQL integration, destroys Compose resources, and verifies no labeled container, network, or volume remains.

The canary covers reopen persistence, duplicate identity, concurrent same-key writers, continuous offset, database mutation rejection, event-ID collision rollback, safe error redaction, idempotent helper migration, checked rollback, and both source-controlled SQL files. It uses generated identifiers/content and a fixture password only.

## Production Stop Conditions

Do not deploy if any of the following is unresolved: PA tenant ownership, RLS/service-role policy, encrypted backup/restore, migration approval, named target, maintenance window, checksum parity, Gate B replay, or rollback custodian. Real PA credentials and production migration remain outside this task's authority.

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. The adapter, migration, and canary share authorship and one Docker host. The real database exposed and corrected PostgreSQL keyword, JSONB encoding, raw-error, and cleanup-evidence defects, but the canary does not prove Supabase RLS, failover, disk durability, multi-host latency, or production operations.
