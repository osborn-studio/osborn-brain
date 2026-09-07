---
type: architecture_contract
status: reviewed
topic: OSBORN Brain canonical identity lifecycle
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: OSBORN Brain v1.1 section 2.5 and A-04 capability matrix
related:
  - "[[OSBORN Brain - 完整规格书 v1.1（对抗审计优化版）]]"
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[2026-07-18-A-04-gbrain-capability-matrix]]"
tags:
  - "#osborn/brain"
  - "#architecture"
  - "#identity"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — Canonical Identity Lifecycle Contract

## Status

**Accepted for A-05.** The executable reference is `src/domain/canonical-identity.ts`; `tests/domain/canonical-identity.test.ts` is the acceptance suite. This contract is storage-neutral and has no dependency on a gbrain database ID.

## Identity Form

`canonical_id` is an opaque PA-compatible identifier with this P0 wire form:

```text
cnt_<26-character Crockford ULID>
```

The prefix identifies the OSBORN namespace; the ULID payload supplies sortable uniqueness without encoding a path, title, type, or gbrain ID. The domain layer accepts an injected ID and does not silently issue one during restore, rename, move, merge, or split.

Paths and slugs are relative, mutable locators. Paths end in `.md`. Neither may be absolute, contain an empty/`.`/`..` segment, or become a public identity.

## Authoritative Object

| Field | Invariant |
|---|---|
| `canonicalId` | Globally unique in a registry; never numeric or path-derived |
| `objectType` | Stable lower-case contract token; changing type requires a later explicit event |
| `currentPath`, `currentSlug` | Required and unique for active objects; null for tombstones |
| `lifecycle` | A-05 supports `active` and `tombstone`; content maturity remains separate |
| `mergedInto` | Null except on a merge-loser tombstone |
| `derivedFrom` | Direct provenance IDs created by split; cannot contain self or a missing ID |
| `createdAt`, `updatedAt` | Parseable timestamps; transitions cannot move `updatedAt` backwards |

`archived` remains a content/read-model state in the v1.1 Markdown schema. It is not an identity-destroying transition and is intentionally outside the A-05 identity state machine.

## Lifecycle Semantics

| Operation | Preconditions | Result |
|---|---|---|
| create | New valid ID; unused path and slug | One active object; no aliases |
| rename | Object active; new slug unambiguous | Same ID and path; old slug becomes an open alias |
| move | Object active; new path unambiguous | Same ID and slug; old path becomes an open alias |
| merge | Distinct active survivor and loser; monotonic timestamp | Survivor stays active; loser becomes a locator-free tombstone with `mergedInto=survivor`; loser locators remain historical aliases |
| split | Source active; at least one entirely new branch | Source remains active; each branch receives an injected new ID and `derivedFrom=[source]` |
| delete | Object active | Same ID becomes a locator-free tombstone; old locators remain aliases; `mergedInto` stays null |
| restore | Deleted tombstone, not merge loser; supplied locators unambiguous | Same ID becomes active at supplied path/slug; no new ID is issued |

A merge loser cannot be restored through the ordinary restore transition. Reversing a merge changes more than deletion state and therefore requires a future explicit, auditable merge-reversal event.

## Resolution

1. A current active path/slug resolves directly to its canonical ID.
2. An open historical alias resolves to its recorded canonical ID.
3. A merge-loser ID follows `mergedInto` until it reaches the terminal survivor.
4. A deleted terminal ID remains identifiable as a tombstone, but later query/security layers must not return its deleted content.

Aliases point directly to canonical IDs rather than other aliases. This structurally prevents alias-to-alias cycles; the validator also walks every merge redirect and rejects any `alias_redirect_loop` before state is accepted.

## Registry Validator

Every public transition validates both its input and output. The validator rejects:

- duplicate canonical IDs, including duplicate active records;
- duplicate active paths or slugs;
- an open alias that conflicts with another active identity;
- multiple open aliases for one locator;
- missing alias, merge, or `derivedFrom` targets;
- active objects without locators or with a merge redirect;
- tombstones that retain current locators;
- self/missing derivation and merge redirect loops;
- invalid IDs, locators, object types, or regressing timestamps.

The functions return new arrays and objects. They do not mutate the supplied registry, write a database, touch Markdown, or call gbrain. B-02/B-03 now persist and rebuild this exact contract from authoritative events through `src/domain/canonical-events.ts` and `src/storage/sqlite-canonical-registry.ts`.

## Projection Boundary

| OSBORN field | gbrain projection |
|---|---|
| `canonical_id` | Adapter-owned mapping; never gbrain `page_id` |
| `currentPath` | Source Markdown path |
| `currentSlug` | Current gbrain slug |
| old locator alias | Adapter lookup and optional gbrain alias optimization |
| tombstone | Authoritative ledger/registry state plus gbrain projection deletion |
| `mergedInto`, `derivedFrom` | OSBORN registry provenance; optional derived Markdown metadata |

The mapping is one-way at the public boundary: a gbrain search hit must be resolved through the registry before it can become a citation.

## Verification

The seven-test acceptance suite covers all lifecycle operations and the required negative invariants:

- stable ID across rename and move, including old/new locator resolution;
- explicit survivor merge, loser tombstone, and multi-merge redirect resolution;
- split with new IDs and `derivedFrom` provenance;
- delete/restore using the same ID and rejection of silent merge-loser restore;
- rejection of duplicate IDs, locator collisions, numeric IDs, and redirect loops.

## Self-Evaluation

Self-evaluation bias risk is **HIGH** because the contract and suite were authored together. Gate A must replay the suite and include at least one deliberately corrupted registry fixture in its aggregated evidence.
