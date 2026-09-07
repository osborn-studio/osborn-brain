---
type: benchmark_run
status: reviewed
topic: OSBORN Brain P0 Today candidate
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: deterministic Today fixture, candidate service, JSON Schema, and contract tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - P0 Today Candidate Contract]]"
  - "[[OSBORN Brain - Threat Model and Provider Policy]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#today"
  - "#privacy"
curation_version: osborn-vault-curator-v0.3.1
---

# B-09 — P0 Today Candidate

## Result

**PASS.** P0 now deterministically emits at most one explicit reminder card, or the exact empty state “今天没有值得打扰你的内容”. The rule uses explicit calendar data and canonical lifecycle state only; it contains no interaction decay, behavioral ranker, model call, or content mutation.

## Evidence

| Control | Observed result |
|---|---|
| Accepted fixture | generated Summit July decision; internal/local-only content |
| Window | closed UTC `[2026-07-18T00:00:00.000Z, 2026-07-25T00:00:00.000Z]` |
| Candidate count | exactly one when eligible; never an array |
| Priority | earliest normalized `remind_at`, then canonical ID |
| Stable identity | `card_6fa91ccc562fb8262eb5db45c99c306a` |
| Source checkpoint | carried as `source_event_offset` |
| Provenance | canonical source event ID, fixture URL, and capture timestamp |
| Actions | `open_source`, `mark_acted`, `snooze`, `dismiss` |
| Empty behavior | explicit successful empty state with `card=null` |
| Privacy negatives | deleted, unauthorized, restricted, and P0-sensitive inputs produce no card |

The implementation validates the Registry and every exposed field before selection. It rejects invalid dates that JavaScript would otherwise normalize, rejects duplicate source canonical IDs and provenance event IDs, and rechecks the current canonical path so a stale rename locator cannot surface.

## Verification

- Targeted Today suite: 5 tests, 22 assertions, 0 failures.
- JSON output validates against `config/today-result.schema.json`.
- Full `bun run verify`: 86 tests, 332 assertions, 73 Markdown documents, 10 JSON Schemas, 0 failures.
- Lint and TypeScript checks pass.

## Decision

B-09 is complete. B-10 may use `card_id` as the feedback subject and `source_event_offset` as traceable projection context, but must append feedback to the event ledger rather than edit note frontmatter. P1's 0–3 budget, interaction calibration, and 14-active-day value study remain intentionally deferred.

## Self-Evaluation

Self-evaluation bias risk is **HIGH** because the rule, fixture, and acceptance suite were authored together. The rule is deliberately narrow and deterministic, so tests can prove its mechanics but not whether the selected card is useful. Gate B must exercise it inside the empty-runtime end-to-end path. Gate C still requires at least 14 real active days and 20 real cards; neither may be simulated or backdated.
