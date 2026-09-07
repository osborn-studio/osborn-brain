---
type: benchmark_run
status: reviewed
topic: OSBORN Brain card feedback lifecycle
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: real SQLite feedback transition, idempotency, concurrency, and undo tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Card Feedback Event Contract]]"
  - "[[ADR-002 - Event Ledger and Deterministic Export]]"
  - "[[2026-07-18-B-09-today-candidate]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#feedback"
  - "#event-ledger"
curation_version: osborn-vault-curator-v0.3.1
---

# B-10 — Card Feedback Lifecycle

## Result

**PASS.** All seven feedback event types now append to real SQLite through a validated transition service. Idempotent retry consumes no new offset, dismissal has a strict structured reason, and undo restores the read model by adding history rather than deleting or rewriting an earlier fact.

## Evidence

| Control | Observed result |
|---|---|
| Event coverage | shown, opened, acted, dismissed, snoozed, expired, undo |
| Payload | version, card/canonical/checkpoint IDs, before/after, reason, snooze, target, undo token |
| Terminal behavior | later non-undo transition rejected; ledger head unchanged |
| Idempotency | exact retry returns original event; key collision rejected |
| Dismiss reason | closed code enum; bounded detail; `other` requires detail |
| Snooze | future UTC only; early re-show rejected; exact due boundary accepted |
| Undo | latest active target + matching token; prior state restored |
| History | target and undo events both retained; deterministic rebuild matches live result |
| Concurrency | simultaneous acted/dismissed produces one append and one rejection |
| Content isolation | generated Summit Markdown bytes identical before/after feedback |

The projector also rejects backwards per-card event time, non-normalized UTC, invalid actor, mismatched subject/checkpoint, broken causation, wrong before/after state, malformed snooze, stale undo target, and mismatched undo token.

## Verification

- Targeted B-10 suite: 6 tests, 36 assertions, 0 failures.
- Real SQLite append-only ledger and event-specific JSON Schema are exercised.
- Full `bun run verify`: 92 tests, 368 assertions, 75 Markdown documents, 11 JSON Schemas, 0 failures.
- Lint and TypeScript checks pass.

## Decision

B-10 is complete. B-11 may report ledger/projector freshness using the carried event offsets. B-12 must show one Today candidate progressing through feedback and undo in the integrated empty-runtime evidence, and must confirm no Markdown/frontmatter diff.

## Limitations and Self-Evaluation

Self-evaluation bias risk is **HIGH** because implementation and acceptance tests share an author. Concurrency protection is process-local and does not claim multi-process linearizability. Undo is stack-based and intentionally has no redo or arbitrary historical deletion. The suite proves mechanics and recoverability, not feedback value; Gate C's real 14-day/20-card evidence remains pending and cannot be simulated.
