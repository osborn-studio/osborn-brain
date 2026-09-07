---
type: benchmark_run
status: waiting
topic: OSBORN Brain P1 longitudinal value observation
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-19
confidence: high
review_state: needs_user_decision
source: active production delivery path, absent observation file, and fail-closed C-09 evaluator
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Longitudinal Value Observation Contract]]"
  - "[[2026-07-18-C-09-today-delivery-path]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#longitudinal"
  - "#review/needs-review"
curation_version: osborn-vault-curator-v0.3.1
---

# C-09 — Longitudinal Value Observation

## Result

**WAITING — no fabricated evidence accepted.** `runtime/value-observations.json` does not exist. The evaluator therefore reports zero active days and zero real cards. No generated Today card, Gate B feedback event, C-04 unit case, or C-08 canary counts toward this window.

| Requirement | Observed | Required | Status |
|---|---:|---:|---|
| active days | 0 | ≥14 | WAITING |
| real cards | 0 | ≥20 | WAITING |
| same-day receipts | 0 | one per active day | WAITING |
| backdated records | 0 | 0 | PASS |
| duplicate cards | 0 | 0 | PASS |

Rates and medians are `null`, not zero, because no denominator exists. This prevents an empty evidence set from passing a percentage threshold vacuously.

## Instrumentation and Operating Path Completed

- strict JSON Schemas for real observation input and decision report;
- fixed 14-day/20-card and behavior/queue thresholds;
- explicit `WAITING | PASS | ITERATE | STOP` decisions;
- same-local-day receipt, no-future, duplicate-day/card, and queue-reconciliation validation;
- calendar-week queue and maintenance aggregation;
- stop lines for action, noise, and two consecutive high-maintenance weeks;
- `bun run observe:value` defaulting to the absent production evidence path rather than a fixture.
- production PA route, healthy existing Telegram webhook, local 07:00 delivery, and five-minute receipt polling;
- one genuine authoritative input snapshot plus 20 source-hash-pinned derivative candidates;
- six explicit reminders and fourteen evidence gaps, with a two-card budget and no new candidate type.

## Verification

- `bun test tests/evaluation/value-observation.test.ts`: 4 pass, 0 fail, 11 assertions.
- `bun run observe:value`: `decision=WAITING`, remaining 14 days and 20 cards.
- `bun run verify`: 163 pass, 0 fail, 672 assertions; 25 JSON Schemas compile.

The passing synthetic test case demonstrates calculation only. Its in-memory `data_origin` shape is never written to runtime and is not accepted as product evidence.

## Blocking Condition

Calendar time and human actions are external facts. They cannot be completed by implementation, parallel agents, backdating, or repeated tests. C-09 remains open until at least 14 genuinely active local dates and 20 genuinely shown cards are recorded and the same evaluator returns `PASS`, `ITERATE`, or `STOP` from those receipts.

The minimum Telegram delivery, callback, local scheduler, atomic receipt path, production PA route, and genuine input snapshot are active under [[ADR-008 - Today Delivery and Same-Day Receipt Bridge]]. Activation still is not product evidence: no LaunchAgent load, dry-run, deployment, test callback, or input snapshot counts as a card/day. This report therefore remains `WAITING` until Telegram acknowledges a genuinely delivered card and the real owner acts on it the same local day.

On 2026-07-19 Telegram acknowledged the first live delivery, but no owner callback or reconciled
operations fact arrived that local day; it therefore remains a shown operational event, not a C-09
observation. The subsequent 20-source batch raises future candidate supply without changing the
accepted counters. Its dry-run offers two cards, and its repeat provisioning is event-idempotent.
