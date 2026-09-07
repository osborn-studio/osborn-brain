---
type: gate_report
status: reviewed
topic: OSBORN Brain Gate A evidence report
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: machine Gate A runner plus A-01 through A-07 direct evidence
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[2026-07-18-A-01-gbrain-upstream-freeze]]"
  - "[[2026-07-18-A-02-pglite-lifecycle-canary]]"
  - "[[2026-07-18-A-03-docker-postgres-lifecycle-canary]]"
  - "[[2026-07-18-A-04-gbrain-capability-matrix]]"
  - "[[OSBORN Brain - Canonical Identity Lifecycle Contract]]"
  - "[[ADR-002 - Event Ledger and Deterministic Export]]"
  - "[[OSBORN Brain - Threat Model and Provider Policy]]"
tags:
  - "#osborn/brain"
  - "#gate"
  - "#benchmark"
curation_version: osborn-vault-curator-v0.3.1
---

# A-08 — Gate A Evidence Report

## Result

**PASS.** `bun run gate:a` completed with 45 tests passing, no lint/type/schema/document failures, and 14/14 machine gate assertions passing.

Accepted Gate A implementation commit: `874656356bea8ae807243679f0628762b77bf4fb`. The version manifest records this accepted baseline; later P0b commits advance the worktree without rewriting Gate A history.

This PASS authorizes only P0b development with generated, non-sensitive fixtures in the isolated environment. It does not authorize a production connector, real sensitive content, cloud credential, URL fetcher, UI, or PA production mutation.

## Machine Gate

The command runs the full project verification first and exits zero only when every Gate A assertion passes. The decision helper has explicit tests for all-pass, one-failure, and empty-check fail-closed behavior.

| Check | Result | Direct evidence |
|---|---:|---|
| `artifacts.complete` | PASS | All A-01 through A-07 Markdown/JSON/contract artifacts exist |
| `canary.pglite` | PASS | A-02 `pass_with_gaps`; 26/26 real-CLI steps passed with hard timeouts and cleanup |
| `canary.postgres` | PASS | A-03 `pass_with_gaps`; 35/35 real-CLI steps passed with hard timeouts and cleanup |
| `gbrain.doctor` | PASS | Both doctor runs exited 0; eight recorded core checks per engine were `ok` |
| `gbrain.query_timeout` | PASS | Search/query exited under hard timeout on both engines |
| `projection.delete_hidden` | PASS | Soft-deleted page was not retrievable before rebuild on either engine |
| `projection.rebuild` | PASS | Empty projections rebuilt from Markdown; known DB-only gaps match A-04 ownership controls |
| `contracts.identity_event_security` | PASS | A-05 identity, A-06 event/export, and A-07 security/provider contracts are executable and registered |
| `adr.states` | PASS | ADR-001 through ADR-005 have explicit accepted states |
| `manifest.pin` | PASS | Official gbrain commit/version, PGLite, and pinned Docker fallback digest match |
| `upstream.frozen_clean` | PASS | Fresh read-only Git/version check of frozen upstream clone |
| `global.config_unchanged` | PASS | Protected config SHA-256 unchanged; contents not read |
| `global.dirty_fork_unchanged` | PASS | Original one-file status and binary-diff SHA-256 unchanged |
| `source.attachment_unchanged` | PASS | Original v1.0 attachment SHA-256 unchanged |

## Checkpoint A

| Required assertion | Result | Evidence and boundary |
|---|---:|---|
| Doctor passes in isolation | PASS | A-02/A-03 core checks and machine gate |
| Search/query exits within timeout | PASS | Both real engines; no timed-out lifecycle step |
| Rename preserves canonical identity | PASS | A-05 tests preserve the injected `canonical_id`; gbrain rename is intentionally an adapter projection |
| Deleted content cannot be retrieved | PASS WITH NARROW CONTROL | gbrain hides the deleted page immediately; durable cross-rebuild deletion requires ledger tombstone + materializer source removal before Gate B |
| Empty projections can rebuild | PASS | Markdown-derived content rebuilt on both engines; upstream system-of-record test rebuilt derived rows byte-identically |
| Global gbrain state remains unchanged | PASS | Fresh config and dirty-fork hashes plus both canary assertions |

The qualified deletion row is not a waiver. Gate B must start from an empty runtime, delete a canonical fixture, rebuild all projections, and prove exact/semantic non-retrieval. Failure blocks release.

## ADR Register

| ADR | Accepted decision | Gate consequence |
|---|---|---|
| ADR-001 | vault-curator is the only automatic P0 source; decision sweeper is a 10-item manual sample | No second automatic source in P0b |
| ADR-002 | SQLite ledger + checksum-chain JSONL for P0; verified PA Postgres handoff in P1 | B-02 implements the real SQLite adapter against the frozen interface |
| ADR-003 | PGLite for P0; pinned Docker Postgres parity/fallback | No service dependency in normal P0 tests |
| ADR-004 | gbrain is a replaceable read projection; reuse tested capabilities only | No duplicate search/graph/timeline store |
| ADR-005 | Real sensitive sources no earlier than P2 | P0/P1 use generated security fixtures; restricted remains disabled |
| ADR-006 | Freeze Query API v1 after Gate B | Still provisional by design; observed P0 output must shape it |

## Accepted Narrow Fallbacks

| Upstream gap | Why P0b may continue | Mandatory closure and stop condition |
|---|---|---|
| No native page rename/move | A-05 owns stable public identity; gbrain is replaceable projection | B-03/B-04/B-06 translate current locators; any public gbrain ID fails Gate B |
| DB-only soft delete is lost after rebuild if source remains | A-06 makes lifecycle events authoritative; P0b exists to implement source materialization | B-02/B-04 must remove/tombstone source before reindex; any rebuilt hit fails Gate B |
| DB-only timeline event is lost after rebuild | Timeline is a derived index, not truth | Authoritative event must materialize before sync; missing recovery fails temporal work and blocks promotion |
| Provider policy is unit-tested but not yet wired to a provider client | No cloud key or sensitive source is needed for P0b | C-08 must count zero calls for blocked routes; any call blocks real sensitive data |

These fallbacks are narrow because they reduce authority and data sensitivity. They do not permit a second truth plane, dual-write claim, or hidden stale state.

## Test Evidence

`bun run gate:a` ran:

- 45 tests across 10 files, 156 assertions, 0 failures;
- strict TypeScript with no emit;
- Biome checks;
- YAML frontmatter, fence, task-ID, wikilink, and JSON Schema validation;
- 17 Markdown documents and 3 JSON Schemas;
- live read-only verification of the frozen upstream, global config hash, protected dirty fork, and original attachment.

The preceding A-07 run also recorded `bun audit`: no vulnerabilities found.

## Non-Mutation and Source Fidelity

| Protected item | Verified state |
|---|---|
| Original attachment | SHA-256 `d40a3baabd8889f792414f6116417ef87ca568516bd5025d4fa97ee94ff62c01` |
| Global gbrain config | SHA-256 `4881491385d879b2b4b453eb84973c34af56a383e8c240109981f172b09be0ec` |
| Protected dirty fork | `M src/cli.ts`; binary diff SHA-256 `dd7d1363c3ade303d8b2447f009ff0a7fcea54dd14f7c4ca9e708a7b0fab753d` |
| Frozen official clone | clean at `f72de97943eb9dc1292a80f85d19db7e311855dc`, version `0.42.62.0` |
| Production PA and Docker services | not mutated by Gate A |

## P0b Entry Conditions

P0b must preserve all of the following:

1. generated non-sensitive fixtures only;
2. B-02 ledger before a public capture path;
3. B-03 registry and B-04 materializer before the real gbrain/query adapter;
4. hard timeout and isolated `GBRAIN_HOME` on all real-engine calls;
5. explicit projection offset/freshness; stale is never green;
6. no sensitive source, production credential, external connector, URL fetch, UI, or PA deployment;
7. Gate B full rebuild plus citation/deletion/security negative checks.

## Decision

A-08 and P0a are complete. Begin B-01 through B-04 in dependency order; do not skip directly to query/UI work.

## Self-Evaluation

Self-evaluation bias risk is **HIGH** because the same implementation authored and ran the gate. The gate mitigates this with machine-readable real-CLI evidence, fail-closed decision tests, fresh external hashes, explicit gaps, and downstream stop conditions. Gate B must retest the integrated deletion/rebuild path rather than inheriting this PASS.
