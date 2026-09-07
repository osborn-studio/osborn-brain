---
type: benchmark_run
status: reviewed
topic: OSBORN Brain SQLite event ledger implementation
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: real temporary SQLite databases and ADR-002 contract tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[ADR-002 - Event Ledger and Deterministic Export]]"
  - "[[2026-07-18-A-08-gate-a-report]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#sqlite"
curation_version: osborn-vault-curator-v0.3.1
---

# B-02 — SQLite Event Ledger

## Result

**PASS.** `SQLiteEventLedger` implements the A-06 `EventLedger` contract against real temporary SQLite files using Bun 1.3.13's local `bun:sqlite` API. Unique requests receive continuous offsets; a repeated idempotency key returns the original event even when the retry payload differs.

No runtime database, WAL, SHM file, content body, or export was committed.

## Storage Contract

| Control | Implementation |
|---|---|
| Authority | `events` append stream ordered by explicit positive offset |
| Serialization | `BEGIN IMMEDIATE` check-or-insert transaction |
| Idempotency | Unique `idempotency_key`; duplicate returns stored event |
| Event identity | Unique opaque `event_id` generated as `evt_` + ULID |
| Stored fidelity | Validated full event JSON plus indexed offset/event/idempotency columns |
| Integrity | JSON validity and indexed-column equality CHECK constraints |
| No gaps | INSERT trigger requires `MAX(offset)+1`, including direct connections |
| Append-only | UPDATE and DELETE triggers abort with `events are append-only` |
| Durability | WAL for file databases, `synchronous=FULL`, 5-second busy timeout |
| Schema | SQLite `user_version=1`; newer versions fail closed |
| Recovery | Verified checksum-chain JSONL import into an empty offset-1 ledger only |

All SQL values are parameter-bound. Table/trigger definitions are fixed migration text and never interpolate user content.

## Recovery Evidence

Two appended events were exported through A-06's canonical JSONL encoder, verified, imported into a fresh database, read back as identical event envelopes, and exported again as byte-identical JSONL with the same manifest.

A modified JSONL field produced a checksum mismatch before insertion. The destination ledger remained empty with head offset 0. Import also requires an empty destination, start offset 1, and null incoming checksum, preventing silent stream splicing.

## Replay/Property Evidence

A generated replay set appended 50 unique requests and immediately retried each one. The resulting database contained exactly 50 events at offsets 1 through 50. No duplicate consumed an offset.

The database was closed and reopened from disk; ordered reads and idempotency lookup returned the original envelopes.

## Direct-Mutation Evidence

A separate raw SQLite connection attempted:

- `UPDATE` of the idempotency key;
- `DELETE` of the first event;
- direct INSERT at offset 3 after a one-event head.

All three failed at the database layer. The last failure proves offset continuity is not only a TypeScript convention.

## Verification

- Targeted SQLite suite: 5 pass, 17 assertions.
- Full `bun run verify`: 52 tests, 0 fail, 180 assertions.
- Strict typecheck, Biome, Markdown, and four JSON Schemas pass.
- `.gitignore` covers `.sqlite`, `.sqlite-wal`, `.sqlite-shm`, and SQLite3 equivalents.

## Decision

B-02 is complete. B-03 may rebuild a canonical registry by replaying only ordered `LedgerEvent` values. It must not read SQLite table internals or add an update/delete escape hatch.

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. The tests use real SQLite files but one process and a temporary filesystem. Gate B must exercise ledger → registry → materializer → empty projection as one integrated recovery path. Multi-process contention and PA Postgres parity remain P1 work.
