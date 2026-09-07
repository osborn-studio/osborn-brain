---
type: architecture_contract
status: reviewed
topic: OSBORN Brain Engineering Gate B
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: OSBORN Brain v1.1 Gate B and B-01 through B-11 executable contracts
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[ADR-006 - Query API v1]]"
  - "[[2026-07-18-B-12-gate-b-report]]"
  - "[[OSBORN Brain - Doctor and Freshness Runbook]]"
tags:
  - "#osborn/brain"
  - "#architecture"
  - "#benchmark"
  - "#recovery"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — Engineering Gate B Contract

## Scope

`bun run gate:b` is the reproducible P0 engineering gate. It proves the integrated local lifecycle and returns a strict `config/gate-b-report.schema.json` report with `gate_scope=p0_engineering`. It does not convert elapsed operating observations into engineering assertions.

The command uses only generated non-sensitive data, the frozen official gbrain checkout, project-local temporary state, and a read-only PA status check. It clears the runtime afterward and never modifies the protected global gbrain checkout/database, source attachment, PA repository, credentials, or real notes.

## Isolated Sequence

```mermaid
flowchart LR
    E["Empty runtime"] --> C["Capture"]
    C --> L["SQLite ledger"]
    L --> R["Canonical Registry"]
    R --> M["Markdown"]
    M --> G["Frozen PGLite"]
    G --> Q["Query API"]
    Q --> T["Today + feedback + undo"]
    T --> D["Delete + JSONL export"]
    D --> Z["Second empty rebuild"]
    Z --> H["Deletion query + doctor"]
```

The fixture path appends 56 canonical events for 40 balanced notes. Four feedback events advance the ledger to 60; one canonical deletion advances it to 61. The recovery path imports the checksum-chained JSONL into a second empty ledger and reconstructs Registry, Markdown, PGLite, and feedback state from authority.

## Blocking Engineering Checks

All eleven checks must pass; there is no weighted or partial gate:

1. runtime starts empty and is removed;
2. one-step capture reaches a citation-supported Query API response within 15 seconds;
3. 40-fixture ledger/Registry/materialization checksums and rename identity match;
4. the fixed 20-question routing/full smoke suite passes declared thresholds;
5. ten preselected full-mode local queries cite or abstain;
6. Today feedback and undo retain event history without changing Markdown;
7. checksum JSONL rebuild from empty preserves state and deletion non-retrieval;
8. doctor is fresh green with all eight engine checks;
9. a fresh repository verification passes;
10. Gate A protected-state and upstream checks revalidate;
11. PA remains clean and read-only.

An exception, invalid report, failed check, incomplete cleanup, dirty PA repository, or failed revalidation exits nonzero. The runner emits bounded machine evidence and suppresses raw engine errors, note content, secrets, and runtime paths.

## Operating Evidence Boundary

The machine report also exposes immutable pending counters: active-day canary 1/5 and maintenance observation 0/10. They are informational, not hidden and not blocking the engineering decision. Only genuine later days may advance them.

This separation authorizes P1 engineering after Gate B while keeping Gate C blocked until at least 14 real active days and 20 real cards. Neither threshold may be simulated or backdated.

## Reproduction

Run from the project root:

```bash
bun run gate:b
```

Success is exit code 0 plus a Schema-valid `status=PASS`, `runtime_started_empty=true`, `runtime_cleaned=true`, no failed check IDs, and 11 passed checks. Latencies are observations from the local machine, not universal performance promises.
