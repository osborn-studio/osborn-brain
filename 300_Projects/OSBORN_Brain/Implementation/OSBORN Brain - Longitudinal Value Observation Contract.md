---
type: evaluation_contract
status: reviewed
topic: OSBORN Brain real-card longitudinal value observation
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: P1 preregistered value thresholds, observation schemas, evaluator, and negative integrity tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - P1 Today Brief Budget Contract]]"
  - "[[OSBORN Brain - Today Delivery and Receipt Contract]]"
  - "[[2026-07-18-C-09-value-observation-waiting]]"
tags:
  - "#osborn/brain"
  - "#evaluation"
  - "#longitudinal"
  - "#value"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — Longitudinal Value Observation Contract

## Status

**Instrumentation accepted; elapsed evidence WAITING.** `bun run observe:value` reads `runtime/value-observations.json` when present, validates same-day real-use receipts, computes the preregistered P1 metrics, and emits `osborn-value-observation-report-v1`. With no evidence file, it returns a schema-valid `WAITING` report with 0/14 active days and 0/20 real cards. It never substitutes fixtures or test runs.

`WAITING` means the evaluator ran successfully, not that Gate C passed. Only `decision=PASS` may satisfy the longitudinal input to Gate C.

## Observation Unit

One observation represents one real active day in `America/Los_Angeles` and requires at least one genuinely shown card. Every day records:

- `observation_date` and a same-local-day `recorded_at` receipt;
- morning-flow duration in seconds;
- maintenance minutes;
- Review Queue opening, arrivals, handled, and closing counts with exact arithmetic reconciliation;
- each real `card_id`, `shown_at`, positive-action flag, subjective usefulness flag, irrelevant-or-false-positive flag, and undo flag.

`data_origin=real` and `receipt_mode=same_day` are fixed schema constants. Duplicate dates, duplicate cards, future receipts, card timestamps outside the local observation day, receipts outside that day, and unreconciled queue counts are rejected rather than omitted.

The local receipt is an integrity rule and reviewer attestation, not a trusted third-party timestamp. It cannot cryptographically prevent a user from changing the machine clock or forging a file. Acceptance therefore also requires normal runtime provenance and human review; Codex-generated fixtures and unit tests are permanently excluded from the production evidence path.

## Fixed Thresholds

| Measure | Gate |
|---|---:|
| active days | ≥14 |
| real cards | ≥20 |
| positive-action rate | ≥30% |
| subjective usefulness rate | ≥35% |
| irrelevant-or-false-positive rate | ≤50% |
| undo rate | ≤5% |
| median morning-flow duration | ≤180 seconds |
| maximum calendar-week queue net growth | ≤3 |

Rates use all shown cards as the denominator. Usefulness is mandatory per card, so missing ratings cannot improve the rate. Queue net growth is the sum of `closing-opening` inside each Monday-based calendar week.

The maintenance stop line is interpreted as stable only after **two consecutive** calendar weeks each exceed 30 minutes. This avoids treating one setup spike as a stable weekly burden.

## Decisions

- `WAITING`: fewer than 14 active days or 20 real cards, regardless of provisional rates;
- `PASS`: complete window and every value/queue threshold passes;
- `ITERATE`: complete window, no hard stop, but one or more promotion thresholds fail;
- `STOP`: complete window and positive-action rate is below 20%, noise is above 60%, or maintenance exceeds 30 minutes in two consecutive weeks.

`STOP` means stop adding candidates/connectors and remain at retrieval + capture. `ITERATE` also blocks Gate C and P2; it allows ranking/interaction repair within the existing scope but no expansion.

## Empty-State Truth

The repository intentionally does not commit a `runtime/value-observations.json` file. No real card has been shown by the generated engineering tests, so the accepted current report is:

```json
{
  "decision": "WAITING",
  "metrics": { "active_days": 0, "real_cards": 0 },
  "remaining": { "active_days": 14, "real_cards": 20 },
  "integrity": { "backdated_records": 0, "duplicate_cards": 0 }
}
```

Test fixtures prove arithmetic and fail-closed behavior only. They do not enter the runtime evidence file and do not decrement either remaining counter.

## Limitations

The evaluator does not create 14 days of real usage. [[OSBORN Brain - Today Delivery and Receipt Contract]] now defines the minimal Telegram delivery/receipt path and [[OSBORN Brain - Today Delivery Runbook]] defines its local schedule, but code, deployment, scheduling, and candidate input are still not product evidence. Only a genuinely acknowledged card followed by the owner's same-day action can create an active observation. Until those facts accrue, C-09 and Gate C remain `WAITING`.

The initial Telegram surface does not expose feedback undo and does not deep-link into local Obsidian. These limitations must be considered when interpreting undo and opened/usefulness metrics; they are not authorization to expand into P3 UI before Gate C.
