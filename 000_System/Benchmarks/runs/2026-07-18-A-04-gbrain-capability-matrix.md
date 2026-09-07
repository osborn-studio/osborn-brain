---
type: benchmark_run
status: reviewed
topic: OSBORN Brain gbrain capability matrix
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: frozen official gbrain source, isolated real-CLI canaries, and targeted upstream tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[2026-07-18-A-01-gbrain-upstream-freeze]]"
  - "[[2026-07-18-A-02-pglite-lifecycle-canary]]"
  - "[[2026-07-18-A-03-docker-postgres-lifecycle-canary]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#architecture"
curation_version: osborn-vault-curator-v0.3.1
---

# A-04 — gbrain Capability Matrix

## Decision

**PASS WITH REQUIRED ADAPTER GAPS.** The frozen gbrain release is suitable as a replaceable read projection for P0. It already supplies tested Markdown sync, retrieval, source scoping, graph, timeline indexing, soft-delete/restore controls, and health tooling. It does not supply OSBORN's authoritative identity, event, security/provider, freshness, or Query API semantics.

ADR-004 is therefore **accepted with a constrained-reuse boundary**:

- Reuse only capabilities proven below against the frozen commit.
- OSBORN owns canonical IDs, append-only lifecycle events, durable tombstones, sensitivity/provider policy, projection checkpoints, and citation-or-abstain response semantics.
- A new gbrain-adjacent module is permitted only after a contract test demonstrates that the frozen capability cannot satisfy the OSBORN invariant.

This is an ownership decision, not a fork request. The protected dirty gbrain checkout remains untouched.

## Evidence Registry

| ID | Evidence | Reproducible locator |
|---|---|---|
| G0 | Frozen official source | `github.com/garrytan/gbrain` commit `f72de97943eb9dc1292a80f85d19db7e311855dc`, reported version `0.42.62.0`; see [[2026-07-18-A-01-gbrain-upstream-freeze]] |
| G1 | Exposed operation inventory | Frozen CLI `tools --json`; SHA-256 `5ed00b460348f09c9781ec0bec158dc0d8e4f1cdfa924355eb18a8f65035263a` |
| G2 | Operation contracts | G0 `src/core/operations.ts`: source scope 450/519; page CRUD 669/770/1300/1333; search/query 1437/1496; graph 2108; timeline 2144/2192; salience/anomaly/contradiction 3305/3436/3512 |
| G3 | Engine and result contracts | G0 `docs/ENGINES.md:95` and `src/core/types.ts:674`; API is slug-based and `SearchResult` exposes ranked chunks plus engine-internal `page_id` |
| G4 | Sync/reinit implementation | G0 `src/commands/sync.ts:3638` and `src/commands/reinit-pglite.ts`; sync supports full import, while wipe/reinit is explicitly PGLite-specific |
| T1 | Targeted upstream PGLite E2E run | `bun test test/e2e/graph-quality.test.ts test/e2e/source-isolation-pglite.test.ts test/e2e/system-of-record-invariant.test.ts`: 27 pass, 0 fail, 81 assertions, 3.76 s; raw log SHA-256 `23d131b1aef1867474bdfa47823c805a5ca9e22b4bf976359666eff02b90a34c` |
| T2 | Cross-engine real-CLI lifecycle | [[2026-07-18-A-02-pglite-lifecycle-canary]] and [[2026-07-18-A-03-docker-postgres-lifecycle-canary]] |

The targeted run used a fresh temporary `GBRAIN_HOME`, no provider keys, and the clean G0 checkout. It passed 9 graph-quality tests, 14 source-isolation tests, and 4 system-of-record/privacy tests. No temporary home survived the run.

## Capability Matrix

| Capability | Frozen capability and evidence | Support level | OSBORN decision |
|---|---|---|---|
| Markdown sync/import | `sync_brain`, `put_page`, and CLI full sync exist (G1, G2, G4). Both real canaries imported three notes and returned them from search (T2). | supported | Reuse behind the projection adapter. Raw/canonical Markdown remains upstream truth. |
| Empty-projection rebuild | The system-of-record test rebuilt derived tables byte-identically from Markdown; derived rows carried `source_markdown_slug` (T1, G0 `test/e2e/system-of-record-invariant.test.ts:249`). Both storage canaries rebuilt searchable pages (T2). There is no engine-neutral public `rebuild` op; PGLite reinit is storage-specific (G1, G4). | supported for Markdown-derived state; missing for DB-only facts | Reuse sync/reinit orchestration, but rebuild OSBORN state from its event ledger before regenerating the gbrain projection. |
| Page create/read/update | `get_page` and `put_page` are public operations (G1, G2); both engines passed the lifecycle (T2). | supported | Reuse. Translate canonical identity to the current projection slug. |
| Rename/move | No public `rename_page` or `move_page` exists in G1. The slug-based engine contract makes slugs—not IDs—the portable API (G3). Put-new plus soft-delete-old worked in T2 but changed the engine page identity. | missing | A-05 owns stable canonical identity, aliases, and rename/move events. Never expose `page_id` as `canonical_id`. |
| Merge/split/alias lifecycle | Search has alias ranking signals in `SearchResult`, but G1 exposes no canonical merge/split lifecycle operation and no invariant for OSBORN alias history (G1, G3). | partial retrieval aid only | Implement in the canonical registry/event contract; use gbrain aliases only as a projection optimization. |
| Soft delete/restore/purge | `delete_page`, `restore_page`, and `purge_deleted_pages` exist (G1, G2); both canaries hid deleted pages. Re-importing unchanged source Markdown resurrected the content in an empty projection (T2). | supported as projection control; not an authoritative tombstone | Reuse for projection cleanup. OSBORN tombstones and deletion propagation remain authoritative. |
| Keyword/hybrid retrieval | `search` and `query` exist; both canaries exited normally under hard timeouts and returned the correct fixture (G1, G2, T2). | supported | Reuse with hard timeout, explicit stale state, and an adapter interface. |
| Query answer contract | `query` returns `SearchResult[]`. Results include slug/title/chunk text, `chunk_id`, `chunk_index`, `source_id`, score/evidence, and optional effective date, but no OSBORN canonical ID, stable source anchor, answer state, gaps, snapshot, or trace ID (G3). | missing above retrieval | B-07 composes results into the OSBORN Query API and enforces citation-or-abstain. |
| Citation substrate | Ranked chunks have enough fields to identify a projection result (G3), and source IDs are carried through. They do not establish a durable canonical citation across rename/rebuild. | partial | B-03/B-06 resolve current slug/chunk evidence through the canonical registry and content snapshot. |
| Source isolation | `sourceScopeOpts` and `resolveRequestedScope` are fail-closed for remote requested scopes and thread grants into read operations (G2). All 14 targeted keyword/vector/list/graph/AuthInfo isolation tests passed (T1). | supported transport/storage boundary | Reuse and preserve source scope in the adapter. A-07 still owns sensitivity and provider-egress policy, which source scoping does not replace. |
| Graph extraction and traversal | Add/remove/read/backlink/traverse operations exist (G1). All 9 graph tests passed, including auto-link reconciliation, path traversal, and backlink ranking (T1). | supported | Reuse; do not build a second graph store for P0. Canonical registry remains the identity resolver. |
| Timeline add/read/extraction | Timeline add/read operations exist (G1, G2); auto-timeline extraction and idempotency passed upstream tests (T1), and both canaries passed add/read (T2). A DB-only event disappeared after empty-projection rebuild (T2). | supported as derived index; not durable temporal truth | Reuse as a read projection. Materialize authoritative temporal events from the OSBORN ledger before sync. |
| As-of truth/supersede | `query` exposes effective-date range filters, but no tested historical truth snapshot or transactional supersede lifecycle appears in G1/T1/T2. | missing | Defer the additional temporal projection to C-05/C-06 after P0; do not infer as-of support from date filtering. |
| Salience | `get_recent_salience` and query-time salience controls are exposed (G1, G2), but were not product-calibrated by T1/T2. | exposed, not accepted for ranking policy | Defer tuning to real P1 feedback; consume only as an explainable input. |
| Anomaly detection | `find_anomalies` is exposed and calls the engine detector (G1, G2); no OSBORN acceptance fixture was run. | exposed, unvalidated | Defer until a scenario and labeled baseline justify it. |
| Contradictions | `find_contradictions` is exposed, but it reads the latest stored eval report and explicitly does not run a probe; an empty brain instructs the caller to run `gbrain eval suspected-contradictions` (G2). | report exposure only | Defer probe/evaluation integration to P1; never present an absent report as “no contradictions.” |
| Privacy stripping | The upstream test proved private fact bytes were absent from search chunks and untrusted `get_page` stripped private rows (T1). | supported for tested facts-fence path | Retain as defense in depth. A-07/C-08 must still test every OSBORN sensitivity/provider combination and all deletion layers. |
| Engine portability | Both PGLite and pinned Docker Postgres completed the same real lifecycle and showed the same semantic gaps (T2). | supported for tested operations | Keep ADR-003: PGLite P0, Docker Postgres parity/fallback. Do not add a third storage abstraction. |
| Health/integrity | Full doctor exited 0 on both canaries; schema, integrity, source routing, and engine checks passed with expected keyless-fixture warnings (T2). | supported | Reuse doctor and wrap it with OSBORN event/projection freshness in B-11. |

## Required Gaps

These are OSBORN-owned contracts, not reasons to fork gbrain:

1. **Canonical identity lifecycle:** stable UUID, rename/move, merge/split, alias history, tombstone invariants, and loop rejection (A-05/B-03).
2. **Authoritative event plane:** append-only idempotent events, continuous export offsets/checksums, durable deletion and temporal materialization (A-06/B-02/B-04).
3. **Security/provider policy:** sensitivity-to-provider fail-closed matrix, prompt-injection/SSRF boundaries, egress audit, redaction, and deletion propagation (A-07/C-08).
4. **Projection adapter:** canonical-ID translation, hard timeouts, source scope, replaceable fake/real engines, and explicit stale/failure states (B-06).
5. **OSBORN Query API:** answer state, canonical citations with stable anchors, gaps, snapshot, trace ID, and abstention (B-07).
6. **Freshness contract:** content commit, event offset, projection offset, and non-green stale reporting (B-11).

## Deferred Gaps

- Historical as-of/supersede projection and temporal evaluation until C-05/C-06.
- Contradiction probe generation, anomaly baselines, and salience tuning until labeled P1 evidence exists.
- Embedding/reranker provider selection; P0 remains keyless-compatible and does not require these for correctness.
- Multi-source federation, multimodal retrieval, schema packs, extra connectors, multi-device Postgres, and UI work until their documented gates trigger.

## Unnecessary Duplication

- A second keyword/vector search engine, graph store, or timeline index.
- A custom page CRUD protocol or a fork that exposes engine database IDs publicly.
- Another generic storage abstraction beyond the narrow gbrain adapter and ADR-002 ledger adapter.
- A separate rebuild algorithm for derived gbrain rows; deterministic source/event materialization followed by tested sync is the recovery path.

## Non-Mutation Verification

- G0 remained clean at the frozen commit after source inspection and the targeted tests.
- Global gbrain config SHA-256 remained `4881491385d879b2b4b453eb84973c34af56a383e8c240109981f172b09be0ec`.
- The protected dirty fork remained `M src/cli.ts` with binary diff SHA-256 `dd7d1363c3ade303d8b2447f009ff0a7fcea54dd14f7c4ca9e708a7b0fab753d`.
- No production PA state, existing Docker container, credential, or sensitive note was used.

## Completion

A-04 is complete. A-05 must now make the canonical lifecycle executable as domain tests; it must not depend on gbrain numeric IDs.

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. The matrix labels tested behavior, source-only exposure, and missing product semantics separately. It does not promote an operation merely because its name exists, and it does not generalize the targeted privacy tests into a full provider-policy claim.
