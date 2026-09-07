---
type: architecture_contract
status: reviewed
topic: OSBORN Brain P0 Today candidate
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: OSBORN Brain v1.1 sections 3.2 and 4.3 plus B-09 executable contract tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Query API Draft Contract]]"
  - "[[OSBORN Brain - Threat Model and Provider Policy]]"
  - "[[2026-07-18-B-09-today-candidate]]"
tags:
  - "#osborn/brain"
  - "#architecture"
  - "#today"
  - "#determinism"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — P0 Today Candidate Contract

## Status

**Accepted for B-09.** The executable boundary is `generateTodayCandidate`; the machine response is `config/today-result.schema.json`. P0 deliberately emits zero or one explicit reminder card. It does not score behavior, decay memory, infer urgency, call a model, or mutate content.

## Inputs and Eligibility

The caller supplies a validated Canonical Registry, authoritative source event offset, UTC generation time, explicit authorization set, and reminder sources. Every source contains canonical ID, current Markdown path, title, `remind_at`, sensitivity, and one or more provenance records.

A reminder is eligible only when all conditions hold:

1. its canonical ID is explicitly authorized;
2. the Registry object exists and has `lifecycle=active`;
3. the source path exactly matches the object's current path;
4. sensitivity is neither `restricted` nor P0-disabled `sensitive`;
5. normalized `remind_at` falls in the closed UTC window.

P0 callers keep `sensitiveSourcesEnabled=false`, consistent with ADR-005. The option exists only for a later explicitly gated synthetic branch; it does not authorize real sensitive data.

## Window and Priority

For generation time `now`, the window is:

```text
[ UTC calendar day at 00:00:00.000Z,
  UTC calendar day + 7 days at 00:00:00.000Z ]
```

Both boundaries are included. A date-only reminder is normalized to UTC midnight. Full timestamps must already be UTC and calendar-valid; invalid dates are rejected instead of silently normalized.

Eligible reminders sort by normalized time ascending, then canonical ID ascending. Only the first is emitted. Input order cannot change the result.

## Response Contract

The result is exactly one of:

- `state=candidate`, one `card`, and `empty_message=null`;
- `state=empty`, `card=null`, and `empty_message="今天没有值得打扰你的内容"`.

Both forms carry `source_event_offset` and normalized `generated_at`. A card contains:

- stable `card_id`, canonical ID, current path, title, and normalized reminder time;
- reason code `explicit_reminder_due` and the exact closed window;
- provenance event ID, source URL, and capture time;
- exactly four P0 actions: `open_source`, `mark_acted`, `snooze`, `dismiss`.

The card ID is the first 32 lowercase hexadecimal characters of SHA-256 over the versioned domain separator, canonical ID, and normalized reminder time. It is stable across reruns and independent of array order. It is not a gbrain ID.

## Security and Failure Behavior

- Missing authorization, deletion, stale path, or disabled sensitivity silently removes the candidate without leaking its metadata.
- Invalid Registry, timestamp, path, ID, duplicate reminder, provenance, sensitivity, title, or offset fails closed with `TodayCandidateValidationError`.
- Title and source URL pass the existing secret-like text guard.
- There is no raw-source fetch, provider credential, remote log, model instruction, tool execution, or fallback.
- Empty eligibility is a successful explicit state, not an exception.

## Fixture and Verification

`fixtures/today/p0-reminders.json` selects the generated Summit July decision fixture at `2026-07-20T08:30:00.000Z`. With the accepted canonical ID, the stable card ID is `card_6fa91ccc562fb8262eb5db45c99c306a`.

The contract tests cover grounded provenance/reason/actions and Schema validation; earliest-time and canonical-ID tie ordering; both closed date boundaries and both outside cases; deleted, unauthorized, restricted, and P0-sensitive omission; and calendar-invalid timestamps. B-10 owns feedback events and read-model transitions; this service remains a pure candidate projection.
