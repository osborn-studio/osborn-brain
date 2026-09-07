---
type: adr
status: accepted
topic: OSBORN Brain authoritative event ledger and export
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: OSBORN Brain v1.1 sections 2.1.2 and 2.5 plus Gate A constraints
related:
  - "[[OSBORN Brain - 完整规格书 v1.1（对抗审计优化版）]]"
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Canonical Identity Lifecycle Contract]]"
  - "[[OSBORN Brain - PA Postgres Event Adapter Contract]]"
tags:
  - "#osborn/brain"
  - "#architecture"
  - "#event-ledger"
curation_version: osborn-vault-curator-v0.3.1
---

# ADR-002 — Event Ledger and Deterministic Export

## Decision

**Accepted.** P0 uses a local SQLite event ledger as the authoritative operation-fact plane and exports deterministic, checksum-chained JSONL. P1 adds a PA Postgres adapter implementing the same `EventLedger` interface; PA production state is not mutated during P0.

Authority is the ordered event stream, not SQLite-specific row IDs, Git commit timing, gbrain tables, or a dual-write promise. Every read model—including the canonical registry, Markdown materialization, gbrain, Today, and Review Queue—records the source event offset from which it was built.

## Why This Differs from the Initial Recommendation

The v1.1 recommendation prefers PA Postgres plus JSONL for the long-term system. Gate A has no authorization or need to mutate PA production, and P0 is an isolated single-user slice. Starting with SQLite closes the event semantics and disaster-recovery contract without credentials or cross-repository coupling. The adapter boundary preserves the PA destination instead of making the P0 database shape public.

## Public Ledger Interface

`src/domain/event-ledger.ts` defines one append-only interface:

```ts
interface EventLedger {
  append(input: AppendEventInput): Promise<AppendEventResult>;
  getByIdempotencyKey(idempotencyKey: string): Promise<LedgerEvent | null>;
  readAfter(afterOffset: number, limit: number): Promise<readonly LedgerEvent[]>;
  getHead(): Promise<{ event_count: number; last_offset: number }>;
}
```

There is intentionally no public update, replace, or delete operation. SQLite and PA Postgres adapters must run the same contract suite; engine-specific transaction, connection, and migration details stay behind this interface.

## Event Envelope v1

The authoritative wire schema is `config/event.schema.json`. JSON and database/export fields use `snake_case` deliberately so the wire form does not depend on TypeScript object naming conventions.

| Field | Contract |
|---|---|
| `event_version` | Exactly `1` |
| `event_id` | Opaque `evt_` + Crockford ULID; never a database row ID |
| `offset` | Ledger-assigned positive safe integer, continuous from 1 |
| `event_type` | Closed v1 core enum; additions require schema/type/test updates together |
| `aggregate_type`, `aggregate_id` | Stable stream owner; canonical events use OSBORN IDs |
| `occurred_at` | When the operation fact happened |
| `recorded_at` | Ledger-assigned persistence time |
| `actor` | `system`, `user`, or `connector` plus stable actor ID |
| `idempotency_key` | Globally unique request identity, not a content dedup key |
| `causation_event_id` | Direct cause or null |
| `correlation_id` | End-to-end workflow grouping |
| `payload` | JSON-only event data; never runtime objects, `undefined`, non-finite numbers, or cycles |

The core enum already covers capture, canonical lifecycle, decisions, supersede, all P0 feedback actions, provider decisions, and projection rebuild/failure. Unknown envelope fields fail validation. Event-specific payload schemas may be tightened additively before their producer ships; consumers must not infer fields that are absent.

Two source-controlled examples are executable schema evidence:

- `tests/fixtures/events/canonical-created.json`
- `tests/fixtures/events/canonical-deleted.json`

## Append and Idempotency Semantics

1. `append` executes in one database transaction.
2. The adapter checks the globally unique `idempotency_key`.
3. If present, it returns the original event with status `duplicate`, even if a retry carries a different payload. It never rewrites the original.
4. Otherwise, the adapter assigns the next offset, event ID, and `recorded_at`, inserts once, and returns status `appended`.
5. A failed transaction consumes no visible offset. The next committed event remains continuous.
6. Reads are ordered by offset ascending and return immutable facts.

Idempotency is request replay protection. Content duplicate detection and merge approval remain separate domain workflows.

## SQLite P0 Boundary

B-02 must implement the interface with these storage constraints:

- one project-local ignored database; no global gbrain or PA database reuse;
- `events.offset INTEGER PRIMARY KEY` plus unique `event_id` and `idempotency_key`;
- a transaction that serializes check-or-insert and offset assignment;
- database triggers or equivalent migration controls that reject `UPDATE` and `DELETE` on events;
- WAL/busy-timeout configuration and explicit close behavior;
- no event payload in logs, error traces, or Git;
- export/import and projection rebuild from a fresh temporary database in tests.

The exact table layout is private to the adapter. Consumers may depend only on `EventLedger` and the event schema.

## PA Postgres P1 Boundary

**C-01 implementation amendment:** the Postgres candidate now implements the same four methods with a row-locked head, transaction, and uniqueness semantics. A Postgres sequence was deliberately not used because rolled-back sequence values would violate the P0 continuous-offset contract. The adapter and migration live in this isolated repository; no PA migration, credential, or production state was changed.

Migration remains a controlled handoff:

1. stop P0 appends;
2. export from offset 1 and verify every chain/byte checksum;
3. import into a temporary PA target and compare count, last offset, event IDs, and final checksum;
4. rebuild read models and run Gate B queries;
5. explicitly approve the adapter switch;
6. retain the SQLite file and JSONL as read-only recovery evidence until the rollback window closes.

No continuous SQLite/Postgres dual-write is claimed. A failed handoff leaves SQLite authoritative.

## Deterministic JSONL Contract

`exportEventJsonl` and `verifyEventJsonl` implement the reference algorithm:

1. Input order is preserved and must equal `startOffset, startOffset+1, ...`; the exporter never sorts away a gap.
2. Object keys are sorted recursively; arrays retain order; only finite JSON values are accepted.
3. Each line body is `{event, previous_checksum}`.
4. `checksum = sha256(canonical_json(line_body))`.
5. The emitted line is `{checksum, event, previous_checksum}` in canonical key order.
6. Non-empty JSONL ends with exactly a newline.
7. The manifest records from/to offsets, event count, incoming checksum, final head checksum, and SHA-256 of the exact JSONL bytes.
8. The next export must receive the previous manifest's `head_checksum`; a wrong starting checksum fails closed.

This supplies both per-line tamper evidence and exact-file verification. A checksum proves integrity, not authenticity; encrypted/authenticated backup and key custody belong to A-07's security runbook.

## Rejected Alternatives

| Alternative | Reason rejected for P0 |
|---|---|
| Write directly to PA Postgres now | Expands authority and credentials before Gate A/B; couples P0 correctness to another repository |
| Git-only event history | Commit ordering is not a transactional global offset and retries are not a unique-key transaction |
| gbrain tables as event truth | A-02/A-03 proved DB-only temporal/delete state does not survive projection rebuild |
| SQLite plus Postgres dual-write | Cannot honestly provide cross-database atomicity; creates ambiguous authority during failure |
| Unsigned ad hoc JSONL | Cannot detect line modification, reordering, gaps, or cross-file chain breaks |

## Consequences

- P0 can be implemented and destroyed locally without production mutation.
- SQLite is authoritative only until an explicitly verified PA handoff.
- Projection lag is measurable by comparing its source offset to ledger head.
- Event data remains sensitive data; checksum chaining does not authorize Git storage or cloud upload.
- Breaking the event envelope requires a new `event_version`; additive event types require schema, type, fixture, and adapter-contract changes in one commit.

## Verification

`tests/domain/event-ledger.test.ts` proves:

- both ADR fixtures validate and unknown envelope fields fail;
- TypeScript event types and JSON Schema enum cannot drift silently;
- duplicate idempotency keys return the first event without a second offset;
- unique appends receive continuous offsets and ordered reads;
- repeated export is byte-identical;
- offset gaps, content tampering, and a broken incoming checksum chain fail closed.

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. The current adapter test double demonstrates the contract, not SQLite durability. B-02 must run the same observable assertions against a newly created real SQLite database, then corrupt a copied export and rebuild from zero before claiming persistence.
