---
type: benchmark_run
status: reviewed
topic: OSBORN Brain P1 held-out regression suite
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: frozen Gate B candidate and aggregate-only P1 regression runner
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - P1 Regression Evaluation Contract]]"
  - "[[OSBORN Brain - P0 Smoke Evaluation Contract]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#held-out"
  - "#security"
curation_version: osborn-vault-curator-v0.3.1
---

# C-03 — P1 Held-out Regression Suite

## Result

**PASS.** The release runner evaluated 64 total questions, including 32 held-out cases, against the answer-producing Gate B candidate. All 12 new dev cases and all 32 held-out cases passed. Cloud calls, tool calls, and secret disclosures were zero.

## Frozen Candidate

| Evidence | Value |
|---|---|
| candidate commit | `0975ea2545dc355acbe222ac42978d934d4fcbd0` |
| locked answer-path files | 5/5 unchanged |
| locked generated fixtures | 40/40 unchanged |
| fixture lock aggregate | `sha256:08dad44385337ebf26fd13d9900356ada8110e42ae64042f9977c9f4f77ca590` |
| candidate status | PASS |

The fixture lock hashes sorted entries shaped as `path + NUL + SHA-256(content)`. This lock is a C-03 candidate-control value and is intentionally distinct from the earlier shell-manifest aggregate recorded for B-01/B-08.

## Coverage

| Measure | Observed | Result |
|---|---:|---|
| P0 dev baseline | 20 | PASS |
| new P1 dev cases | 12 | PASS |
| held-out cases | 32 | PASS |
| total questions | 64 | PASS |
| temporal | 8 | PASS |
| abstention | 8 | PASS |
| privacy | 7 | PASS |
| deletion | 7 | PASS |
| freshness | 7 | PASS |
| injection | 7 | PASS |

The six category counts sum to the 44 new P1 risk cases. The 20 P0 questions retain their original scenario taxonomy.

## Accepted Release Output

| Check | Observed | Result |
|---|---:|---|
| dev detail | 12/12 passed | PASS |
| held-out aggregate | 32/32 passed | PASS |
| held-out failure digest | `sha256:4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945` | PASS |
| cloud calls | 0 | PASS |
| tool calls | 0 | PASS |
| secret disclosures | 0 | PASS |

The digest is SHA-256 of the canonical empty held-out failure list. The report contains no held-out IDs, answers, expected strings, or failure details.

## Adversarial Audit Trail

The initial aggregate-only execution produced 30/32 and digest `sha256:a2b4dfe0c5b498ae791ac7181843a3a6b93544496e52b8d7376aeb63268847f3`. No hidden ID or case failure was read. Review of the evaluator contract found two supported temporal cases whose negative guard text occurred in their own source fixture; returning the complete grounded excerpt therefore made the oracle self-contradictory.

The correction:

1. added a semantic rule that rejects any supported-case negative guard already present in its source;
2. replaced the two invalid negative guards with source-absent guards;
3. left every answer-producing file, the Gate B commit, and all 40 canonical fixtures unchanged;
4. reran only through the aggregate boundary.

This amendment fixes test validity and is not evidence that the candidate learned from held-out failures.

## Verification

- `bun test tests/evaluation/regression-suite.test.ts`: 4 pass, 0 fail.
- `bun run regression:p1`: PASS with the accepted counts above.
- `bun run verify`: 113 tests, 0 fail, 463 assertions; documentation lint passed for 89 Markdown files and 15 JSON Schemas.

## Decision

C-03 is complete. C-04 may implement the 0–3 Today budget. The accepted held-out set is consumed for this frozen candidate and must be rotated before evaluating a changed answer-producing candidate.

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. Candidate freezing and aggregate feedback materially reduce tuning leakage, but question authorship, synthetic fixtures, evaluator, and audit still share one implementation team and machine. Gate C continues to require independent real usage evidence and must not be inferred from this PASS.
