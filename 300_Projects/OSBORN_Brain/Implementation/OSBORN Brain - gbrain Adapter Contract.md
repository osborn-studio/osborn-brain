---
type: architecture_contract
status: reviewed
topic: OSBORN Brain gbrain projection adapter
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: frozen official gbrain 0.42.62.0 contract tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Markdown Materialization Contract]]"
  - "[[2026-07-18-A-04-gbrain-capability-matrix]]"
  - "[[2026-07-18-B-06-gbrain-adapter]]"
tags:
  - "#osborn/brain"
  - "#architecture"
  - "#gbrain"
  - "#retrieval"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — gbrain Adapter Contract

## Status

**Accepted for B-06.** `GbrainAdapter` is the replaceable boundary between authoritative OSBORN state and the disposable gbrain retrieval projection. The real implementation is `GbrainCliAdapter`; `FakeGbrainAdapter` implements the same interface for deterministic unit and service tests.

The selected engine is official gbrain `0.42.62.0` at commit `f72de97943eb9dc1292a80f85d19db7e311855dc`, read from the version manifest and verified before use. The adapter does not use the user's global checkout, configuration, or database.

## Boundary

```mermaid
flowchart LR
    R["Canonical Registry + event offset"] --> A["GbrainAdapter.sync"]
    M["Deterministic active Markdown + manifest"] --> A
    A --> I["Isolated PGLite projection"]
    Q["Query + required event offset"] --> S["GbrainAdapter.query"]
    I --> S
    S --> H["Canonical hits or explicit non-ok state"]
```

The Registry and materialization manifest are authoritative. gbrain slugs, page IDs, chunk IDs, and database rows are implementation details. The adapter may be replaced or rebuilt without changing a canonical identity.

## Sync Contract

`sync` accepts an absolute materialized Markdown root, a validated Registry, and its materialization manifest. It rejects a stale manifest unless its Registry checksum matches the supplied Registry and every active object has exactly one active manifest entry.

The real adapter then:

1. verifies the frozen gbrain version and commit;
2. mirrors only active, checksum-valid Markdown into an adapter-owned Git source;
3. rejects symbolic-link traversal, unsafe destinations, modified owned files, and invalid paths;
4. removes gbrain pages whose prior canonical mapping is no longer active;
5. imports with `--no-embed --fresh` into isolated PGLite;
6. atomically records the projection offset, Registry checksum, upstream version, and slug-to-canonical mapping.

The gbrain version prints a human discovery line before its JSON import receipt. Success is accepted only when the final non-empty stdout line parses as a JSON receipt with `status: success` and `errors: 0`.

| State | Meaning |
|---|---|
| `ok` | Active Markdown, gbrain, and checkpoint converged |
| `timeout` | A bounded subprocess exceeded its hard deadline |
| `error` | Validation, upstream verification, filesystem, command, or receipt failure |

## Query Contract

The query input contains text, a limit from 1 to 50, the caller's required event offset, and the current Registry. Freshness is checked before invoking gbrain.

| State | Hits | Meaning |
|---|---:|---|
| `ok` | allowed | Projection and Registry match; every hit translated successfully |
| `disconnected` | empty | No projection checkpoint exists |
| `stale` | empty | Offset/checksum is behind, or gbrain marks a row stale |
| `timeout` | empty | The query exceeded its hard deadline |
| `mapping_error` | empty | A gbrain result cannot resolve to one active canonical object |
| `error` | empty | Verification, command, parsing, or unexpected adapter failure |

An `ok` hit exposes only:

```json
{
  "canonical_id": "cnt_<ULID>",
  "path": "notes/example.md",
  "title": "Example",
  "excerpt": "bounded matching text",
  "score": 1,
  "source_event_offset": 42
}
```

No gbrain UUID, page ID, chunk ID, source ID, database locator, or raw command output is part of the public result. Duplicate chunks collapse to one canonical hit. A missing, deleted, redirected, or path-mismatched mapping fails closed with no hits.

## Isolation and Security

- The adapter home is an explicit absolute non-root path with permissions `0700` where created.
- Only a small environment allowlist reaches gbrain; provider API keys and database URLs are not inherited.
- Embedding is disabled and conservative keyword search is configured, so B-06 makes no model-provider call.
- Subprocess output is bounded and redacted by the shared hard-timeout runner.
- Raw sources are never passed to gbrain. Only B-04 materialized active Markdown enters the adapter-owned mirror.
- A content-free tombstone is never imported. Deletion first removes the old gbrain slug and then reimports the active source set.
- All non-`ok` query states return an empty hit list. B-07 must preserve this fail-closed rule.

## Recovery

The gbrain database, mirror, and adapter checkpoint are disposable read models. Recovery starts from the authoritative Registry plus materialization manifest and calls `sync` again. If a prior active mapping disappeared, the adapter explicitly deletes that gbrain page before advancing the checkpoint. The checkpoint advances only after a successful zero-error import receipt.

## Verification

The shared contract suite runs against both fake and real implementations. The real test uses an empty isolated PGLite home, two generated internal notes, two sync cycles, one canonical deletion, a forced stale offset, a one-millisecond hard timeout, and a materialized-parent symlink attack. It asserts canonical-only output and deletion non-retrieval.
