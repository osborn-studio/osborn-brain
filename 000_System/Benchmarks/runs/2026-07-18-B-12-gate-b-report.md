---
type: benchmark_run
status: reviewed
topic: OSBORN Brain Engineering Gate B
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: empty-runtime integrated Gate B machine report
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Engineering Gate B Contract]]"
  - "[[ADR-006 - Query API v1]]"
  - "[[2026-07-18-A-08-gate-a-report]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#recovery"
  - "#gate"
curation_version: osborn-vault-curator-v0.3.1
---

# B-12 — Engineering Gate B Report

## Result

**PASS for `gate_scope=p0_engineering`.** The accepted `bun run gate:b` execution began with empty project-local runtime state, exercised the full generated-data lifecycle, rebuilt all projections from the checksum JSONL authority, revalidated Gate A and the protected PA repository, and removed its runtime. All 11 blocking engineering checks passed with no failed check IDs.

This is not a longitudinal product-value claim. The same machine report preserves the real operating counters as pending: active-day canary 1/5 and maintenance observation 0/10. Gate C separately remains blocked by 14 real active days and 20 real cards.

## Accepted Run

| Field | Observed value |
|---|---|
| Content commit | `140bf2f1ec5176c42f7142f080b60dec95ce1fe9` |
| Runtime | started empty=`true`; cleaned=`true` |
| Capture | `captured`; offset 2; supported with 1 citation; 3.83 s |
| Generated corpus | 40 notes; 10 per primary scenario; initial offset 56 |
| Registry/materialization/rename | checksum match=`true`; byte match=`true`; stable identity=`true` |
| Smoke | 20 questions; 40 routing/full runs; 40 passed; 0 failed |
| Smoke quality | routing recall=1.0; citation file support=1.0; openability=1.0 |
| Smoke latency | first query 0.57 s; remaining median 0.56 s; total 25.83 s |
| Ten local full-mode queries | 10/10 citation-or-abstain; 9 supported; 1 abstained |
| Today/feedback | candidate; shown → opened → dismissed → undo; final state opened |
| Feedback authority | 4 events; 1 undo; history retained; Markdown unchanged; offset 60 |
| Recovery | 61 events exported/imported; rebuilt from empty; checksum/state match |
| Deletion proof | deleted query hits=0; marker absent from Markdown; survivor hits=1 |
| Doctor | green; ledger/projection offsets 61/61; fresh; 8/8 checks; 0 issues |

Latencies are rounded local observations and are not service-level guarantees.

## Blocking Checks

| Check | Result | Evidence |
|---|---|---|
| `runtime.empty_cleanup` | PASS | Fresh project-volume runtime was removed after the run |
| `capture.vertical_slice` | PASS | Capture → ledger → Markdown → frozen PGLite → Query API |
| `corpus.ledger_projection` | PASS | 40 fixtures, expected offsets/checksums/bytes, stable rename identity |
| `smoke.thresholds` | PASS | Fixed routing/full set met recall and citation thresholds |
| `queries.ten_real_local` | PASS | Every preselected query cited canonical evidence or abstained |
| `today.feedback_undo` | PASS | Undo restored opened state and retained append-only history |
| `recovery.empty_rebuild_delete` | PASS | Empty rebuild preserved state and deletion non-retrieval |
| `doctor.fresh_green` | PASS | Offsets matched and all mandatory engine checks were green |
| `repository.verify` | PASS | Lint, typecheck, 99 tests / 408 assertions, docs, and 13 Schemas passed |
| `gate_a.revalidated` | PASS | Frozen upstream and protected hashes revalidated after workload |
| `pa.read_only` | PASS | Protected PA repository remained clean |

## Failure-Recovery Evidence

The final documentation pass was not assumed. The first post-freeze candidate run correctly returned FAIL only because its new report target did not yet exist, causing four broken wikilinks in repository verification. The other ten integrated checks passed. After adding this report, the complete empty-runtime command was rerun; the accepted result above is the later 11/11 PASS. This preserves evidence that the gate fails closed on repository defects.

## ADR-006 Decision

The observed response required no field beyond answer, three-state answer status, canonical citations, gaps, snapshot, and trace ID. [[ADR-006 - Query API v1]] therefore freezes exactly that tested response. Contextual/conflicting inference, as-of semantics, held-out evaluation, synthesis, and sensitive/provider behavior remain explicit P1 work.

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. The corpus, implementation, evaluator, and report share authorship and one local machine. The run materially reduces fake-only and happy-path bias by using the real frozen PGLite engine twice, an empty authoritative recovery, a deletion negative, independent source/global hashes, and fail-closed repository verification. It still does not prove usefulness, multi-process durability, another OS, disk-failure recovery, or longitudinal maintenance cost.
