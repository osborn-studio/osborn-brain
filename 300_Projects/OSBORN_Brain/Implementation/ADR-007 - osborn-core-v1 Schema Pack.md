---
type: adr
status: accepted
topic: OSBORN Brain osborn-core-v1 Schema Pack
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: OSBORN Brain v1.1 section 2.6, frozen gbrain 0.42.62.0 source, and C-02 canary
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - osborn-core-v1 Schema Pack Contract]]"
  - "[[OSBORN Brain - Schema Pack Rollout and Rollback Runbook]]"
  - "[[2026-07-18-C-02-osborn-core-schema-pack]]"
tags:
  - "#osborn/brain"
  - "#architecture"
  - "#schema-pack"
curation_version: osborn-vault-curator-v0.3.1
---

# ADR-007 — `osborn-core-v1` Schema Pack

## Decision

**Accepted for generated-fixture-first P1 use; not activated on a real Vault.** OSBORN uses a standalone JSON gbrain Schema Pack named `osborn-core-v1`, version `1.0.0`, requiring the tested gbrain `0.42.62.0`. It declares exactly the eight product types and does not extend or borrow from a bundled pack.

The pack is intentionally minimal: no aliases, link types, frontmatter link mappings, calibration domains, or migration rules. Those mechanisms change query closure, graph semantics, or stored state and will be added only with an executable OSBORN contract and held-out evidence.

## Type Mapping

| OSBORN type | gbrain primitive | Prefix | Extractable | Expert routing | Reason |
|---|---|---|---:|---:|---|
| `source` | `media` | `sources/` | yes | no | Raw source material may feed fact extraction |
| `person` | `entity` | `people/` | no | yes | Compiled profile participates in expert lookup; no automatic re-extraction |
| `company` | `entity` | `companies/` | no | yes | Same controlled profile boundary as person |
| `thesis` | `concept` | `theses/` | yes | no | A thesis is a developed concept eligible for evidence extraction |
| `evidence` | `annotation` | `evidence/` | no | no | Evidence is already an atomic support record; recursive extraction is off |
| `decision` | `temporal` | `decisions/` | no | no | Decision state is time-bound and event-governed |
| `verbatim` | `media` | `verbatim/` | no | no | Exact quotes must not be silently transformed |
| `daily` | `temporal` | `daily/` | no | no | Daily context is time-scoped, not an expert or extraction source |

Primitive selection supplies gbrain defaults only. Query closure is not inferred from a shared primitive; the frozen manifest implementation explicitly makes aliases the closure mechanism. Empty aliases therefore keep all eight public types distinct.

## Why Standalone JSON

`extends: null` prevents bundled page types from widening the exact OSBORN enum. This follows the frozen gbrain `gbrain-base-v2` standalone-taxonomy precedent while avoiding its broader type set.

JSON is used because the frozen loader has a full JSON path and a deliberately limited YAML mini-parser. A pack is machine-authored configuration, not a prose surface; deterministic JSON also makes content hashing and code review unambiguous.

## Generated-First Rollout

The accepted canary materializes the existing 40 non-sensitive canonical fixtures into type-prefix paths and removes only the disposable copies' `type` field. One additional deterministic company probe closes the only missing type in the 40-note corpus. The real fixture files, pack source, and global gbrain config retain their hashes.

The resulting isolated PGLite run proves 41 dry-run candidates, 41 applied rows, zero rows on idempotent reapply, and the expected per-type counts. No real Vault, PA database, user global config, or sensitive source is included.

## Frozen Upstream Defect Boundary

At commit `f72de97943eb9dc1292a80f85d19db7e311855dc`, `src/commands/schema.ts` constructs the PGLite connection for DB-aware schema CLI verbs without copying `database_path`. The observed `gbrain schema sync --json` therefore connects to an empty in-memory PGLite database and reports zero candidates even though the configured file database has 41.

The canary does not patch the frozen checkout. It records the failing CLI observation, then calls the same official `src/core/schema-pack/sync.ts::runSyncCore` with an explicit isolated PGLite engine. Direct CLI schema DB verbs are prohibited on file-backed PGLite for this frozen commit. The restriction may be removed only after a fixed upstream commit passes the same canary.

## Rollback Decision

`gbrain schema downgrade --to gbrain-base` restores configuration only. Frozen source and command output explicitly state that custom page types are not automatically reverted. A valid rollback is therefore two-part:

1. restore the previous active-pack configuration;
2. restore and verify the pre-apply `pages.type` snapshot.

The canary proves both parts and an exact snapshot comparison. A config-only downgrade is not accepted as data rollback.

## Rejected Alternatives

| Alternative | Reason rejected |
|---|---|
| Extend `gbrain-base` or `gbrain-base-v2` | Widens the public type universe beyond the product's exact eight types |
| Add speculative aliases | Changes query closure without held-out retrieval evidence |
| Map canonical ID fields into gbrain frontmatter links now | OSBORN IDs are not yet proven equivalent to gbrain slugs |
| Activate against the real Vault | Violates generated-first rollout and expands mutation authority |
| Trust `schema downgrade` alone | Reverts config but leaves stored page types changed |
| Patch the frozen gbrain checkout | Breaks the tested dependency boundary and risks the user's dirty fork |

## Consequences

- C-02 is complete as an isolated engineering contract.
- C-03 may use the exact eight types when expanding held-out evaluation.
- Real Vault activation remains a separate named migration after upstream CLI repair or an approved explicit adapter.
- Alias, link, and extraction expansion require new fixtures, lint, rollback, and retrieval evidence.
- Self-evaluation bias remains **HIGH** because the pack and canary share authorship and use one local PGLite host.
