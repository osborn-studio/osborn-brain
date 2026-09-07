---
type: benchmark
status: reviewed
topic: OSBORN Brain workspace audit
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
coverage:
  total_files: 4
  read_files: 4
  coverage_pct: 100
  status: full
  note: "Scanned every Markdown file present before implementation planning."
source_has_template: true
content_layers:
  source_derived: workspace files, checkboxes, ADR tables, local tool diagnostics
  my_inference: implementation ordering and blocking classification
  decision_candidate: provisional ADR defaults
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#status/reviewed"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain Workspace Audit

Date: 2026-07-18  
Mode: audit_only → execution planning  
Skill: osborn-vault-curator-v0.3.1

## Executive Summary

The workspace contains a complete product/technical specification, its adversarial audit, and a Review Queue, but no implementation project, package manifest, test suite, Git repository, fixtures, or runtime configuration. The next valid step is P0a foundation and capability probing; P1–P3 cannot be truthfully marked complete before Gate A and Gate B.

The machine has Bun, Node, Docker, PostgreSQL client, SQLite, and a locally modified gbrain checkout. The installed `gbrain 0.20.4` reports an unhealthy configured connection, ten unacknowledged sync failures from another Vault, and no skill resolver directory. This existing global state must not be reused as the OSBORN Brain test environment.

## Current Folder Structure

```text
000_System/
  Review_Queue.md
  Benchmarks/runs/2026-07-17-OSBORN-Brain-v1.0-对抗审计报告.md
300_Projects/OSBORN_Brain/Strategy/
  OSBORN Brain - 完整规格书 v1.1（对抗审计优化版）.md
AGENTS.md
```

## File Counts Before Planning Outputs

| Metric | Count |
|---|---:|
| Markdown files | 4 |
| Non-Markdown implementation files | 0 |
| Curated files with frontmatter | 3 |
| System instruction files without frontmatter | 1 |
| Unchecked explicit implementation items | 14 |
| Pending ADRs | 6 |
| Pending verification rows | 6 |
| Meaningful unresolved wikilinks | 0 |
| Possible duplicate notes | 0 |

## Local Dependency Baseline

| Dependency | Observed state | Implication |
|---|---|---|
| Bun | 1.3.13 | Available for the implementation project |
| Node | 26.5.0 | Available, but Bun remains the primary runtime |
| Docker CLI/daemon | 29.6.1 / 29.5.2 | Postgres fallback can be tested in isolation |
| PostgreSQL client | 18.3 | Available for fallback verification |
| SQLite | 3.51.0 | Suitable for the reversible P0 event ledger |
| gbrain | 0.20.4, local fork | Must be isolated from this project and compared with upstream |
| gbrain doctor | warnings, score 85 | Global state is not a valid Gate A environment |
| Git repository | absent in this workspace | Must be initialized before implementation commits |

## Main Topic Clusters

| Cluster | Representative file | Confidence |
|---|---|---|
| Product positioning and success gates | [[OSBORN Brain - 完整规格书 v1.1（对抗审计优化版）]] | high |
| Architecture and security corrections | [[2026-07-17-OSBORN-Brain-v1.0-对抗审计报告]] | high |
| ADRs and verification queue | [[Review_Queue]] | high |
| Implementation and verification | [[OSBORN Brain - Master Implementation Plan]] | high |

## Structural Problems

1. No code/test/tooling foundation exists.
2. The workspace is not a Git repository although Git is part of the content authority design.
3. P0a evidence artifacts and capability fixtures do not exist.
4. The current global gbrain configuration points at unrelated prior Vault state and a disconnected database.
5. Product gates mix immediate engineering work with longitudinal requirements such as 14 active days; these need separate evidence tracking.

## Metadata and Linking Problems

- `AGENTS.md` intentionally has no frontmatter and is excluded from corpus normalization.
- Existing curated artifacts have valid YAML.
- The strategy note links to the audit by basename; the target exists.
- No project index existed before this audit.

## Top Priority Tasks

| Rank | Task | Reason | Gate |
|---:|---|---|---|
| 1 | Initialize isolated Git/Bun/test foundation | Every later task depends on reproducibility | P0a |
| 2 | Freeze a gbrain test commit and isolate `GBRAIN_HOME` | Global gbrain state is contaminated and dirty | P0a |
| 3 | Run PGLite lifecycle canary | macOS 26 hang risk is documented | P0a |
| 4 | Run Docker Postgres fallback canary | Required fallback must be proven, not asserted | P0a |
| 5 | Define canonical ID lifecycle contract tests | Rename/merge/delete are public invariants | P0a |
| 6 | Implement event ledger ADR and export contract | Cross-system consistency depends on it | P0a |
| 7 | Produce threat model and provider policy tests | Sensitive sources are explicitly deferred | P0a |
| 8 | Build 40 non-sensitive fixtures and 20 smoke questions | P0b needs deterministic evidence | P0b |
| 9 | Implement capture → materialize → index → query slice | Core value path | P0b |
| 10 | Implement feedback event and Today candidate | Completes the first learning loop | P0b |

## Recommended Next Batch

Implement only the foundation batch in [[OSBORN Brain - Master Implementation Plan]] Tasks F-01 through F-04, then stop at Checkpoint F for test and worktree review.

## Risks

- Upgrading the dirty global gbrain checkout could overwrite user changes; prohibited.
- Connecting to production PA or sensitive sources before policy tests would expand authority; prohibited.
- Marking P1 complete without 14 active days and at least 20 real cards would be false completion.
- P2/P3 are condition-triggered, not unconditional implementation tasks.

## Open Questions

No question blocks P0 foundation. Recommended defaults remain provisional and are recorded in [[Review_Queue]].

## Source Fidelity Notes

- [Source-derived] Counts and tool states come from the 2026-07-18 workspace and local diagnostic scan.
- [My inference] The global gbrain environment is unsuitable because its failures reference a different Vault and its source checkout is dirty.
- [Decision candidate] Use isolated local SQLite for P0 event evidence, then add PA Postgres in P1 without changing the event contract.

