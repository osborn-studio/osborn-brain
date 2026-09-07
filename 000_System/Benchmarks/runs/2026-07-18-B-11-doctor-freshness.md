---
type: benchmark_run
status: reviewed
topic: OSBORN Brain doctor and freshness
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: read-only SQLite, fake/real frozen gbrain doctor, service, Schema, and CLI tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Doctor and Freshness Contract]]"
  - "[[OSBORN Brain - Doctor and Freshness Runbook]]"
  - "[[2026-07-18-B-06-gbrain-adapter]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#health"
  - "#freshness"
curation_version: osborn-vault-curator-v0.3.1
---

# B-11 — Doctor and Freshness

## Result

**PASS.** OSBORN now has a read-only `brain doctor` command with strict JSON and human modes. Green requires exact ledger/projection offset equality and eight mandatory frozen-engine checks. Stale, ahead, disconnected, timeout, malformed, and failed states are explicitly red and always link to a repository runbook.

## Evidence

| Control | Observed result |
|---|---|
| Content snapshot | exact Git commit or `content_commit_unavailable` |
| Ledger | actual SQLite head read through a read-only connection |
| Freshness | equal=`fresh`; behind=`stale`; ahead=`invalid`; missing=`disconnected` |
| Engine | fake is replaceable; real synchronized frozen PGLite full doctor returns `ok` |
| Mandatory checks | all 8 observed `ok` in the real isolated fixture |
| Optional warnings | bounded count only; no raw message retained |
| JSON | strict `doctor-report-v1` Schema |
| Human | same state fields plus actionable fixed runbook path |
| Redaction | malicious secret-shaped detail replaced; raw paths/output never rendered |
| Exit behavior | green `0`, red `1`, invalid arguments `2` |

The disconnected CLI test still opens a real one-event ledger read-only and reports offset `1`, while projection and engine remain explicitly disconnected. The real engine test syncs generated Markdown into an empty isolated home, verifies the frozen upstream, runs the full doctor under a hard timeout, and exposes only closed check states.

## Verification

- Targeted B-11 suite: 8 tests, 52 assertions, 0 failures, including the existing adapter contract with the new real doctor probe.
- Full `bun run verify`: 97 tests, 402 assertions, 78 Markdown documents, 12 JSON Schemas, 0 failures.
- Documentation and JSON Schema checks pass.

## Decision

B-11 is complete. B-12 must consume this report after the empty-runtime rebuild; any red issue blocks Gate B. The command diagnoses and links recovery but intentionally performs no implicit repair.

## Self-Evaluation

Self-evaluation bias risk is **HIGH** because the wrapper and acceptance tests share an author and one local machine. The real engine probe materially reduces fake-only risk, but does not cover disk failure, process crash during doctor, multi-process ledger writers, or another OS. Gate B must retain machine evidence from a newly created runtime and repeat protected-global-state checks.
