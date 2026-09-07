---
type: benchmark_run
status: reviewed
topic: OSBORN Brain deterministic Markdown materializer
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: golden file plus disposable raw/generated filesystem tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Markdown Materialization Contract]]"
  - "[[2026-07-18-B-03-canonical-registry-projection]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#markdown"
  - "#security"
curation_version: osborn-vault-curator-v0.3.1
---

# B-04 — Deterministic Markdown Materializer

## Result

**PASS.** Validated Registry state and accepted content snapshots now produce deterministic active Markdown or content-free tombstones in a dedicated generated root. No raw fixture or source path is opened for writing.

## Acceptance Evidence

| Requirement | Result |
|---|---|
| Byte-identical output | Two renders equal the checked-in golden file exactly |
| Schema-valid frontmatter | Active note and tombstone validate against dedicated JSON Schemas |
| Idempotent filesystem run | Repeated run returns the same manifest and active-note bytes |
| Raw/source immutability | Raw fixture checksum/content remains unchanged; overlapping roots are rejected |
| Rename/move | Old owned output disappears; new current path exists |
| Merge | Loser content disappears; tombstone points to survivor and contains no old body |
| Delete | Active content disappears; content-free identity tombstone remains |
| Secret gate | Private-key marker is blocked before output-root creation |
| Symlink confinement | Generated parent symlink aimed at raw data is rejected |
| Manual edit safety | Changed generated file is neither overwritten nor silently adopted |

## Projection Manifest

The manifest records source event offset, canonical Registry checksum, canonical ID, output kind/path, and file SHA-256. A later gbrain adapter can compare this checkpoint before reporting freshness. The manifest owns only generated paths whose bytes still match its checksum.

## Verification

- Targeted materializer suite: 5 tests, 25 assertions.
- Full `bun run verify`: 63 tests, 0 failures, 231 assertions.
- Markdown lint compiles six JSON Schemas, including the two materialization schemas.
- `.gitignore` excludes runtime databases; no generated runtime root is committed.

## Decision

B-04 is complete. B-05 may call the authoritative ledger/registry/materializer flow for one-step non-sensitive capture. It must not bypass idempotency, policy, secret scanning, or generated-root ownership.

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. The filesystem tests are real but single-process and run on one local filesystem. Gate B still must rebuild the full 40-note generated corpus into an empty Markdown/gbrain projection and prove deleted content does not return.
