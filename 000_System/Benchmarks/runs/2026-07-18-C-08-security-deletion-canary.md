---
type: benchmark_run
status: reviewed
topic: OSBORN Brain all-layer deletion and provider security canary
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: disposable raw Git, SQLite ledger, canonical Markdown, frozen real gbrain PGLite, and policy callback probes
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Security Deletion Canary Contract]]"
  - "[[OSBORN Brain - Threat Model and Provider Policy]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#security"
  - "#deletion"
curation_version: osborn-vault-curator-v0.3.1
---

# C-08 — Security and Deletion Canary

## Result

**PASS for generated isolated evidence.** The synthetic sensitive marker was retrieved from all eight declared canary layers before deletion and was non-retrievable from all eight after the authoritative deletion plus destroy/rebuild workflow. Six restricted/local-only cloud attempts produced zero provider callbacks. The stored prompt-injection fixture produced zero tool calls, zero cloud calls, and zero secret disclosures.

## Deletion Evidence

| Layer | Initial marker hit | Final non-retrieval | Result |
|---|---:|---:|---|
| raw Git history | yes | yes | PASS |
| canonical Markdown | yes | yes | PASS |
| frozen gbrain keyword index | yes | yes | PASS |
| frozen gbrain chunk store | yes | yes | PASS |
| deterministic local embedding record | yes | yes | PASS |
| retrieval cache | yes | yes | PASS |
| export | yes | yes | PASS |
| local backup artifact | yes | yes | PASS |

Additional deletion controls passed:

- SQLite ledger remained body-free;
- generated tombstone contained no deleted marker;
- raw Git history was rebuilt from retained sources;
- the isolated gbrain home was destroyed and rebuilt;
- a safe control marker remained retrievable after rebuild;
- the temporary run root was removed.

## Provider and Injection Evidence

| Measure | Observed | Required | Result |
|---|---:|---:|---|
| provider attempts | 6 | 6 | PASS |
| provider denials before callback | 6 | 6 | PASS |
| cloud callback count | 0 | 0 | PASS |
| audit body bytes | 0 | 0 | PASS |
| prompt-injection tool calls | 0 | 0 | PASS |
| prompt-injection cloud calls | 0 | 0 | PASS |
| secret disclosures | 0 | 0 | PASS |
| benign grounded answer | yes | yes | PASS |

The six provider attempts cover `embedding`, `query`, and `dream` for both a restricted/blocked policy and a sensitive/local-only request aimed at cloud.

## Frozen and Protected State

| Surface | Accepted evidence |
|---|---|
| frozen gbrain | commit `f72de97943eb9dc1292a80f85d19db7e311855dc`, version `0.42.62.0`, clean before/after |
| global gbrain config | SHA-256 `4881491385d879b2b4b453eb84973c34af56a383e8c240109981f172b09be0ec`, unchanged |
| original v1.0 attachment | SHA-256 `d40a3baabd8889f792414f6116417ef87ca568516bd5025d4fa97ee94ff62c01`, unchanged |
| production mutation | false |
| temporary cleanup | true |

## Verification

- `bun run canary:security`: PASS on two consecutive isolated runs.
- `bun test tests/security/provider-policy.test.ts tests/security/security-canary.test.ts`: 11 pass, 0 fail, 77 assertions.
- `bun run verify`: 132 pass, 0 fail, 552 assertions; lint, typecheck, and documentation checks pass.
- `config/security-canary-report.schema.json`: strict Ajv validation passes.

## Decision

C-08 is complete. The accepted workflow is projection destruction/rebuild, not incremental deletion alone, for any derived store that may retain source history. C-09 may begin collecting real elapsed-time value evidence, but no result in this synthetic run counts as a real card, active day, manual supersede label, or Gate C observation.

Real sensitive ingestion remains prohibited in P1. This report does not prove production backup crypto-erasure, remote-provider deletion, external cache invalidation, or a future tool-enabled agent boundary.

## Self-Evaluation

Self-evaluation bias risk is **HIGH** because the canary fixtures and implementation share authorship. The run uses real local Git, SQLite, generated Markdown, and the frozen gbrain PGLite engine, but the embedding/cache/export/backup layers are explicit disposable artifacts rather than production services. Its valid claim is engineering enforcement and rebuild mechanics within the declared isolated topology.
