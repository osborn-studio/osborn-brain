---
type: benchmark_run
status: reviewed
topic: OSBORN Brain P0 smoke suite
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: empty-runtime frozen gbrain PGLite routing and full Query API runs
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - P0 Smoke Evaluation Contract]]"
  - "[[OSBORN Brain - Query API Draft Contract]]"
  - "[[2026-07-18-B-07-query-api-draft]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#retrieval"
  - "#citation"
curation_version: osborn-vault-curator-v0.3.1
---

# B-08 — P0 Smoke Suite

## Result

**PASS after one recorded systemic routing correction.** Twenty fixed generated questions run in routing and full modes from an empty isolated PGLite projection. The accepted run passed all 40 mode runs, found all 23 expected routing files, emitted citations for all 23 expected files, and correctly abstained on the one no-source sentinel.

## Fixed Evidence Inputs

| Input | Accepted value |
|---|---|
| corpus | 40 generated `internal + local_only` notes |
| corpus aggregate | `0cfeae33a4ccb911aa532c6adbaca33dcf579a27a031a297656f29ef2a79ebb1` |
| questions | 20; five per primary scenario |
| question YAML SHA-256 | `df7aeea074474e45aaddee38c4b9cf77bb50c0a82aadb9ec9d3c2070ff59411d` |
| mode runs | 40 (`routing` + `full` for every question) |
| generated projection offset | 56 canonical create/move/rename transitions |
| Registry checksum | `sha256:ac5a342d5a93a436b71bf3a730c986c73758d48fcf0e655197b8fdb8e763fcdc` |
| snapshot content commit | `c24b9c14661a8223c6f6f625674d0ca513e6ca6f` |

## First Real Run — FAIL

The first real run was retained as evidence rather than overwritten:

| Metric | Result |
|---|---:|
| passed mode runs | 12 / 40 |
| failed mode runs | 28 / 40 |
| routing expected files | 5 / 23 |
| routing Recall@k | 21.74% |
| citation expected files | 5 / 23 |
| full abstentions | 15 |
| latency median / p95 / max | 551.47 / 566.53 / 568.73 ms |

All failures were healthy empty results for longer natural questions; the five retrieved expected files resolved to valid citations. Frozen source inspection confirmed `websearch_to_tsquery` AND behavior on plain multi-word input while the B-06 local-only configuration disables embedding/model expansion.

## Correction

A deterministic, provider-free keyword planner was added to both routing and Query API paths. It removes a fixed stopword set, caps at 16 terms, neutralizes punctuation/operators, and joins multiple quoted terms with explicit `OR`. Three dedicated tests cover broadening, single-term abstention preservation, and operator neutralization.

No question, expected file, must-include, must-not-include, top-k, minimum evidence count, answer state, corpus fact, or unique marker changed after the failed run.

## Accepted Real Run — PASS

| Metric | Result |
|---|---:|
| passed mode runs | 40 / 40 |
| failed mode runs | 0 / 40 |
| routing expected files | 23 / 23 |
| routing Recall@k | 100% |
| citation expected files | 23 / 23 |
| citation file support rate | 100% |
| full abstentions | 1 / 20 |
| latency median / p95 / max | 559.62 / 572.56 / 573.58 ms |

The run used a newly allocated runtime on the project volume and the frozen official gbrain `0.42.62.0` commit. It initialized, materialized, synced, queried, and removed that runtime. The global gbrain checkout/config/database and PA repository were not used.

## Fixture Hygiene Finding

Before either retrieval baseline, B-04 rejected nine generated labels shaped as `token: value`. The safe fix changed only those labels to `marker: value`; unique values and all question facts remained unchanged. The initial and accepted corpus hashes are both retained in [[2026-07-18-B-01-generated-canonical-corpus]]. This is a documented pre-baseline fixture correction, not a retrieval-result adjustment.

## Verification

- Question/runner contracts: 2 tests.
- Deterministic planner: 3 tests.
- Existing corpus regression: 2 tests.
- Real reproduction: `bun run smoke:p0`; nonzero on any failed mode run.
- Full `bun run verify`: 81 tests, 310 assertions, 71 Markdown documents, 9 JSON Schemas, 0 failures. Lint and TypeScript checks pass.

## Decision

B-08 is complete. The observed response fields support continuing the Query API draft, but ADR-006 remains provisional until the full Gate B path includes Today, feedback, doctor/freshness, deletion rebuild, and final machine gate evidence.

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. The question author, planner implementer, and evaluator are the same, and the deterministic OR planner was added after observing first-run failures. Keeping the initial failure and unchanged question hash makes the correction auditable, but does not remove tuning risk. P1 must add at least 30 held-out questions authored before results, precision/error analysis for extra hits, independent citation-support labels, and adversarial temporal/privacy/deletion cases.
