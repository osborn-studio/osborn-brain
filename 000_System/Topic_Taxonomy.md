---
type: taxonomy
status: reviewed
topic: OSBORN Brain implementation taxonomy
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
tags:
  - "#osborn/brain"
  - "#osborn/knowledge-system"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain Topic Taxonomy

## Product

### Active Resurfacing

- Today candidate budget
- Salience cold start
- Feedback telemetry
- Usefulness and noise gates

### Blind-Spot Detection

- Contradictions
- Gaps and abstention
- Evidence freshness
- Decision reversal

## Knowledge Architecture

### Content Authority

- Markdown + Git
- Canonical frontmatter
- Provenance
- Raw-source preservation

### Event Authority

- Append-only events
- Idempotency
- Outbox
- JSONL export and recovery

### Rebuildable Projections

- gbrain search and graph
- Temporal assertions
- Ranking state
- Today and Review read models

## Identity and Lifecycle

- Canonical ID
- Path/slug aliases
- Rename and move
- Merge and tombstone
- Split and derived-from
- Delete and restore propagation

## Interfaces

- `brain capture`
- OSBORN Query API
- `brain today`
- `brain timeline`
- Obsidian views
- Conditional Cockpit

## Evaluation

- P0 smoke questions
- P1 regression questions
- Citation support
- Temporal correctness
- Abstention
- Privacy and deletion canaries
- Longitudinal card usefulness

## Security and Privacy

- Sensitivity classification
- Provider policy
- Prompt-injection isolation
- SSRF protection
- Secret scanning
- Encrypted backup and deletion propagation

## Integrations

- Vault Curator
- PA `/api/knowledge-save`
- Claude decision sweeper
- Telegram/iOS capture
- Email/calendar/voice, deferred
- open-notebook, condition-triggered

## Representative Documents

- [[OSBORN Brain - 完整规格书 v1.1（对抗审计优化版）]]
- [[2026-07-17-OSBORN-Brain-v1.0-对抗审计报告]]
- [[OSBORN Brain - Master Implementation Plan]]
- [[Vault_Audit]]
- [[Review_Queue]]

