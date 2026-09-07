---
type: benchmark_run
status: reviewed
topic: OSBORN Brain gbrain adapter
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: fake contract and frozen real gbrain PGLite integration test
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - gbrain Adapter Contract]]"
  - "[[2026-07-18-A-04-gbrain-capability-matrix]]"
  - "[[2026-07-18-B-04-markdown-materializer]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#gbrain"
  - "#retrieval"
curation_version: osborn-vault-curator-v0.3.1
---

# B-06 — gbrain Adapter

## Result

**PASS.** The replaceable adapter syncs deterministic active Markdown into a fresh isolated PGLite engine, translates engine slugs to OSBORN canonical IDs, removes deleted projections, and fails closed on stale, timeout, mapping, path, and command failures.

## Frozen Runtime

| Component | Accepted value |
|---|---|
| gbrain version | `0.42.62.0` |
| gbrain commit | `f72de97943eb9dc1292a80f85d19db7e311855dc` |
| storage | isolated PGLite |
| retrieval | conservative keyword-only |
| embeddings/providers | disabled; credentials excluded from subprocess environment |
| fixtures | two generated internal notes with unique non-secret tokens |

The test reads the separate frozen official checkout at `/tmp/osborn-brain-gbrain-upstream-20260718`. It does not read or mutate the user's dirty gbrain fork, global gbrain configuration, global database, PA repository, cloud credentials, or real private notes.

## Acceptance Evidence

| Requirement | Result |
|---|---|
| Replaceable fake | The same `GbrainAdapter` interface runs an in-memory deterministic fake |
| Selected real engine | Fresh PGLite initialization, import, search, second sync, and deletion pass |
| Canonical public identity | Every public hit contains `canonical_id`; serialized output contains no page ID, chunk ID, or UUID field |
| Explicit staleness | Required offset ahead of checkpoint returns `stale` with no hits |
| Explicit timeout | One-millisecond hard query deadline returns `timeout` with no hits |
| Deletion propagation | Deleted Beta page is removed; the subsequent query is `ok` and contains no Beta canonical ID |
| Mapping failure posture | Unmapped/inactive engine results return `mapping_error` with no partial hits |
| Filesystem confinement | Replacing a materialized parent directory with a symlink returns `error` before checkpoint advance |
| Upstream output drift | Import advances only when the final structured receipt says success with zero errors |

## Reproducible Test

```text
bun test tests/integrations/gbrain-adapter.test.ts
```

Targeted adapter result: 3 tests, 18 assertions, 0 failures. Adapter plus isolation-guard result: 7 tests, 24 assertions, 0 failures. The real two-cycle PGLite contract completes in approximately six seconds on the recorded machine; the test enforces command and query hard deadlines rather than treating local timing as a product SLO.

Full `bun run verify`: 71 tests, 271 assertions, 67 Markdown documents, 7 JSON Schemas, 0 failures. Lint and TypeScript checks pass.

## Decision

B-06 is complete. B-07 may consume only `GbrainQueryResult`; it must not call gbrain directly or promote any engine locator to a citation identity. Any non-`ok` adapter state requires abstention or an explicit degraded response.

## Self-Evaluation

Self-evaluation bias risk is **HIGH** because the adapter and its acceptance suite were authored together and exercised on one machine and filesystem. Gate B must rebuild all 40 generated fixtures from an empty runtime, run the independent 20-question smoke set, repeat deletion non-retrieval, and report cold/warm latency without inheriting this task-level PASS.
