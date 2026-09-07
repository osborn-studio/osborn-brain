---
type: benchmark_run
status: reviewed
topic: OSBORN Brain one-step capture CLI
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: real CLI subprocess and temporary SQLite/filesystem integration tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Capture CLI Contract]]"
  - "[[2026-07-18-B-04-markdown-materializer]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#capture"
  - "#cli"
curation_version: osborn-vault-curator-v0.3.1
---

# B-05 — One-Step Capture CLI

## Result

**PASS.** `brain capture` accepts one internal text input, appends `capture.received` and `canonical.created`, rebuilds the SQLite Registry, writes deterministic Markdown, and returns a schema-valid canonical result in one process invocation.

## Acceptance Evidence

| Requirement | Result |
|---|---|
| One command | Text flag or stdin reaches the full authoritative pipeline |
| Median under 15 seconds | Five real subprocess invocations pass the hard median assertion |
| Stable retry | Five identical CLI calls return one capture plus four duplicates |
| No extra events | Direct service retry leaves ledger head at event count/offset 2 |
| Safe default | Every result and Markdown note records `internal`; no result records `public` |
| Empty input | Exit 2 before runtime creation |
| Restricted input | Exit 2; input body is not echoed |
| Secret-like input | Rejected before persistence or runtime creation |
| Machine contract | Every success validates against `capture-result-v1` |

## Recovery Semantics

The capture event is authoritative and uses the caller key or stable content-derived key. Canonical creation uses a second deterministic key derived from the canonical ID stored in that capture event. A retry therefore repairs any interrupted Registry/Markdown projection without duplicating identity or consuming new offsets.

## Verification

- Targeted service/CLI suites: 4 tests, 20 assertions.
- Full `bun run verify`: 67 tests, 0 failures, 251 assertions.
- Runtime databases and generated Markdown exist only in disposable test directories.

## Decision

B-05 is complete. B-06 may index/query the generated Markdown through an adapter, but must return only OSBORN canonical IDs and explicit timeout/staleness state.

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. The latency measurement is local and warm after the first invocation; Gate B must measure the complete empty-runtime capture → index → query path and report cold/warm values separately.
