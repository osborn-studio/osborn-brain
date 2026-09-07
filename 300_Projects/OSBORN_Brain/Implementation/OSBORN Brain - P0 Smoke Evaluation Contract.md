---
type: evaluation_contract
status: reviewed
topic: OSBORN Brain P0 smoke evaluation
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: fixed generated corpus, question YAML, and empty-projection real PGLite runner
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Query API Draft Contract]]"
  - "[[2026-07-18-B-01-generated-canonical-corpus]]"
  - "[[2026-07-18-B-08-p0-smoke-suite]]"
tags:
  - "#osborn/brain"
  - "#evaluation"
  - "#retrieval"
  - "#benchmark"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — P0 Smoke Evaluation Contract

## Status

**Accepted for B-08.** The executable question set is `fixtures/smoke/p0-questions.yaml`, validated by `config/smoke-question-set.schema.json` and `loadSmokeQuestionSet`. The runner is `runP0SmokeSuite`; `bun run smoke:p0` creates a fresh ignored runtime, materializes the frozen fixture corpus, initializes isolated PGLite, executes both modes, prints JSON, returns nonzero on any failed mode run, and removes the runtime.

Accepted inputs:

| Input | SHA-256 |
|---|---|
| 40-note fixture corpus aggregate | `0cfeae33a4ccb911aa532c6adbaca33dcf579a27a031a297656f29ef2a79ebb1` |
| 20-question YAML | `df7aeea074474e45aaddee38c4b9cf77bb50c0a82aadb9ec9d3c2070ff59411d` |

The hashes were fixed before the accepted real-engine run. Any later path, byte, expectation, or question change invalidates the baseline and requires a new versioned report.

## Question Design

There are exactly five questions for each primary scenario:

| Scenario | Questions | Coverage |
|---|---:|---|
| person/meeting | 5 | standard, temporal, rename, same-title separation, explicit gap |
| investment | 5 | thesis/falsifier, temporal evidence, rename, same-title separation, evidence gap |
| project decisions | 5 | one no-source abstention, temporal scope, rename, same-title separation, owner gap |
| verbatim writing | 5 | exact quote, temporal quote, rename, same-title separation, attribution gap |

Every question declares `expected_files`, `must_include`, `must_not_include`, answer state, top-k, minimum evidence, priority, and the ordered modes `[routing, full]`. The loader rejects:

- any count other than 20 or scenario count other than five;
- duplicate IDs, missing/cross-scenario expected paths, or invalid limits;
- a must-include string absent from the expected fixture bytes;
- a must-not-include string already present anywhere in the corpus;
- non-abstained questions without expected files or abstention questions with expected files;
- a set without at least one explicit no-source abstention.

## Deterministic Query Planning

The first real run exposed that frozen gbrain PGLite uses `websearch_to_tsquery`, so plain multi-word questions behave like strict AND queries when embeddings and model expansion are disabled. OSBORN now applies a provider-free deterministic plan before both routing and full modes:

1. NFKC normalize and tokenize letters/numbers plus internal `_`/`-`;
2. remove a fixed question/connector stopword set and duplicates;
3. retain at most 16 terms;
4. preserve a single term unchanged;
5. otherwise emit quoted terms joined by explicit `OR`.

Punctuation and user-supplied websearch operators are not forwarded as operators. This is a query-routing correction, not an expectation change; the accepted files and guards remained byte-identical between failed and passing real runs.

## Modes and Scoring

### Routing

Routing evaluates the canonical adapter result directly. A run passes only when retrieval is `ok`, every expected path appears in top-k, every must-include string appears in hit title/excerpt text, every must-not string is absent, and an abstention question has no hits.

### Full

Full replays the same retrieval result through `OsbornQueryService`. A run passes only when answer state matches, every expected path has a canonical citation, must guards pass over answer/gaps and serialized output, and retrieval itself remained `ok`.

Unexpected extra hits are not automatically failures in P0; negative guards and evidence limits constrain harmful output. Gate B may add precision thresholds after observing the complete report.

## Report

Every mode run records:

- question/scenario/priority/mode and pass/fail;
- retrieval state, answer state, and abstention;
- canonical top-k paths/IDs/scores;
- canonical citation paths/IDs/line anchors;
- measured latency and stable failure codes.

The summary reports question/mode counts, pass/fail, full-mode abstentions, routing expected-file Recall@k, citation file support rate, and median/p95/max latency. It never records credentials, raw sources outside the generated corpus, subprocess output, or gbrain internal IDs.

## Reproduction

```text
OSBORN_GBRAIN_UPSTREAM=/absolute/frozen/gbrain bun run smoke:p0
```

If the variable is omitted, the recorded local freeze path is used. The script requires an exact 40-character Git commit for the snapshot, uses a fresh project-volume runtime, keeps provider credentials out through the B-06 adapter, and deletes the disposable runtime in `finally`.

## Limitations

The 20 questions are authored against the generated corpus, not held out. Passing them proves deterministic integration and catches regressions; it does not estimate real-world semantic quality. P1 requires at least 30 held-out questions, independent citation-support judgment, temporal/as-of cases, injection/deletion/provider negatives, and no expectation tuning after results are seen.
