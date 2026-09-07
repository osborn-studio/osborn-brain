---
schema_version: osborn-core-v1
canonical_id: cnt_01J20000000000000000000027
type: decision
title: "Synthetic Horizon Freshness Rule"
maturity: developing
lifecycle: active
review_state: approved
confidence: high
sensitivity: internal
provider_policy: local_only
created: 2026-07-08T09:00:00Z
updated: 2026-07-17T09:00:00Z
provenance:
  - { source_event_id: evt_01J20000000000000000000027, channel: manual, source_url: "fixture://project_decision/pd_08", captured_at: 2026-07-17T09:00:00Z }
related: []
derived_from: []
merged_into:
fixture: { fixture_id: fx_pd_08, scenario: project_decision, case: rename, previous_path: "decisions/horizon-green-status.md", previous_slug: "decisions/horizon-green-status" }
---

# Synthetic Horizon Freshness Rule

SYNTHETIC FIXTURE — no real person, company, account, or meeting.

Horizon Green Status was renamed Horizon Freshness Rule to clarify that green depends on aligned content, event, and projection offsets. The rename preserves one canonical decision. A disconnected or stale projection must never report green, even if its last build succeeded.

Old citations resolve here; the previous title remains historical alias evidence only.
