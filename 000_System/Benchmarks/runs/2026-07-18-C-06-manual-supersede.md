---
type: benchmark_run
status: reviewed
topic: OSBORN Brain manual supersede
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: manual supersede service, SQLite failure injection, append-only ledger, and temporal as-of tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Manual Supersede and Convergence Contract]]"
  - "[[OSBORN Brain - Timeline and Temporal Projection Contract]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#supersede"
curation_version: osborn-vault-curator-v0.3.1
---

# C-06 — Manual Supersede

## Result

**PASS.** Manual accept and reject write authoritative events. One accepted event closes the prior interval and opens the replacement within a single temporal database transaction. Markdown remains an independently checkpointed projection and is reported pending until its offset reaches the event.

## Verification

| Assertion | Observed | Result |
|---|---:|---|
| accept authority writes | 1 `supersede.accepted` event | PASS |
| close/open boundary | one predecessor before, one successor at boundary | PASS |
| temporal checkpoint | offset 2 after accept | PASS |
| initial Markdown checkpoint | missing/pending | truthful pending |
| later checkpoint retry | duplicate event, overall converged | PASS |
| exact idempotent retry | same event ID/offset, ledger remains 2 | PASS |
| changed retry | `idempotency_conflict`, ledger remains 2 | PASS |
| reject authority writes | 1 `supersede.rejected` event | PASS |
| reject interval effect | none | PASS |
| injected replacement failure | accepted ledger event, temporal remains offset 1 | PASS |
| partial close/open after failure | none; predecessor still open | PASS |
| targeted tests | 4/4 manual plus 2/2 base temporal | PASS |

## Transaction Audit

The failure canary created a SQLite trigger that aborts insertion of the replacement assertion. The rebuild transaction had already attempted to delete/replace rows, but SQLite rollback restored the prior open assertion and checkpoint exactly. A query against required offset 1 still returned the predecessor; a query against current ledger offset 2 returned stale with no assertion values.

This proves the precise guarantee: projection close/open is atomic inside one database, while the already-committed ledger event remains the recovery authority.

## Decision

C-06 is complete. C-07 may build a shadow-only supersede candidate/label harness. It must have no dependency on `acceptManualSupersede` and no route to Review Queue before its precision and queue-budget gate passes.

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. The service and failure trigger share authorship and run on one local SQLite implementation. The test proves transaction and checkpoint semantics, not reviewer decision quality, PA deployment, distributed workers, or Markdown rendering correctness for real supersedes.
