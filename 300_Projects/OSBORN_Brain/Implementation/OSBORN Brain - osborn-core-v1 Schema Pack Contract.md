---
type: architecture_contract
status: reviewed
topic: OSBORN Brain osborn-core-v1 Schema Pack
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: ADR-007, frozen gbrain manifest and lint implementations, and C-02 canary
related:
  - "[[ADR-007 - osborn-core-v1 Schema Pack]]"
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Schema Pack Rollout and Rollback Runbook]]"
  - "[[2026-07-18-C-02-osborn-core-schema-pack]]"
tags:
  - "#osborn/brain"
  - "#architecture"
  - "#schema-pack"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — `osborn-core-v1` Schema Pack Contract

## Status

**Accepted for isolated generated-fixture rollout.** The source of truth is `schema-packs/osborn-core-v1/pack.json`. The project contract cross-checks it against `config/canonical-note.schema.json`, so the Markdown type enum and gbrain pack cannot drift silently.

## Frozen Compatibility Envelope

| Component | Accepted value |
|---|---|
| gbrain source | commit `f72de97943eb9dc1292a80f85d19db7e311855dc` |
| gbrain version | `0.42.62.0` |
| Schema Pack API | `gbrain-schema-pack-v1` |
| Pack identity | `osborn-core-v1@1.0.0+25e1b3b9` |
| Pack inheritance | standalone, `extends: null`, no borrow |
| Public page types | exactly 8 |
| Takes kinds | `fact`, `take`, `bet`, `hunch` |
| Alias/link expansion | none |

Primary frozen implementation references are `src/core/schema-pack/manifest-v1.ts`, `loader.ts`, `lint-rules.ts`, `load-active.ts`, and `sync.ts` in that commit. `src/core/markdown.ts` defines first-match prefix inference; `src/commands/schema.ts` defines activation and downgrade behavior.

## Contract Invariants

- The pack name/version/API/minimum version are exact.
- The canonical schema enum and page-type names contain the same eight values.
- Every type has one relative slash-terminated prefix; duplicates, strict overlaps, absolute paths, and traversal are rejected.
- Type order and mapping are explicit and tested.
- `person` and `company` alone enable expert routing.
- `source` and `thesis` alone enable extraction.
- Aliases, link types, frontmatter links, enrichable types, and borrowed packs are empty.
- Fixture backfill input must carry the synthetic marker and `fixture://` provenance; absolute, backslash, and `..` paths fail closed.
- Planning a backfill is pure: original fixture bytes are unchanged.

## Backfill Semantics

The accepted canary uses two generated input classes:

1. 40 existing B-01 canonical fixtures, copied into their type prefixes with the copied top-level `type` field removed;
2. one deterministic company-only technical probe because B-01 contains no company note.

The isolated pre-apply database uses `type=''` to represent an untyped historical row. Frozen v123 declares `pages.type NOT NULL`, although `runSyncCore` probes both `NULL` and empty string. Using `NULL` is invalid and is retained as an adversarial finding, not hidden.

Expected applied counts are:

| Type | Count |
|---|---:|
| company | 1 |
| daily | 2 |
| decision | 10 |
| evidence | 5 |
| person | 6 |
| source | 2 |
| thesis | 5 |
| verbatim | 10 |
| **Total** | **41** |

Dry-run must report 41, first apply must report 41, second apply must report 0, and no row may remain untyped. A zero-result PGLite CLI run at the frozen commit is a known connection defect and is not acceptance evidence.

## Lint Contract

Frozen gbrain `schema validate` must accept the manifest. File-plane lint must return `ok=true`, zero errors, and zero warnings. The project additionally checks enum equality, prefix safety, exact flags, stable full SHA-256, and non-generated input rejection.

DB-aware lint is not claimed for real content. The generated canary has one row for every declared prefix, including the technical company probe; no real corpus coverage is inferred from that synthetic result.

## Rollback Contract

Before apply, capture the active-pack config and an ordered snapshot of `pages.id`, `source_path`, and `type`. On rollback:

1. execute an explicit config downgrade to the named previous pack;
2. verify the resolved active pack;
3. restore page types from the pre-apply snapshot;
4. compare the ordered snapshot byte-for-byte after stable serialization;
5. verify source fixture, pack source, and production config hashes.

Config downgrade without data restoration fails this contract.

## Safety Boundary

The canary may mutate only its `mkdtemp` source and PGLite projection under project `runtime/test-tmp`. It sets an isolated `GBRAIN_HOME`, uses generated content, cleans its run root, and compares the user's global gbrain config before/after. Real Vault activation, PA mutation, cloud credentials, aliases, and sensitive sources remain out of scope.
