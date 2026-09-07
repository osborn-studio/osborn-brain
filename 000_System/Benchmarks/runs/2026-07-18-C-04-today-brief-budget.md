---
type: benchmark_run
status: reviewed
topic: OSBORN Brain P1 Today brief budget
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: deterministic P1 Today generator, JSON Schema, and generated security tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - P1 Today Brief Budget Contract]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#today"
curation_version: osborn-vault-curator-v0.3.1
---

# C-04 — 0–3 Today Brief Budget

## Result

**PASS.** The additive P1 Today generator emits zero through three schema-valid cards, selects at most one per forgotten/contradiction/gap category, never fills empty capacity, and records deterministic displacement when time-critical gaps or high-severity contradictions outrank forgotten.

## Verification Matrix

| Assertion | Observed | Result |
|---|---:|---|
| maximum total cards | 3 | PASS |
| maximum per category | 1 | PASS |
| accepted explicit budgets | 0, 1, 2, 3 | PASS |
| input-order variants | byte-stable card IDs/order | PASS |
| risk displacement | gap then contradiction before forgotten at budget 2 | PASS |
| displacement reasons | two fixed reason codes with selected card IDs | PASS |
| empty/no-filler cases | budget 0, no candidate, all filtered | PASS |
| privacy/lifecycle negatives | unauthorized, deleted, restricted filtered | PASS |
| qualification negatives | unverified contradiction and non-actionable gap filtered | PASS |
| targeted tests | 4/4 | PASS |

## Interface Decision

C-04 adds `generateTodayBrief` and `osborn-today-brief-v1`; it does not mutate the frozen P0 zero-or-one contract. This keeps Gate B evidence reproducible while giving P1 a distinct, versioned 0–3 interface.

The decision block makes omitted capacity auditable:

- `eligible` counts all policy-eligible candidates;
- `omitted_by_category_limit` records duplicate-category candidates;
- `omitted_by_budget` records category representatives outside the configured budget;
- `displacements` explains only the two authorized risk-before-forgotten cases.

## Security

The generator is local and provider-free. It consumes metadata rather than source bodies, applies canonical authorization/lifecycle/path checks, rejects restricted sources, keeps sensitive disabled by default, validates source-event provenance, and applies secret-like guards to title and source URL.

## Decision

C-04 is complete. C-05 may implement the temporal projection and `brain timeline`. No C-09 real-card or active-day evidence is claimed by these generated tests.

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. The priority tiers and fixtures share authorship, and no user has evaluated whether these three categories produce useful daily attention. The rule is deterministic and auditable, but Gate C remains blocked until the real 14-active-day / 20-card observation is complete.
