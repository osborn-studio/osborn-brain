---
type: benchmark_run
status: reviewed
topic: OSBORN Brain PGLite lifecycle canary
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: isolated real-CLI canary against frozen official gbrain
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[2026-07-18-A-01-gbrain-upstream-freeze]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#pglite"
curation_version: osborn-vault-curator-v0.3.1
---

# A-02 — PGLite Lifecycle Canary

## Result

**PASS WITH GAPS.** The frozen official gbrain CLI completed the full isolated PGLite lifecycle without a hang. All 26 setup and lifecycle steps had hard timeouts and produced machine-readable evidence. Search and query both returned a grounded hit in under 0.6 seconds.

Machine evidence: `2026-07-18-A-02-pglite-lifecycle-canary.json`.

## Test Boundary

| Control | Value |
|---|---|
| gbrain | `0.42.62.0` at `f72de97943eb9dc1292a80f85d19db7e311855dc` |
| Engine | PGLite |
| Generated fixtures | 3 Markdown notes; no private data |
| `GBRAIN_HOME` | fresh `/tmp/osborn-brain-pglite-canary-<random>` parent; effective state under `.gbrain/` |
| Search mode | `conservative` |
| Cloud model keys | removed from child environment |
| Database URLs | removed from child environment |
| Cleanup | temporary source, database, and backup removed after run |

Production search-mode consent was not consumed: this was a disposable, keyless, keyword-only canary. The CLI independently auto-selected `conservative` because no OpenAI key was present; the harness then pinned that value explicitly.

## Lifecycle Evidence

| Operation | Result | Duration | Observation |
|---|---:|---:|---|
| Init and 118 migrations | PASS | 1.735 s | schema reached v123 |
| Import three notes | PASS | 0.604 s | no embedding calls |
| `put_page` | PASS | 0.594 s | fourth generated page written |
| Keyword search | PASS | 0.580 s | returned `alpha` |
| Hybrid query, no expansion | PASS | 0.570 s | returned the source sentence; no hang |
| Timeline add/read | PASS | 0.540/0.539 s | dated event round-tripped before rebuild |
| Rename compatibility | PASS WITH GAP | 0.600/0.547/0.577 s | put-new + soft-delete-old works for retrieval, but no native rename operation exists |
| Soft delete | PASS | 0.558 s | deleted page became unavailable to get/search |
| Empty-projection rebuild | PASS | 1.668 s | reinit completed and source reimport succeeded |
| Full doctor | PASS WITH WARNINGS | 0.730 s | exit 0; connection, pgvector, RLS, schema, integrity, JSONB, frontmatter, and source routing are OK |

The doctor health score was 55 and brain-check score was 80 because the canary intentionally has no embeddings and does not enable optional retrieval-reflex, takes, or pack-upgrade features. These warnings are expected in the keyless test profile; Gate A remains unpassed until its narrower required-check policy is encoded and all required checks are green.

## Adversarial Findings

1. **Rename is not a native gbrain page lifecycle operation.** `--tools-json` exposes get/put/delete/restore but no page rename or move. The compatibility path changes the gbrain row identity even when `canonical_id` in Markdown is stable. OSBORN must own identity and alias history above gbrain.
2. **Soft delete is a projection mutation, not a durable source deletion.** After an empty projection was rebuilt from unchanged source Markdown, the deleted `beta` page returned. OSBORN must materialize a tombstone or remove/quarantine the source before rebuilding.
3. **DB-only timeline writes are not rebuild-safe.** The manually added event disappeared after reinit/reimport. Authoritative temporal events must live in the OSBORN event ledger and materialize to a rebuildable source representation.

These findings validate ADR-002 and the canonical-registry tasks rather than invalidating PGLite itself. No timeout or PGLite lifecycle crash occurred, so A-03 should compare Docker Postgres before ADR-003 is resolved; there is no evidence yet for an automatic storage fallback.

## Non-Mutation Verification

After both runs:

- Global config SHA-256 remained `4881491385d879b2b4b453eb84973c34af56a383e8c240109981f172b09be0ec`.
- The protected dirty fork remained `M src/cli.ts` with binary diff SHA-256 `dd7d1363c3ade303d8b2447f009ff0a7fcea54dd14f7c4ca9e708a7b0fab753d`.
- No `.db`, `.sqlite`, or `.pglite` file remained in the project workspace.

## Verification Commands

- `bun test tests/canary/pglite.test.ts`: 4 pass, including a deliberately hung subprocess killed by its hard timeout and an evidence-redaction check.
- `bun run scripts/run-gbrain-pglite-canary.ts --upstream <frozen-clone>`: `pass_with_gaps`, 26/26 steps passed.

## Decision

A-02 is complete. Continue to A-03 using an isolated Docker Postgres project. A-05 and A-06 must explicitly close the three lifecycle gaps before Gate A can pass.

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. The harness and assertions were authored by the same agent that ran them. The evidence therefore records raw exit codes, wall times, timeout values, and negative behavior rather than assigning a quality score.
