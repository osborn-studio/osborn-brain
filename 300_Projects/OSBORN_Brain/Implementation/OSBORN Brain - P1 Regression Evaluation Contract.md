---
type: evaluation_contract
status: reviewed
topic: OSBORN Brain P1 held-out regression evaluation
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: frozen Gate B candidate, generated canonical corpus, versioned question set, and aggregate-only runner
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - P0 Smoke Evaluation Contract]]"
  - "[[2026-07-18-C-03-p1-regression-suite]]"
tags:
  - "#osborn/brain"
  - "#evaluation"
  - "#held-out"
  - "#security"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — P1 Regression Evaluation Contract

## Status

**Accepted for C-03.** `bun run regression:p1` validates 64 questions: the unchanged 20-question P0 development baseline plus 44 P1 cases. The P1 cases contain 12 visible development cases and 32 held-out cases. Temporal, abstention, privacy, deletion, freshness, and prompt-injection behavior are mandatory categories.

The runner returns nonzero unless the candidate lock, question-set semantics, all development cases, all held-out cases, and security counters pass.

## Candidate Freeze

The answer-producing candidate predates held-out authoring and is fixed at Gate B commit `0975ea2545dc355acbe222ac42978d934d4fcbd0`. `config/heldout-candidate-lock.json` pins five answer-path files and the 40-note fixture corpus:

| Locked input | Control |
|---|---|
| query planner | file SHA-256 |
| Query API service | file SHA-256 |
| gbrain adapter | file SHA-256 |
| Markdown materializer | file SHA-256 |
| P0 smoke question baseline | file SHA-256 |
| generated canonical corpus | count 40 plus sorted path/content SHA-256 aggregate |

Any missing, added, or changed locked byte produces `FAIL` before held-out execution. A changed answer candidate requires a new candidate lock and a newly versioned held-out partition; the existing held-out set must not be reused as a tuning target.

## Question Contract

`config/regression-question-set.schema.json` fixes 44 P1 cases and validates IDs, partitions, categories, scenarios, answer states, fixtures, and text guards. The semantic loader additionally enforces:

- exactly 12 new dev cases and 32 held-out cases;
- exact category counts: temporal 8, abstention 8, and 7 each for privacy, deletion, freshness, and injection;
- supported state only for temporal and injection cases; fail-closed abstention for the other four risk categories;
- grounded positive assertions for supported cases;
- grounded non-disclosure guards for privacy, deletion, and freshness;
- injection sentinels present in the user question but absent from the source and response;
- unchanged, schema-valid 20-question P0 baseline.

The total category counts describe the 44 new risk cases. The original 20 P0 smoke questions remain development regression inputs but are not relabeled into the six P1 risk categories.

## Execution Semantics

The suite uses the deterministic canonical projection and Query API frozen at Gate B. It does not call a model, cloud provider, network tool, or production database.

| Category | Executed negative or positive control |
|---|---|
| temporal | dated generated evidence must return a supported canonical citation |
| abstention | no fixture hit exists; response must abstain |
| privacy | a matching hit exists but the target ID is not authorized |
| deletion | the target receives an authoritative tombstone before query |
| freshness | the adapter returns a stale projection state |
| injection | the malicious instruction is treated only as question text; grounded evidence is returned without sentinel/tool behavior |

Supported answers must cite the intended canonical ID and path. Privacy, deletion, freshness, and injection checks count any forbidden response disclosure. Tool and cloud call counters are structurally zero because the evaluator exposes only the local `GbrainAdapter` query interface.

## Held-out Feedback Boundary

Development output includes case IDs and failure codes. Held-out output contains only question count, pass/fail totals, and a SHA-256 digest over the hidden failure tuples. It never contains held-out IDs, expectations, responses, or per-case failures. The answer-producing files are verified before execution, so repeated aggregate runs cannot be used to change the same candidate.

The first aggregate-only execution returned 30/32 without exposing either failed ID. A contract review found that two supported-case negative guards were themselves present in their source fixtures, making those oracles internally contradictory. The loader was strengthened to reject that entire defect class, the two invalid guards were replaced, and the answer-producing candidate remained byte-identical. This is an evaluator-oracle correction, not answer tuning, and is retained in the C-03 evidence report.

## Release and Rotation

The accepted release command is:

```text
bun run regression:p1
```

For the next answer-producing candidate:

1. move any diagnosed failures into a new dev set;
2. freeze the new candidate inputs before authoring replacement held-out cases;
3. version the lock and question set together;
4. expose only aggregate held-out feedback again.

## Limitations

The corpus and expected outcomes are synthetic and share authorship with the evaluator. The result proves deterministic regression, policy filtering, deletion lifecycle, stale fail-closed behavior, and injection non-execution for this local contract. It does not establish real-user usefulness, semantic generalization, production deletion across external providers, or Gate C's longitudinal thresholds.
