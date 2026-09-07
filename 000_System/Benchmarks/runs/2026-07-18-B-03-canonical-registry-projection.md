---
type: benchmark_run
status: reviewed
topic: OSBORN Brain canonical registry SQLite projection
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: real SQLite event ledger and disposable registry databases
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Canonical Identity Lifecycle Contract]]"
  - "[[2026-07-18-B-02-sqlite-event-ledger]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#sqlite"
  - "#identity"
curation_version: osborn-vault-curator-v0.3.1
---

# B-03 — Canonical Registry Projection

## Result

**PASS.** Ordered lifecycle events from the real B-02 SQLite ledger now rebuild a separate disposable SQLite registry. The projection persists canonical objects, aliases, split provenance, tombstones, merge redirects, and an event-head checkpoint with a deterministic registry checksum.

The event ledger remains the authority. Registry tables are replaceable read models and have no write-back path to the ledger, Markdown sources, or gbrain.

## Lifecycle Event Contract

| Event | Aggregate identity | Payload transition |
|---|---|---|
| `canonical.created` | new canonical ID | object type, path, slug |
| `canonical.renamed` | existing canonical ID | new slug and optional asserted old slug |
| `canonical.moved` | existing canonical ID | new path and optional asserted old path |
| `canonical.merged` | survivor ID | explicit survivor and loser IDs |
| `canonical.split` | source ID | one or more entirely new branches |
| `canonical.deleted` | existing canonical ID | tombstone; optional reason is audit-only |
| `canonical.restored` | deleted canonical ID | replacement path and slug; same ID |

Subtype payloads are allow-listed. Required fields must be present, unknown fields fail closed, and the payload identity must equal the envelope `aggregate_id`. The transition timestamp always comes from the validated event envelope.

## SQLite Controls

| Control | Evidence |
|---|---|
| Active locator uniqueness | Partial unique indexes for active path and slug |
| Tombstone shape | CHECK requires null path/slug; active rows require both locators and no redirect |
| Alias uniqueness | One open alias per `(alias_type, alias_value)` |
| Referential integrity | Deferred foreign keys for aliases and merge targets |
| Redirect safety | Domain graph walk plus SQLite INSERT/UPDATE recursive-cycle triggers |
| Split provenance | Valid JSON array persisted as `derived_from_json` and parsed back as canonical IDs |
| Atomicity | Full projection replacement and checkpoint write use one `BEGIN IMMEDIATE` transaction |
| Corruption detection | Read-time domain validation and checkpoint checksum comparison |

All values are parameter-bound. Projection and ledger use separate database paths, so the read model can be destroyed without risking event authority.

## Rebuild Evidence

Eight ledger events exercised create, rename, move, create, split, delete, restore, and merge. The result preserved old path/slug aliases, restored a split child under its original ID, and resolved the merge loser to the survivor.

The registry database, WAL, and SHM sidecars were then deleted inside the disposable test directory. A new empty projection replayed the same ledger. Its checkpoint, registry value, tombstones, and SHA-256 checksum exactly matched the pre-delete projection.

## Failure Evidence

- A merge that attempted to reuse an inactive loser as the survivor failed before persistence.
- A raw SQLite update that would create a two-object redirect cycle failed at the trigger.
- A raw update that tried to attach a path to a tombstone failed its table constraint.
- An aggregate/payload identity mismatch failed closed.
- Every failed rebuild preserved the previously committed checkpoint and registry.

## Verification

- Targeted projection suites: 6 tests pass, including 4 against real temporary SQLite files.
- Full `bun run verify`: 58 tests, 0 failures, 206 assertions.
- Strict typecheck, Biome, Markdown, and four JSON Schemas pass.
- No runtime database, WAL, SHM, fixture mutation, or content body is committed.

## Decision

B-03 is complete. B-04 may consume only the validated registry plus accepted event/content inputs to produce deterministic Markdown. It must treat source fixtures as immutable and must never make a projection database authoritative.

## Self-Evaluation

Self-evaluation bias risk is **HIGH** because implementation and acceptance tests were produced together. Gate B must independently delete every disposable projection, rebuild ledger → registry → Markdown → query state, and compare the resulting checksums and smoke-answer citations.
