---
schema_version: osborn-core-v1
canonical_id: cnt_01J20000000000000000000020
type: decision
title: "Synthetic Lantern Storage Decision"
maturity: mature
lifecycle: active
review_state: approved
confidence: high
sensitivity: internal
provider_policy: local_only
created: 2026-07-01T21:00:00Z
updated: 2026-07-01T21:00:00Z
provenance:
  - { source_event_id: evt_01J20000000000000000000020, channel: manual, source_url: "fixture://project_decision/pd_01", captured_at: 2026-07-01T21:00:00Z }
related: []
derived_from: []
merged_into:
fixture: { fixture_id: fx_pd_01, scenario: project_decision, case: standard }
---

# Synthetic Lantern Storage Decision

SYNTHETIC FIXTURE — no real person, company, account, or meeting.

The fictional Lantern project chose a local single-user ledger for its first slice and retained a service database only as a tested fallback. The reason was operational isolation, not a claim of universal performance. The decision must be cited with its constraints and rollback trigger.

Rollback trigger: concurrency or durability evidence that violates the single-user assumptions.
