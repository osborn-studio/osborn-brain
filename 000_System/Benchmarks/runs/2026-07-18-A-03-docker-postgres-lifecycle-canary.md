---
type: benchmark_run
status: reviewed
topic: OSBORN Brain Docker Postgres lifecycle canary
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: isolated real-CLI canary against frozen official gbrain
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[2026-07-18-A-02-pglite-lifecycle-canary]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#postgres"
curation_version: osborn-vault-curator-v0.3.1
---

# A-03 — Docker Postgres Lifecycle Canary

## Result

**PASS WITH GAPS.** The frozen official gbrain CLI completed the same lifecycle against an isolated Postgres+pgvector container. All 35 setup, lifecycle, and cleanup steps had hard timeouts. Search and query returned the generated source in under 0.5 seconds, and no existing container was changed.

Machine evidence: `2026-07-18-A-03-docker-postgres-lifecycle-canary.json`.

## Isolation and Destruction Boundary

| Control | Verified value |
|---|---|
| Image | `pgvector/pgvector:pg16@sha256:1d533553fefe4f12e5d80c7b80622ba0c382abb5758856f52983d8789179f0fb` |
| Compose project | unique `osborn-brain-canary-<pid>-<uuid>` |
| Network | random port bound to `127.0.0.1` only |
| Storage | `/var/lib/postgresql/data` on container tmpfs; no named/bind volume |
| Generated fixtures | 3 Markdown notes; no private data |
| Search mode | `conservative`; cloud model keys absent |
| Cleanup | project containers and labeled volumes both empty after `down` |
| Existing Docker state | running container ID set identical before and after |

The tracked Compose contract rejects persistent volumes and requires the exact image digest, loopback-only random port, healthcheck, and tmpfs data path.

## Lifecycle Evidence

| Operation | Result | Duration | PGLite comparison |
|---|---:|---:|---:|
| First container start + healthy | PASS | 5.861 s | PGLite has no service startup |
| Init and 118 migrations | PASS | 0.769 s | PGLite 1.735 s |
| Import three notes | PASS | 0.568 s | PGLite 0.604 s |
| `put_page` | PASS | 0.542 s | PGLite 0.594 s |
| Keyword search | PASS | 0.493 s | PGLite 0.580 s |
| Hybrid query, no expansion | PASS | 0.478 s | PGLite 0.570 s |
| Timeline add/read | PASS | 0.434/0.436 s | PGLite 0.540/0.539 s |
| Rename compatibility | PASS WITH GAP | 0.540/0.452/0.486 s | same semantic gap |
| Soft delete | PASS | 0.458 s | same retrieval behavior |
| Destroy/start empty projection | PASS | 0.320/5.674 s | PGLite reinit 1.668 s |
| Full doctor | PASS WITH WARNINGS | 0.756 s | core checks green on both |
| Final cleanup | PASS | 0.301 s | no container/volume remains |

Full doctor exited 0. Connection, pgvector, RLS on 61/61 public tables, schema v123, integrity, JSONB, frontmatter, and source routing were all `ok`. The seven warnings are expected for a keyless three-note fixture with embeddings, takes, and optional pack/value work intentionally disabled.

## Engine-Parity Finding

Postgres reproduced all three A-02 gaps exactly:

1. No native page rename/move operation is exposed.
2. A DB-only soft delete is reversed when an unchanged source note is imported into an empty projection.
3. A DB-only timeline event does not return after an empty-projection rebuild.

Therefore, these are source-of-truth and lifecycle-semantics gaps above the storage engine. Switching to Postgres does not close them. A-05/A-06 must supply canonical identity, tombstones, and durable temporal events.

## ADR-003 Decision

**Accepted: use PGLite for P0; retain pinned Docker Postgres as the parity and fallback engine.**

Rationale:

- Neither engine hung or failed the tested lifecycle.
- Warm Postgres commands were roughly 0.05–0.11 seconds faster in this tiny run, but container cold start added about 5.7–5.9 seconds and a service dependency.
- P0 is single-user, generated-data-first, and below the documented PGLite scale boundary.
- The event ledger and canonical registry will own lifecycle correctness, so the three shared gbrain gaps do not justify a storage switch.
- Postgres remains required for JSONB parity, the future PA adapter, and production concurrency tests.

## Non-Mutation Verification

- Global gbrain config SHA-256 remained `4881491385d879b2b4b453eb84973c34af56a383e8c240109981f172b09be0ec`.
- The protected dirty fork remained `M src/cli.ts` with binary diff SHA-256 `dd7d1363c3ade303d8b2447f009ff0a7fcea54dd14f7c4ca9e708a7b0fab753d`.
- Existing Docker containers, including PA and OSedit services, were not stopped, recreated, or modified.

## Verification

- `bun test tests/canary/docker-postgres.test.ts`: 4 pass, including rejection of a second publicly exposed port.
- `bun run scripts/run-gbrain-docker-postgres-canary.ts --upstream <frozen-clone>`: `pass_with_gaps`, 35/35 steps passed, no timeouts.

## Decision

A-03 is complete. Continue to A-04 and combine the two canaries with direct source evidence into the capability matrix.

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. The report records exact digest, project boundary, timeouts, durations, exit codes, parity gaps, and cleanup proofs; it does not claim a performance winner from one tiny run.
