---
type: evaluation_contract
status: reviewed
topic: OSBORN Brain shadow supersede labeling and promotion gate
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: v1.1 LLM promotion thresholds, synthetic label canary, schemas, and negative gate tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Manual Supersede and Convergence Contract]]"
  - "[[2026-07-18-C-07-shadow-supersede-harness]]"
tags:
  - "#osborn/brain"
  - "#supersede"
  - "#evaluation"
  - "#shadow"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — Shadow Supersede Promotion Contract

## Status

**Engineering contract accepted for C-07; production promotion remains HOLD.** `bun run shadow:supersede` loads a schema-valid label set, computes fixed promotion metrics, prints a schema-valid report, and returns nonzero only when the metric harness fails. The accepted canary uses 60 generated labels, so it can prove mechanics but cannot authorize Review Queue delivery.

## Isolation

The evaluator is a pure label/report function. It accepts no event ledger, manual supersede service, Review Queue client, network provider, or filesystem output target. Every report fixes:

```json
{
  "delivery": "shadow_only",
  "review_queue_writes": 0,
  "authority_writes": 0
}
```

Even `ELIGIBLE_FOR_REVIEW` means only that a later explicit product decision may expose candidates to Review. It is not an enqueue or apply instruction. Automatic apply remains impossible; the only authoritative write path is C-06's user-invoked service.

## Label Set

`config/shadow-supersede-label-set.schema.json` requires at least 50 unique labeled candidates. Every row declares:

- stable candidate ID and observation week;
- normal/high risk and bounded predicate;
- shadow prediction and reviewed label;
- label source `synthetic | manual`;
- evidence count, with at least one evidence item for every predicted supersede.

The source gate is strict: any synthetic label forces `HOLD`, even if every numeric metric passes. Mixed manual/synthetic evidence also holds.

## Fixed Promotion Thresholds

| Gate | Threshold |
|---|---:|
| labeled candidates | ≥50 |
| overall precision among predicted supersedes | ≥0.85 |
| high-risk precision | ≥0.95 |
| high-risk predicted positives | ≥10 |
| projected queue additions | ≤3 in every week |

Precision is `true_positive / predicted_positive`. High-risk precision is computed only inside high-risk predicted positives. A zero denominator returns zero, never a vacuous pass. Weekly queue budget counts shadow positive predictions by declared week and gates on the maximum.

## Decisions

The report separates two decisions:

- `engineering_status=PASS|FAIL` reflects numeric evaluator behavior;
- `promotion_decision=ELIGIBLE_FOR_REVIEW|HOLD` additionally requires every label to be manual.

Hold reasons are explicit and machine-bounded: manual labels required, overall precision below 0.85, high-risk evidence below 10, high-risk precision below 0.95, or weekly queue budget above 3.

## Canary

The generated 60-row canary spans ten synthetic weeks. It has 30 predicted positives, 28 true positives, 20/20 high-risk true positives, and exactly three predicted queue additions per week. It therefore passes the mathematical harness while remaining `HOLD` because manual labels are zero.

Negative tests alter labels or one weekly prediction in memory. Two high-risk false positives lower high-risk precision below the threshold; a fourth positive in one week violates queue budget. Both produce `HOLD` without any write.

## Rotation and Real Use

Real promotion requires a new versioned run with at least 50 genuinely manual labels. Synthetic canary rows cannot be relabeled in bulk and represented as human review. The evidence report must retain row source, metric counts, and HOLD/eligible decision. If a real set becomes eligible, a separate explicit task must integrate Review Queue delivery; this harness still will not enqueue automatically.

## Limitations

The canary does not call an LLM or estimate real supersede quality. It verifies label capacity, arithmetic, fail-closed thresholds, and isolation. Review burden and precision remain open in the Review Queue until real manual labels exist.
