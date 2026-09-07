---
type: benchmark_run
status: reviewed
topic: OSBORN Brain Query API draft
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: deterministic query service and JSON Schema contract tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Query API Draft Contract]]"
  - "[[OSBORN Brain - gbrain Adapter Contract]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#query"
  - "#citation"
curation_version: osborn-vault-curator-v0.3.1
---

# B-07 — Query API Draft

## Result

**PASS.** The local extractive Query API returns schema-valid supported, partial, and abstained responses; every answer excerpt has an authorized canonical citation and exact deterministic Markdown line range. Stale, restricted, and deleted evidence fails closed without content leakage.

## Acceptance Evidence

| Requirement | Result |
|---|---|
| Unsupported answer | Empty retrieval returns `abstained`, empty answer/citations, and an actionable gap |
| Supported answer | Exact excerpt returns `supported` with canonical ID, current path, event/mention time, line anchor, and snapshot |
| Partial answer | One located citation with a declared minimum of two returns `partial` and an explicit incompleteness gap |
| Stale projection | Adapter `stale` returns abstention and no hit content |
| Forbidden response | Synthetic restricted and tombstoned matches are omitted; marker strings appear nowhere in serialized output |
| Citation locator | Excerpt must occur exactly in deterministic rendered Markdown before `Lstart-Lend` is emitted |
| Authorization | Canonical ID must be present in the explicit caller authorization set |
| Machine contract | All five response modes validate against `query-response-draft-v1` |
| Provider/tool isolation | Implementation has no model, provider, URL, connector, or tool call path |

## Verification

```text
bun test tests/query/query-service.test.ts
```

Targeted result: 5 tests, 21 assertions, 0 failures. Schema lint compiles 8 JSON Schemas under strict Ajv rules.

Full `bun run verify`: 76 tests, 292 assertions, 69 Markdown documents, 8 JSON Schemas, 0 failures. Lint and TypeScript checks pass.

## Decision

B-07 is complete as a draft. B-08 can now run 20 generated smoke questions through this boundary. ADR-006 remains provisional; Gate B, not this task report, decides the stable v1 fields from observed output.

### B-08 observation

The first 20-question real run exposed frozen PGLite's strict multi-word keyword behavior. B-07 now uses the tested deterministic OR planner described in [[OSBORN Brain - Query API Draft Contract]]. The question/expectation set was unchanged, and the pre-fix failure plus post-fix pass are retained in [[2026-07-18-B-08-p0-smoke-suite]].

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. The service is deliberately extractive and its test adapter is deterministic; it does not yet measure semantic recall, answer completeness, conflicts, temporal as-of correctness, or independent citation-support judgment. B-08 must use the fixed corpus and predeclared expected/must-not-include rules, and Gate B must include real PGLite queries from an empty projection.
