---
type: benchmark_run
status: reviewed
topic: OSBORN Brain timeline and temporal projection
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: append-only SQLite ledger, rebuildable temporal projection, and real CLI subprocess tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Timeline and Temporal Projection Contract]]"
  - "[[2026-07-18-A-04-gbrain-capability-matrix]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#timeline"
curation_version: osborn-vault-curator-v0.3.1
---

# C-05 — Timeline and Temporal Projection

## Result

**PASS.** A rebuildable SQLite projection now answers half-open as-of truth with canonical evidence, fails closed on checkpoint drift, and is exposed through `brain timeline` without duplicating gbrain search/graph/general timeline capabilities.

## Capability Decision

| Capability | Frozen gbrain | C-05 decision |
|---|---|---|
| timeline add/read/extraction | verified | retain as derived index |
| effective-date query filters | exposed | retain as retrieval aid |
| durable rebuild from OSBORN events | missing | add temporal projection |
| historical truth intervals | missing | add half-open assertions |
| transactional supersede lifecycle | missing | C-06, not claimed here |

## Verification

| Assertion | Observed | Result |
|---|---:|---|
| continuous-ledger rebuild | offsets 1–3 | PASS |
| projected assertions | 2 | PASS |
| predecessor interval | closes at 2026-07-16 | PASS |
| boundary query | successor only | PASS |
| evidence | event ID + canonical ID + Markdown line span | PASS |
| projection checksum | deterministic SHA-256 | PASS |
| ledger drift | required 2, projection 1 | stale, no assertion leakage |
| real CLI rebuild/query | exit 0, schema-valid supported | PASS |
| real CLI after append without rebuild | exit 1, schema-valid stale | PASS |
| targeted tests | 3/3 | PASS |

## Failure-Closed Controls

The projection rejects discontinuous ledger snapshots, invalid temporal payloads, subject/aggregate mismatch, unsafe evidence locations, invalid interval bounds, missing/double reversals, and overlaps for one subject/predicate. It computes the new model before entering the replacement transaction, so invalid source history cannot partially replace a valid read model.

## Decision

C-05 is complete. C-06 may add manual supersede as a single authoritative event and transactional close/open projection operation. Markdown and temporal convergence must remain checkpointed; no cross-database atomicity is inferred.

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. The two-version fixture and CLI test are synthetic and local. They prove interval mechanics, evidence shape, rebuild, and stale behavior; they do not establish temporal extraction quality, real-user query correctness, concurrent multi-process throughput, or Gate C's ≥90% temporal threshold on independent real questions.
