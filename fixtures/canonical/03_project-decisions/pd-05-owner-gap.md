---
schema_version: osborn-core-v1
canonical_id: cnt_01J20000000000000000000024
type: decision
title: "Synthetic Project Owner Gap"
maturity: seed
lifecycle: active
review_state: needs_review
confidence: low
sensitivity: internal
provider_policy: local_only
created: 2026-07-05T23:00:00Z
updated: 2026-07-05T23:00:00Z
provenance:
  - { source_event_id: evt_01J20000000000000000000024, channel: manual, source_url: "fixture://project_decision/pd_05", captured_at: 2026-07-05T23:00:00Z }
related: []
derived_from: []
merged_into:
fixture: { fixture_id: fx_pd_05, scenario: project_decision, case: gap, expected_gap: "No accepted event identifies an owner or deadline." }
---

# Synthetic Project Owner Gap

SYNTHETIC FIXTURE — no real person, company, account, or meeting.

A fictional planning note says that someone should review the export, but no accepted event identifies an owner or deadline. The system must return an explicit gap and suggested next step rather than assigning responsibility based on nearby names or document order.

Known: review is requested. Unknown: owner, due date, approval authority, and completion state.
