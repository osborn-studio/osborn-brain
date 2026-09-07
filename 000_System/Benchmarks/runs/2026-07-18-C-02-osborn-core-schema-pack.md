---
type: benchmark_run
status: reviewed
topic: OSBORN Brain osborn-core-v1 Schema Pack
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: frozen gbrain 0.42.62.0 manifest validation, lint, runSyncCore canary, and rollback proof
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[ADR-007 - osborn-core-v1 Schema Pack]]"
  - "[[OSBORN Brain - osborn-core-v1 Schema Pack Contract]]"
  - "[[OSBORN Brain - Schema Pack Rollout and Rollback Runbook]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#schema-pack"
curation_version: osborn-vault-curator-v0.3.1
---

# C-02 — `osborn-core-v1` Schema Pack

## Result

**PASS for isolated generated-fixture-first use.** The standalone pack maps all eight OSBORN canonical types to the frozen gbrain mechanism, passes real manifest validation and file-plane lint, backfills only generated inputs, proves idempotency, and restores both config and data snapshot. No real Vault, global config, PA state, or sensitive source was mutated.

## Frozen Inputs

| Evidence | Value |
|---|---|
| gbrain commit | `f72de97943eb9dc1292a80f85d19db7e311855dc` |
| gbrain version | `0.42.62.0` |
| Schema Pack API | `gbrain-schema-pack-v1` |
| pack identity | `osborn-core-v1@1.0.0+25e1b3b9` |
| activation source | isolated home config |
| production mutation | false |
| cleanup | true |

## Verification

| Check | Observed | Result |
|---|---:|---|
| Decision checks | 13/13 | PASS |
| Manifest validate | valid, 8 types, 0 link verbs | PASS |
| File-plane lint | 0 errors, 0 warnings | PASS |
| Existing canonical fixtures | 40 | PASS |
| Generated company coverage probe | 1 | PASS |
| Core dry-run | 41 | PASS |
| Core apply | 41 | PASS |
| Idempotent second apply | 0 | PASS |
| Untyped after apply | 0 | PASS |
| Config rollback | `gbrain-base` | PASS |
| Data snapshot rollback | exact | PASS |
| Fixture/pack/global-config hashes | unchanged | PASS |

Applied type counts were company 1, daily 2, decision 10, evidence 5, person 6, source 2, thesis 5, and verbatim 10. The company row is a deterministic canary-only probe because the protected 40-note B-01 corpus has no company note.

## Adversarial Findings Resolved

1. The first real run attempted `type=NULL` from the frozen core comments and failed because v123 enforces `pages.type NOT NULL`. The compatible historical-untyped sentinel is the empty string already accepted by `runSyncCore`.
2. The second run showed every prefix dead through the CLI even though stored `source_path` values were correct. Source inspection and a direct engine query proved `src/commands/schema.ts::withConnectedEngine` omits PGLite `database_path`; the CLI opened an empty in-memory database.
3. The accepted runner records that frozen CLI defect, does not patch upstream, and invokes the same official `runSyncCore` with an explicit isolated PGLite engine.
4. Code review found the original 40 fixtures exercised only seven of eight prefixes. One generated company probe now makes every declared type pass a real backfill path without changing the B-01 corpus.
5. Code review separated pack-source, fixture-corpus, and global-config hash evidence and made failure reports compute whether production config changed instead of asserting safety unconditionally.

## Rollback Evidence

The frozen downgrade command returned `gbrain-base` and the subsequent active-pack inspection resolved `gbrain-base@1.0.0+8455f0fe`. The runner then restored the ordered pre-apply page-type snapshot and compared `id/source_path/type` exactly. This closes the frozen command's documented config-only limitation.

## Decision

C-02 is complete as an engineering contract. C-03 may proceed. Real Vault activation is not included: it remains blocked until the PGLite CLI connection defect is fixed in a newly frozen upstream commit or a separately approved named migration adapter passes the rollout runbook.

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. The pack, mapping tests, company probe, and canary share authorship, and the run uses one local PGLite host. It proves deterministic mechanics and rollback, not real-corpus taxonomy usefulness, alias quality, retrieval recall, or multi-user operations. C-03 held-out evaluation and later real rollout gates remain necessary.
