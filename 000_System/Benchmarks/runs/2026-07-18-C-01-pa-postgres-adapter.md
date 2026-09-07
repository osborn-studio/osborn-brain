---
type: benchmark_run
status: reviewed
topic: OSBORN Brain PA Postgres event adapter
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: protected PA read-only audit, model contract tests, and disposable real Postgres canary
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - PA Postgres Event Adapter Contract]]"
  - "[[ADR-002 - Event Ledger and Deterministic Export]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#postgres"
  - "#event-ledger"
curation_version: osborn-vault-curator-v0.3.1
---

# C-01 — PA Postgres Event Adapter

## Result

**PASS for the isolated adapter contract.** The Postgres adapter implements the unchanged P0 four-method ledger, explicit recovery import, additive migration, and checked rollback. A real pinned Postgres 16 container on tmpfs passed 4 tests and 21 assertions; the runner then found no residual labeled container, network, or volume. PA and production were not mutated.

## Protected PA Audit

| Evidence | Observed value |
|---|---|
| PA commit | `97db51d355c59b06a827799064abdc0fe0d73272` |
| PA status before/after | clean / clean |
| `AGENTS.md` SHA-256 | `d664d474437d2af24326f54b951b34434c3190f8927d786f6460d8273e216d16` |
| activity repository SHA-256 | `76334852c0b8f902a8447b2025e8d40093ef37e9ec00d1ae1198089bd5ff4f85` |
| migration 0017 SHA-256 | `1e1d291d63c615bf7d120a3974887fb5cf02247ce05228ada275709d3b59a3cd` |

The audit found PA's existing `activity_events` useful for product timelines but semantically insufficient as OSBORN authority. No PA file was edited to force the two contracts together.

## Verification

| Layer | Result |
|---|---|
| Model contract | 3 tests / 12 assertions pass against a transactional state fake |
| Real Postgres canary | 4 tests / 21 assertions pass |
| Postgres image/storage | pinned digest; random loopback port; tmpfs; cleanup proven |
| Concurrency | two same-key appends produce one `appended`, one `duplicate`, head 1 |
| Immutability | direct UPDATE and DELETE rejected by database triggers |
| Recovery/migration | helper migration idempotent; confirmation-gated rollback; both SQL files execute |
| Failure safety | event-ID collision rolls back head and returns only generic `storage_error` |
| Full repository | 102 tests / 420 assertions; 83 Markdown files; 13 JSON Schemas; all pass |

The final accepted canary reported `production_mutated=false` and `runtime_cleaned=true`. Local test duration was below one second after container readiness and is not an SLO.

## Adversarial Findings Resolved

1. Initial PostgreSQL migration failed because unquoted `offset` is a PostgreSQL keyword; all column references are now quoted and both migration paths run.
2. Initial Bun interpolation of `JSON.stringify(event)` created JSONB strings rather than objects; the parameterized object is now stored as JSONB and validated after read.
3. The test framework's promise matcher stalled on Bun SQL failed queries; the canary now awaits rejection explicitly and asserts state afterward.
4. Code review found raw constraint errors could expose row detail; storage failures are now generic and a collision regression proves head rollback and redaction.
5. Code review found cleanup trusted only an exit code; the runner now checks Docker container, network, and volume labels for zero residue.

## Decision

C-01 is complete as an implementation and non-production parity canary. C-02 may proceed. Applying the migration to PA/Supabase, introducing real credentials, choosing tenant/RLS ownership, or switching authority requires a separate approved operation and is intentionally not claimed here.

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. Tests cover one Bun/Postgres/Docker stack on one host. They do not cover production Supabase policy, backup encryption, failover, cross-region latency, or operational rollback under load. Those are explicit deployment gates, not silently waived C-01 criteria.
