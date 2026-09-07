---
type: benchmark_run
status: reviewed
topic: OSBORN Brain shadow supersede harness
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: needs_user_decision
source: 60 generated labels and shadow-only promotion evaluator
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Shadow Supersede Promotion Contract]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#shadow"
  - "#review/needs-review"
curation_version: osborn-vault-curator-v0.3.1
---

# C-07 — Shadow Supersede Harness

## Result

**ENGINEERING PASS; PROMOTION HOLD.** The harness supports and evaluates 60 candidates, covers overall/high-risk precision and weekly queue budget, and has no Review Queue or authority write surface. All 60 labels are synthetic, so the source gate correctly blocks promotion.

## Accepted Output

| Measure | Observed | Threshold | Result |
|---|---:|---:|---|
| labeled candidates | 60 | ≥50 | PASS |
| predicted positives | 30 | — | observed |
| true positives | 28 | — | observed |
| overall precision | 0.9333 | ≥0.85 | PASS |
| high-risk predicted positives | 20 | ≥10 | PASS |
| high-risk true positives | 20 | — | observed |
| high-risk precision | 1.0000 | ≥0.95 | PASS |
| maximum projected weekly additions | 3 | ≤3 | PASS |
| manual labels | 0 | all labels required | HOLD |
| synthetic labels | 60 | 0 for promotion | HOLD |
| Review Queue writes | 0 | 0 | PASS |
| authority writes | 0 | 0 | PASS |

`promotion_decision=HOLD` and `hold_reasons=[manual_labels_required]` are the only truthful production conclusion.

## Negative Gates

| Mutation | Observed | Result |
|---|---|---|
| two high-risk predicted positives relabeled false | high-risk precision 0.90 | HOLD |
| fourth predicted positive added to one week | weekly additions 4 | HOLD |
| label set truncated to 49 | evaluator rejects set | PASS |
| all rows marked manual in-memory with original metrics | eligible signal only; writes remain 0 | PASS |

## Verification

- `bun test tests/evaluation/shadow-supersede.test.ts`: 4 pass, 0 fail, 14 assertions.
- `bun run shadow:supersede`: engineering PASS, promotion HOLD, exit zero.
- Both label-set and report JSON Schemas compile under strict Ajv.

## Decision

C-07's engineering acceptance criteria are complete. No LLM supersede candidate may enter Review automatically. The Review Queue verification item remains open until at least 50 genuinely manual labels are collected and the same gate returns eligible. Even then, Review delivery requires a separately approved integration; apply remains manual C-06 only.

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. The synthetic distribution was designed to exercise known thresholds and therefore cannot estimate model precision. The valuable evidence is the fail-closed metric/source boundary and zero-write isolation, not the favorable synthetic precision.
