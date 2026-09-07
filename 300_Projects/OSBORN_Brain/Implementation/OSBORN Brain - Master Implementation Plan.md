---
type: project_doc
status: reviewed
topic: OSBORN Brain implementation plan
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-19
confidence: high
review_state: approved
source: OSBORN Brain v1.1 specification and Review Queue
related:
  - "[[OSBORN Brain - 完整规格书 v1.1（对抗审计优化版）]]"
  - "[[Review_Queue]]"
tags:
  - "#osborn/brain"
  - "#architecture"
  - "#workflow"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — Master Implementation Plan

## Overview

This plan converts every executable item in the v1.1 technical/product specification and Review Queue into small, dependency-ordered tasks. Work proceeds vertically: first prove an isolated knowledge lifecycle, then add one capture path, one query path, one Today candidate, and one feedback event. P1–P3 remain gated by real evidence.

## Scope Rules

1. Existing strategy, audit, and source attachments are never overwritten.
2. The dirty global gbrain checkout and unrelated global brain database are never modified.
3. P0 uses only generated non-sensitive fixtures.
4. Production PA and cloud credentials are not required for P0; adapters must be contract-testable locally.
5. P2/P3 condition-triggered items are complete when the trigger is evaluated and either implemented or explicitly rejected with evidence.
6. Longitudinal gates are not simulated or backdated.

## Provisional ADR Defaults

These defaults follow the recommendations already written in the v1.1 specification and are reversible:

| ADR | Decision | State | Reason |
|---|---|---|---|
| ADR-001 | vault-curator is the first and only automatic P0 source; decision sweeper remains a 10-item manual sample | accepted at A-08 | Lowest privacy/parsing risk and already governed by the audit-only curator contract |
| ADR-002 | SQLite event ledger + deterministic checksum-chained JSONL for P0; PA Postgres adapter in P1 | accepted at A-06 | One append-only interface preserves isolated delivery and an explicit verified authority handoff |
| ADR-003 | PGLite for P0; pinned Docker Postgres remains the parity/fallback engine | accepted at A-03 | Both engines completed the lifecycle without hangs and exposed identical projection gaps; PGLite avoids a service dependency |
| ADR-004 | Treat gbrain as a replaceable read projection; reuse tested capabilities and build only evidenced OSBORN contracts | accepted at A-04 | Capability matrix separates proven reuse, required adapters, deferred work, and unnecessary duplication |
| ADR-005 | Real sensitive sources no earlier than P2; P1 uses only synthetic security canaries | accepted at A-07 | Deletion, provider-call, injection, backup, and source-isolation gates must pass first |
| ADR-006 | Freeze the observed Query API response as v1 | accepted at B-12 | Gate B validated supported/partial/abstained responses, canonical citations, snapshot, gaps, and trace without requiring speculative fields |

## Dependency Graph

```mermaid
flowchart TD
    F[Foundation] --> G[gbrain and storage canaries]
    F --> I[Identity contracts]
    F --> S[Security contracts]
    G --> A[Gate A]
    I --> A
    S --> A
    A --> E[Event ledger + registry]
    E --> M[Materialization]
    M --> C[Capture]
    M --> Q[Query adapter]
    C --> V[P0 vertical slice]
    Q --> V
    V --> T[Today + feedback]
    T --> B[Gate B]
    B --> P1[P1 temporal/eval/value loop]
    P1 --> C1[Gate C]
    C1 --> P2[P2 conditional integrations]
    C1 --> P3[P3 conditional Cockpit]
```

# Phase F — Reproducible Foundation

## Task F-01: Initialize repository and ignore runtime state

**Description:** Make the workspace a versioned Markdown/code repository without committing databases, credentials, generated embeddings, or temporary gbrain homes.

**Acceptance criteria:**

- [x] Git repository exists on an intentional default branch.
- [x] `.gitignore` excludes secrets, `.env*`, databases, gbrain runtime state, coverage, dependencies, and OS artifacts.
- [x] Existing documents remain byte-for-byte preserved.

**Verification:**

- [x] `git status --short` shows only intentional project files.
- [x] A secret/database fixture is ignored by `git check-ignore`.

**Dependencies:** None  
**Files likely touched:** `.gitignore`, `.gitattributes`  
**Estimated scope:** S

## Task F-02: Scaffold Bun TypeScript project

**Description:** Add the smallest testable CLI/library foundation for domain contracts and adapters.

**Acceptance criteria:**

- [x] `package.json` pins the runtime contract and provides `test`, `lint`, `typecheck`, and `verify` scripts.
- [x] TypeScript configuration is strict.
- [x] A smoke test runs without external services.

**Verification:**

- [x] `bun install --frozen-lockfile` succeeds after lock creation.
- [x] `bun run verify` succeeds.

**Dependencies:** F-01  
**Files likely touched:** `package.json`, `tsconfig.json`, `src/index.ts`, `tests/smoke.test.ts`  
**Estimated scope:** M

## Task F-03: Add version manifest contract

**Description:** Record exact project, gbrain, schema, storage, embedding, reranker, Bun, and container identifiers without secrets.

**Acceptance criteria:**

- [x] A JSON schema validates the manifest.
- [x] Unknown values are explicit rather than invented.
- [x] A command prints a redacted manifest.

**Verification:**

- [x] Valid fixture passes and secret-bearing fixture fails.

**Dependencies:** F-02  
**Files likely touched:** `config/version-manifest.schema.json`, `config/version-manifest.json`, `src/config/version-manifest.ts`, test  
**Estimated scope:** M

## Task F-04: Add documentation and contract lint

**Description:** Verify YAML frontmatter, Markdown fences, task IDs, broken local wikilinks, and public JSON schemas.

**Acceptance criteria:**

- [x] All curated Markdown frontmatter parses.
- [x] Existing intentional code examples do not create false broken-link failures.
- [x] `bun run verify` includes document checks.

**Verification:**

- [x] Add one failing fixture for each lint class and prove detection.

**Dependencies:** F-02  
**Files likely touched:** `scripts/lint-docs.ts`, `tests/docs-lint.test.ts`, `package.json`  
**Estimated scope:** M

## Checkpoint F

- [x] Foundation tests pass.
- [x] Worktree contains no runtime database or credential.
- [x] Documents remain source-faithful.

# Phase P0a — Capability and Risk Probes

## Task A-01: Freeze isolated gbrain source

**Description:** Pin the official upstream as a project-local Git submodule, record its full commit, and never upgrade the dirty global fork.

**Acceptance criteria:**

- [x] Full upstream commit and reported version are recorded.
- [x] `GBRAIN_HOME` points to a project-local ignored or temporary directory during tests.
- [x] No command writes to `~/.gbrain` or the dirty global checkout.
- [x] Fresh-clone bootstrap verifies the official URL, exact commit/version, clean state, and frozen dependency lock.

**Verification:**

- [x] Before/after checksums of global config and dirty checkout status are unchanged.

**Evidence:** [[2026-07-18-A-01-gbrain-upstream-freeze]] and [[2026-07-19-P1-gbrain-reproducibility]]

**Dependencies:** F-03  
**Files likely touched:** manifest and canary scripts  
**Estimated scope:** S

## Task A-02: Run PGLite lifecycle canary

**Description:** Test init, put/import, search/query timeout, timeline, rename, delete, rebuild, and doctor against three generated notes.

**Acceptance criteria:**

- [x] Every command has a hard timeout and machine-readable evidence.
- [x] Query exits normally; any hang is an automatic failure.
- [x] Delete and rebuild behavior is captured.

**Verification:**

- [x] `bun test tests/canary/pglite.test.ts` passes and the real CLI run produces a documented `PASS_WITH_GAPS` decision.

**Evidence:** [[2026-07-18-A-02-pglite-lifecycle-canary]]

**Dependencies:** A-01  
**Files likely touched:** canary fixture, runner, test, evidence report  
**Estimated scope:** M

## Task A-03: Run Docker Postgres fallback canary

**Description:** Prove the same lifecycle against an isolated container without persistent production data.

**Acceptance criteria:**

- [x] Container uses an explicit image digest/version and unique project name.
- [x] Test data can be destroyed without touching user databases.
- [x] Results are comparable to PGLite.

**Verification:**

- [x] Container health, lifecycle tests, and cleanup verification pass.

**Evidence:** [[2026-07-18-A-03-docker-postgres-lifecycle-canary]]

**Dependencies:** A-01  
**Files likely touched:** `compose.canary.yml`, runner, test, evidence report  
**Estimated scope:** M

## Task A-04: Produce gbrain capability matrix

**Description:** Test sync, identity, citations, timeline, graph, contradiction/salience exposure, source isolation, and rebuild against the frozen commit.

**Acceptance criteria:**

- [x] Every “supported/missing” statement cites a command, source file, or test result.
- [x] Gaps are separated into required, deferred, and unnecessary.
- [x] ADR-004 is resolved.

**Verification:**

- [x] Matrix references all evidence artifacts and contains no web-only assumptions.

**Evidence:** [[2026-07-18-A-04-gbrain-capability-matrix]]

**Dependencies:** A-02, A-03  
**Files likely touched:** capability matrix and ADR-004  
**Estimated scope:** S

## Task A-05: Define canonical identity lifecycle contract

**Description:** Specify and test create, rename, move, merge, split, delete, restore, alias history, and tombstone invariants independent of gbrain IDs.

**Acceptance criteria:**

- [x] Public `canonical_id` is stable across rename/move.
- [x] Merge/split/delete/restore semantics are unambiguous.
- [x] Alias loops and duplicate active IDs are rejected.

**Verification:**

- [x] Domain contract tests cover every lifecycle operation.

**Evidence:** [[OSBORN Brain - Canonical Identity Lifecycle Contract]]

**Dependencies:** F-02  
**Files likely touched:** domain types, identity contract, fixtures, tests  
**Estimated scope:** M

## Task A-06: Define event ledger ADR and export contract

**Description:** Resolve ADR-002 with an adapter interface, SQLite P0 implementation boundary, and deterministic JSONL export/checksum rules.

**Acceptance criteria:**

- [x] Events are append-only and idempotency keys are unique.
- [x] Export offsets are continuous and checksummed.
- [x] A future PA Postgres adapter can implement the same interface.

**Verification:**

- [x] ADR examples validate against the event schema.

**Evidence:** [[ADR-002 - Event Ledger and Deterministic Export]]

**Dependencies:** F-03, A-05  
**Files likely touched:** ADR, event schema, adapter interface, tests  
**Estimated scope:** M

## Task A-07: Threat model and provider policy contract

**Description:** Define trust boundaries for capture, URL fetch, Markdown, provider calls, logs, embeddings, backup, and deletion.

**Acceptance criteria:**

- [x] Public/internal/sensitive/restricted policies are fail-closed.
- [x] Prompt-injection and SSRF abuse cases are explicit.
- [x] Sensitive sources remain disabled before their gate.

**Verification:**

- [x] Policy matrix tests cover every sensitivity/provider combination.

**Evidence:** [[OSBORN Brain - Threat Model and Provider Policy]]

**Dependencies:** F-02  
**Files likely touched:** threat model, policy schema, policy tests  
**Estimated scope:** M

## Task A-08: Gate A evidence report

**Description:** Aggregate the canaries, capability matrix, identity tests, event ADR, and threat model into a pass/fail report.

**Acceptance criteria:**

- [x] Every Gate A assertion has direct evidence.
- [x] Failed assertions block P0b or have an approved narrow fallback.
- [x] ADR-001 through ADR-005 have explicit states.

**Verification:**

- [x] `bun run gate:a` returns zero only for PASS.

**Evidence:** [[2026-07-18-A-08-gate-a-report]]

**Dependencies:** A-04, A-05, A-06, A-07  
**Files likely touched:** gate runner and Gate A report  
**Estimated scope:** M

## Checkpoint A — Gate A

- [x] Doctor passes in the isolated environment.
- [x] Search/query exits within timeout.
- [x] Rename preserves canonical identity.
- [x] Deleted projection content cannot be retrieved; durable source/tombstone propagation is a mandatory Gate B control.
- [x] Empty projections can rebuild.
- [x] Global gbrain state remains unchanged.

# Phase P0b — Minimum Vertical Slice

## Task B-01: Create 40 non-sensitive canonical fixtures

**Description:** Add ten generated examples each for person/meeting prep, investment thesis/evidence, project decisions, and verbatim writing material.

**Acceptance criteria:**

- [x] No fixture contains real private data.
- [x] Every fixture has valid canonical frontmatter and provenance.
- [x] Fixtures include rename, duplicate-candidate, gap, and temporal cases.

**Verification:**

- [x] Schema and source-fidelity lint passes for all 40.

**Evidence:** [[2026-07-18-B-01-generated-canonical-corpus]]

**Dependencies:** Gate A  
**Files likely touched:** fixture files and manifest, split into batches ≤5 files per task  
**Estimated scope:** multiple S batches

## Task B-02: Implement SQLite event ledger

**Description:** Persist append-only events, unique idempotency keys, offsets, and deterministic exports.

**Acceptance criteria:**

- [x] Duplicate idempotency requests return the original event.
- [x] Existing events cannot be updated or deleted through the public API or database mutation triggers.
- [x] Export/import round-trip preserves checksums and offsets.

**Verification:**

- [x] Unit and generated replay/property tests pass.

**Evidence:** [[2026-07-18-B-02-sqlite-event-ledger]]

**Dependencies:** A-06  
**Files likely touched:** ledger module, migration, exporter, tests  
**Estimated scope:** M

## Task B-03: Implement canonical registry

**Description:** Materialize identity lifecycle events into the registry and alias tables.

**Acceptance criteria:**

- [x] All A-05 lifecycle invariants pass against SQLite.
- [x] Registry projection is rebuildable from events.
- [x] Tombstones and redirect/alias cycles are enforced.

**Verification:**

- [x] Rebuild checksum matches the pre-delete projection.

**Evidence:** [[2026-07-18-B-03-canonical-registry-projection]]

**Dependencies:** B-02  
**Files likely touched:** registry projection, migration, tests  
**Estimated scope:** M

## Task B-04: Implement Markdown materializer

**Description:** Convert accepted canonical events into deterministic Markdown without modifying raw sources.

**Acceptance criteria:**

- [x] Same accepted state produces byte-identical output.
- [x] Existing raw/source files are never overwritten.
- [x] Rename/merge/delete produce the documented path/tombstone result.

**Verification:**

- [x] Golden file, schema, idempotency, secret-scan, and path-confinement tests pass.

**Evidence:** [[2026-07-18-B-04-markdown-materializer]] and [[OSBORN Brain - Markdown Materialization Contract]]

**Dependencies:** B-03  
**Files likely touched:** materializer, template, tests  
**Estimated scope:** M

## Task B-05: Implement one-step capture CLI

**Description:** Deliver `brain capture` for non-sensitive text with one command and a stable idempotency key.

**Acceptance criteria:**

- [x] Median scripted invocation is under 15 seconds.
- [x] Duplicate capture is idempotent.
- [x] Sensitivity defaults to `internal`, never `public`.

**Verification:**

- [x] CLI integration tests cover valid, duplicate, empty, restricted, and secret-like input.

**Evidence:** [[2026-07-18-B-05-one-step-capture-cli]] and [[OSBORN Brain - Capture CLI Contract]]

**Dependencies:** B-02, B-04  
**Files likely touched:** CLI command, validation, tests  
**Estimated scope:** M

## Task B-06: Implement gbrain adapter

**Description:** Sync/query the isolated gbrain environment while translating slugs/internal IDs into OSBORN canonical IDs.

**Acceptance criteria:**

- [x] No public result exposes a gbrain internal UUID as canonical identity.
- [x] Timeouts and stale projection states are explicit.
- [x] Adapter can be replaced with a fake in tests.

**Verification:**

- [x] Contract tests pass against fake and selected real engine.

**Evidence:** [[2026-07-18-B-06-gbrain-adapter]] and [[OSBORN Brain - gbrain Adapter Contract]]

**Dependencies:** A-04, B-04  
**Files likely touched:** adapter interface, gbrain adapter, fake, tests  
**Estimated scope:** M

## Task B-07: Implement OSBORN Query API draft

**Description:** Return answer state, citations, gaps, snapshot, and trace ID with citation-or-abstain discipline.

**Acceptance criteria:**

- [x] Unsupported answers abstain.
- [x] Citations resolve to canonical IDs and source anchors.
- [x] Restricted/deleted content cannot appear in output.

**Verification:**

- [x] Contract tests cover supported, partial, abstained, stale, and forbidden responses.

**Evidence:** [[2026-07-18-B-07-query-api-draft]] and [[OSBORN Brain - Query API Draft Contract]]

**Dependencies:** B-03, B-06, A-07  
**Files likely touched:** query service, schema, tests  
**Estimated scope:** M

## Task B-08: Create 20 P0 smoke questions and runner

**Description:** Build five questions for each primary scenario with expected files, must-include, must-not-include, and routing/full modes.

**Acceptance criteria:**

- [x] Questions are grounded only in generated fixtures.
- [x] High-priority questions include negative guards.
- [x] Runner reports top-k, citations, abstention, latency, and failures.

**Verification:**

- [x] Baseline run is reproducible from an empty projection.

**Evidence:** [[2026-07-18-B-08-p0-smoke-suite]] and [[OSBORN Brain - P0 Smoke Evaluation Contract]]

**Dependencies:** B-01, B-07  
**Files likely touched:** YAML question set, lint, runner, tests  
**Estimated scope:** M

## Task B-09: Implement one Today candidate rule

**Description:** Generate at most one deterministic candidate from an explicit date/remind-at fixture, not behavioral decay.

**Acceptance criteria:**

- [x] No eligible candidate produces an empty state.
- [x] Candidate includes provenance, reason, and action set.
- [x] No more than one card is emitted in P0.

**Verification:**

- [x] Boundary-date and empty-state tests pass.

**Evidence:** [[2026-07-18-B-09-today-candidate]] and [[OSBORN Brain - P0 Today Candidate Contract]]

**Dependencies:** B-03, B-07  
**Files likely touched:** candidate service, schema, tests  
**Estimated scope:** M

## Task B-10: Implement feedback events

**Description:** Record shown/opened/acted/dismissed/snoozed/expired/undo without mutating content frontmatter.

**Acceptance criteria:**

- [x] State transitions are validated and idempotent.
- [x] Dismiss reason is structured.
- [x] Undo restores read-model state without deleting history.

**Verification:**

- [x] Transition-table tests pass.

**Evidence:** [[2026-07-18-B-10-card-feedback]] and [[OSBORN Brain - Card Feedback Event Contract]]

**Dependencies:** B-02, B-09  
**Files likely touched:** feedback domain, projection, tests  
**Estimated scope:** M

## Task B-11: Doctor and freshness command

**Description:** Report content commit, event offset, projection offset, stale status, engine doctor, and actionable runbook link.

**Acceptance criteria:**

- [x] Stale or disconnected projections never report green.
- [x] Output has JSON and human modes.
- [x] No secret value is printed.

**Verification:**

- [x] Redaction and stale-state tests pass.

**Evidence:** [[2026-07-18-B-11-doctor-freshness]], [[OSBORN Brain - Doctor and Freshness Contract]], and [[OSBORN Brain - Doctor and Freshness Runbook]]

**Dependencies:** B-03, B-06  
**Files likely touched:** doctor service/command, tests  
**Estimated scope:** M

## Task B-12: Gate B end-to-end report

**Description:** Prove capture → event → Markdown → index → query → Today → feedback → explainable change.

**Acceptance criteria:**

- [x] Ten real local queries are citation-supported or abstain.
- [x] 40 fixtures and 20 smoke questions pass their thresholds.
- [x] ADR-006 Query API v1 is frozen from observed output.

**Verification:**

- [x] `bun run gate:b` starts from empty runtime state and returns PASS.

**Evidence:** [[2026-07-18-B-12-gate-b-report]], [[OSBORN Brain - Engineering Gate B Contract]], and [[ADR-006 - Query API v1]]

**Operating evidence not included in the engineering PASS:** the specification's P0 canary has 1/5 real active days and the maintenance observation has 0/10 real days. These elapsed-time observations remain open and must not be simulated or backdated. P1 engineering may begin; Gate C remains blocked by its separate 14-active-day / 20-real-card requirement.

**Dependencies:** B-05 through B-11  
**Files likely touched:** E2E runner, report, frozen schema  
**Estimated scope:** M

# Phase P1 — Value, Temporal, and Evaluation Loop

## Task C-01: PA event adapter contract

- [x] Read current PA AGENTS/specs before any edit.
- [x] Implement/test a Postgres adapter without changing P0 event semantics.
- [x] Keep production deployment and credentials as a separate explicit operation.

**Evidence:** [[2026-07-18-C-01-pa-postgres-adapter]] and [[OSBORN Brain - PA Postgres Event Adapter Contract]]

**Dependencies:** Gate B

## Task C-02: `osborn-core-v1` Schema Pack

- [x] Map OSBORN canonical types to the frozen gbrain pack mechanism.
- [x] Backfill only generated fixtures first.
- [x] Pass schema lint and rollback test.

**Evidence:** [[2026-07-18-C-02-osborn-core-schema-pack]], [[ADR-007 - osborn-core-v1 Schema Pack]], [[OSBORN Brain - osborn-core-v1 Schema Pack Contract]], and [[OSBORN Brain - Schema Pack Rollout and Rollback Runbook]]

The accepted isolated run covered the 40 protected generated fixtures plus one canary-only company probe: 41 dry-run, 41 apply, zero idempotent reapply, exact eight-type counts, config downgrade, data-snapshot restoration, cleanup, and unchanged fixture/pack/global-config hashes. Frozen gbrain's PGLite schema CLI omits `database_path`; production use of those DB-aware CLI verbs is prohibited until a newly frozen commit passes the same canary. No real Vault was activated.

**Dependencies:** A-04, Gate B

## Task C-03: Expand to ≥60 regression questions

- [x] At least 30 held-out questions.
- [x] Include temporal, abstention, privacy, deletion, freshness, and injection cases.
- [x] Prevent held-out tuning leakage.

**Evidence:** [[2026-07-18-C-03-p1-regression-suite]] and [[OSBORN Brain - P1 Regression Evaluation Contract]]

The accepted suite has 64 total questions: 20 unchanged P0 dev questions, 12 new P1 dev cases, and 32 held-out cases. The answer-producing Gate B candidate and 40-note generated corpus are hash-locked before held-out execution. Dev output is detailed; held-out output is aggregate-only with a failure digest. Any candidate drift fails before execution and requires a rotated held-out version.

**Dependencies:** Gate B

## Task C-04: Implement 0–3 Today budget

- [x] Per-category maximum one.
- [x] No filler card.
- [x] Time-critical/high-severity displacement is deterministic and explained.

**Evidence:** [[2026-07-18-C-04-today-brief-budget]] and [[OSBORN Brain - P1 Today Brief Budget Contract]]

P1 adds a versioned `generateTodayBrief` interface while preserving the P0 zero-or-one candidate contract. An explicit `0 | 1 | 2 | 3` budget, one representative per forgotten/contradiction/gap category, fixed priority tiers, category/budget omission counts, and displacement reason codes make every selection and empty slot auditable.

**Dependencies:** B-09, C-03

## Task C-05: Implement `brain timeline`

- [x] Prefer verified gbrain capabilities.
- [x] Add only the missing temporal projection.
- [x] Support as-of query, evidence, and stale state.

**Evidence:** [[2026-07-18-C-05-timeline-temporal-projection]] and [[OSBORN Brain - Timeline and Temporal Projection Contract]]

The frozen gbrain timeline/search surface remains the general derived index. C-05 adds only the missing event-authoritative half-open assertion projection, exact-offset checkpoint, canonical Markdown evidence, and `brain timeline` CLI. Missing/behind/ahead checkpoints return schema-valid stale with no assertion values.

**Dependencies:** A-04, B-03

## Task C-06: Manual supersede

- [x] Accept/reject writes authoritative events.
- [x] Temporal projection close/open is transactional within one database.
- [x] Markdown and projection convergence is checkpointed, not falsely atomic.

**Evidence:** [[2026-07-18-C-06-manual-supersede]] and [[OSBORN Brain - Manual Supersede and Convergence Contract]]

One accepted ledger event expresses the close/open transition. The temporal rebuild applies both interval changes in one SQLite transaction; injected insert failure retains the prior rows/checkpoint while the accepted ledger event remains replay authority. Schema-valid convergence reports track temporal and Markdown offsets separately and never claim a cross-system transaction.

**Dependencies:** C-05, B-02

## Task C-07: Shadow supersede harness

- [x] Shadow output never reaches Review Queue automatically.
- [x] Label set supports ≥50 candidates.
- [x] Promotion gate measures overall and high-risk precision plus queue budget.

**Evidence:** [[2026-07-18-C-07-shadow-supersede-harness]] and [[OSBORN Brain - Shadow Supersede Promotion Contract]]

The engineering canary evaluates 60 synthetic labels and proves the fixed arithmetic/negative gates with zero Review Queue and authority writes. Its numeric metrics pass, but `promotion_decision=HOLD` because all labels are synthetic. The real ≥50-manual-label verification remains open and no automatic Review integration exists.

**Dependencies:** C-06, C-03

## Task C-08: Sensitive-data deletion and provider gates

- [x] Write → retrieve → delete → all-layer non-retrieval canary passes.
- [x] Restricted/local-only content produces zero cloud calls.
- [x] Prompt-injection fixture cannot trigger tools or secret disclosure.

**Evidence:** [[2026-07-18-C-08-security-deletion-canary]], [[OSBORN Brain - Security Deletion Canary Contract]], and [[OSBORN Brain - Threat Model and Provider Policy]]

The disposable canary proves initial hit and final non-retrieval across raw Git history, canonical Markdown, frozen real gbrain keyword/chunk storage, a deterministic local embedding record, cache, export, and local backup artifact. The deletion fact remains body-free in SQLite; history-bearing raw Git and gbrain homes are destroyed and rebuilt from retained authority. Six restricted/local-only embedding/query/dream attempts produce zero provider callbacks, while a stored hostile instruction produces zero tool calls, cloud calls, and secret disclosures. This closes synthetic engineering evidence only; real sensitive sources remain disabled.

**Dependencies:** A-07, Gate B

## Task C-09: 14-active-day value observation

- [ ] At least 20 real cards, not fixtures.
- [x] Observation contract records positive action, usefulness, false-positive, undo, median time, queue net growth, and maintenance.
- [x] Evaluator refuses future/backdated-shape, duplicate, unreconciled, and fixture-substituted evidence; current result stays `WAITING`.

**Evidence:** [[2026-07-18-C-09-value-observation-waiting]], [[2026-07-18-C-09-today-delivery-path]], [[2026-07-19-C09-recovery-drill]], [[OSBORN Brain - Longitudinal Value Observation Contract]], and [[OSBORN Brain - Today Delivery and Receipt Contract]]

The evaluator, schemas, minimum PA Telegram bridge, authoritative input refresh, global stable-card dedupe, explicit operations facts, production undo, and checksummed recovery path are active, but the elapsed product observation is not. Local jobs run delivery at 07:00, receipts every 300 seconds, and an automatically verified backup at 20:00 with a 30-snapshot retention ceiling. On 2026-07-19 the first real card was acknowledged by Telegram delivery at `14:00:05.571Z`, but no owner callback or same-day operations fact arrived; the day is therefore not an active observation and is not backfilled. A read-only 20-source Vault batch then added six explicit reminders and fourteen evidence gaps through an idempotent, source-hash-pinned ledger provisioner; it supplies future cards but does not change evidence counters. A non-overwriting live-state recovery drill restored ledger offset 43, one delivery, zero receipts, and all 21 candidates while preserving the absent observation file. The accepted status remains 0/14 active days and 0/20 real cards, with every rate and median null. Missing operational facts are never defaulted to zero; valid callbacks wait for explicit same-day facts before evidence materializes. Tests, deployment, refresh, backup, and restore never enter the runtime evidence path. C-09 remains open until real same-day receipts and honest operations facts exist; no task runner may backdate or relabel generated cards as real.

**Dependencies:** C-04 and real user usage

## Task C-10: Gate C report

- [x] Temporal and citation engineering gates pass.
- [x] Security/deletion gates pass.
- [x] Longitudinal value thresholds pass or the system stops at retrieval+capture — current branch is STOP.

**Evidence:** [[2026-07-18-C-10-gate-c-stop-report]] and [[OSBORN Brain - Gate C Decision Contract]]

The machine report reruns the locked P1 regression and isolated C-08 canary, then reads only the C-09 production evidence path. Temporal is 8/8, supported exact citations are 15/15, security deletion is 8/8, and cloud/tool/secret counters are zero. C-09 is still `WAITING` at 0/14 days and 0/20 cards, so the accepted decision is `STOP_AT_RETRIEVAL_CAPTURE`, exit code 1, with P2/P3 and new connectors/candidate types blocked. C-10 reporting is complete; Gate C is not passed.

**Dependencies:** C-03 through C-09

# Phase P2 — Conditional Integrations

Each connector is a separate vertical slice and may start only after Gate C:

- [x] Closed for this cycle — no next connector is authorized because Gate C stopped.
- [x] Closed for this cycle — there is no first authorized connector whose queue/noise/maintenance gate can be rerun.
- [x] Closed for this cycle — no real research-workbench need was observed, so open-notebook is not evaluated/deployed.
- [x] Closed for this cycle — downstream PA/Alpha exposure remains unauthorized before Gate C PASS.
- [x] Closed for this cycle — quarterly production exercises are not due before a P2 deployment exists.

**Trigger evidence:** [[2026-07-18-C-10-gate-c-stop-report]] fixes `p2_authorized=false` and blocks new connectors. These closures mean “not triggered/not authorized,” not implemented.

# Phase P3 — Conditional Cockpit

Evaluate triggers first:

- [x] Trigger evaluated as absent — no evidence of ≥20 real monthly Timeline uses or CLI/Obsidian friction.
- [x] Trigger evaluated as absent — no evidence of ≥10 real weekly Review actions or L1/L2 inefficiency.
- [x] Trigger evaluated as absent — no real Today usage evidence demonstrates complex diff/batch/undo need.

**Cockpit not built — success by sufficiency for this cycle.** Gate C already blocks P3, and no independent interaction trigger exists. If a trigger later passes, create a separate frontend plan using the four-view IA and PA BFF security boundary.

# Enterprise Discovery

- [x] Trigger evaluated as absent — no evidence of ≥3 real collaborators for four weeks.
- [x] Closed until trigger — re-evaluating then-current company-brain features now would be premature.
- [x] Closed until trigger — shared/per-user/hybrid topology tests require the same absent collaboration evidence.

**Enterprise discovery not started.** These items are conditional closures, not enterprise capability claims.

# Final Completion Gate

The overall goal is complete only when:

- [ ] Every unconditional task is verified — blocked only by C-09's real 14-day/20-card observation.
- [x] Every conditional task is either verified or closed with trigger evidence.
- [x] Every unchecked source-document item is linked to a completed task or an explicit external blocker.
- [x] No original source was overwritten or deleted.
- [x] Review Queue contains no unresolved item that blocks safe capture/retrieval operation; unresolved items block promotion/expansion.
- [x] Independent evaluation is recommended because self-evaluation bias risk remains HIGH.

**Final audit:** [[2026-07-18-final-execution-audit]]. All currently executable tasks are complete. Overall roadmap completion remains `WAITING` on C-09 and must not be forced by simulation.

## Source Fidelity Notes

- [Source-derived] Task requirements and thresholds come from the v1.1 specification and Review Queue.
- [My inference] The P0 SQLite adapter is a reversible foundation because production PA credentials and deployment authority are not required for local contract proof.
- [Decision candidate] Promotion to PA Postgres and any production/sensitive integration remains subject to its explicit gate.
