---
type: architecture_contract
status: reviewed
topic: OSBORN Brain card feedback events
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: OSBORN Brain v1.1 sections 2.1.2 and 4.3 plus B-10 executable transition tests
related:
  - "[[ADR-002 - Event Ledger and Deterministic Export]]"
  - "[[OSBORN Brain - P0 Today Candidate Contract]]"
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[2026-07-18-B-10-card-feedback]]"
tags:
  - "#osborn/brain"
  - "#architecture"
  - "#event-ledger"
  - "#today"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — Card Feedback Event Contract

## Status

**Accepted for B-10.** `recordCardFeedback` is the P0 write boundary and `projectCardFeedback` is the deterministic read-model projector. Feedback is appended to ADR-002's authoritative ledger. The service has no Markdown path, filesystem write, frontmatter, gbrain, provider, or source-content capability.

Every feedback record must satisfy both `config/event.schema.json` and the event-specific overlay `config/card-feedback-event.schema.json`.

## Subject and Event Envelope

The aggregate is `today_card`; its aggregate ID is the B-09 stable `card_id`. Each payload repeats only the minimum projection keys:

- feedback contract version, card ID, canonical ID, and Today source event offset;
- explicit `before_state` and `after_state`;
- structured reason and normalized UTC event time;
- snooze time or null, target event ID or null, and undo token.

The normal ledger envelope supplies actor, global idempotency key, causation event ID, correlation ID, offset, and recorded time. Payloads contain no title, note body, excerpt, path, provider credential, or raw source.

## Transition Table

| Event | Allowed before | After | Actor | Reason code |
|---|---|---|---|---|
| `card.shown` | `candidate`, due `snoozed` | `shown` | system | `candidate_presented` |
| `card.opened` | `shown` | `opened` | user | `source_opened` |
| `card.acted` | `shown`, `opened` | `acted` | user | `marked_acted` |
| `card.dismissed` | `shown`, `opened` | `dismissed` | user | dismissal enum |
| `card.snoozed` | `shown`, `opened` | `snoozed` | user | `user_snoozed` |
| `card.expired` | `candidate`, `shown`, `opened`, `snoozed` | `expired` | system | expiration enum |
| `card.undo` | any state with an active transition | target's `before_state` | user | `user_undo` |

`acted`, `dismissed`, and `expired` accept no later non-undo transition. A snoozed card may be shown only at or after its normalized `snooze_until`; the boundary is inclusive. Per-card `occurred_at` may stay equal but cannot move backwards in ledger order.

## Structured Reasons

Dismissal requires an object with:

- `code`: `irrelevant`, `wrong_time`, `already_known`, `false_positive`, `privacy`, or `other`;
- `detail`: null or 1–200 normalized characters; `other` requires non-null detail.

Secret-like detail is rejected before append. All non-dismiss event details are null. Expiration uses `window_ended` or `source_unavailable`; it does not masquerade as a user dismissal.

## Idempotency and Concurrency

The service checks the global idempotency key before transition validation, so a retry after the card has advanced still returns the original event and consumes no offset. Reusing the key for another card or event type is an `idempotency_conflict`; it never returns an unrelated event.

P0 serializes writes per ledger instance and card inside the service. Two concurrent terminal commands therefore yield one append and one invalid transition, not contradictory terminal facts. This is a single-process guarantee. A future multi-process adapter must implement aggregate-version compare-and-swap or transactional stream locking before claiming equivalent concurrency safety.

## Undo Semantics

Every non-undo transition receives a deterministic `undo_` token derived from the card and request idempotency key. The token is a stale-operation guard, not an authorization secret.

Undo requires both the latest active transition's event ID and matching token. The service appends `card.undo`, pops that transition only in the projection, and restores the preceding state plus snooze metadata. The target and undo facts remain in ledger history. Consecutive undo operations may continue down the active stack; arbitrary historical removal and redo are out of scope.

## Rebuild and Failure Behavior

Projection consumes relevant ledger events in strict offset order, revalidates both Schemas, canonical subject fields, actor, time, causation, reason, transition, snooze, and undo invariants, then derives current state. Rebuilding from the same event bytes produces the same state.

Malformed history fails closed. Invalid transitions do not append. An explicit in-process lock protects the check/append sequence for supported callers; direct writes that bypass this service are unsupported and will be detected on projection.

## Verification

The B-10 suite uses real temporary SQLite ledgers and covers:

- Schema-valid shown/opened/dismissed events and structured reason rejection;
- accepted and forbidden transition-table paths, including unshown expiry;
- idempotent retry and cross-operation key collision;
- snooze due boundary, append-only undo, and deterministic rebuild;
- latest-target/token enforcement with retained undo history;
- two concurrent terminal requests yielding exactly one terminal append;
- byte-identical generated fixture Markdown before and after feedback.

B-12 must replay this state machine as part of the full empty-runtime Gate B path. P1 owns the 0–3 card budget and real 14-active-day calibration window.
