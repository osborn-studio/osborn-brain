---
type: architecture_contract
status: reviewed
topic: OSBORN Brain doctor and freshness
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: OSBORN Brain v1.1 sections 2.12 and 4.6 plus B-11 executable tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - gbrain Adapter Contract]]"
  - "[[OSBORN Brain - Doctor and Freshness Runbook]]"
  - "[[2026-07-18-B-11-doctor-freshness]]"
tags:
  - "#osborn/brain"
  - "#architecture"
  - "#health"
  - "#freshness"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — Doctor and Freshness Contract

## Status

**Accepted for B-11.** `brain doctor` emits `config/doctor-report.schema.json` in JSON mode or a fixed human rendering. The report is a read-only diagnostic: it never creates a ledger, repairs a database, initializes gbrain, mutates Markdown, or exposes raw engine output.

## Inputs

The command resolves:

1. the current project Git commit;
2. the authoritative event offset from a read-only `ledger.sqlite` connection;
3. the OSBORN projection offset from the isolated adapter checkpoint;
4. the frozen gbrain doctor result under a credential-cleared environment;
5. a UTC check time and the fixed repository runbook path.

Missing paths are explicit disconnected states. Unsafe symlinks, malformed databases/checkpoints, upstream mismatch, timeouts, non-JSON doctor output, and invalid check shapes fail closed without copying their raw detail.

## Green Rule

The report is `green` only when all conditions are true:

- content commit is exactly 40 lowercase hexadecimal characters;
- event ledger is readable and has a nonnegative continuous head offset;
- projection offset exists and exactly equals the event offset;
- engine doctor state is `ok`;
- all eight required gbrain checks are `ok`.

Projection behind the ledger is `stale` with a positive `lag_events`. Projection ahead is `invalid`, never negative lag. Missing either offset is `disconnected`. Every non-green report is `red`; there is no ambiguous yellow state.

Optional gbrain warnings remain a numeric count and do not override eight green mandatory checks. The upstream health score and free-form messages are deliberately not treated as OSBORN authority.

## Required Checks

The frozen required set is:

```text
connection, pgvector, rls, schema_version,
integrity, jsonb_integrity, frontmatter_integrity,
source_routing_health
```

Each is normalized to `ok`, `warn`, `fail`, or `missing`. A duplicate/missing/unknown-shaped required check, a nonzero doctor exit, or any required state other than `ok` is red.

## Output and Redaction

Both renderers contain only commit, offsets, calculated lag/freshness, closed engine/check states, bounded warning count/duration, safe generic detail code, fixed issue codes, check time, and the runbook path.

They never include runtime/home/upstream paths, command arguments, stdout/stderr, engine messages, note titles/bodies, database URLs, environment values, credentials, or stack traces. An invalid detail code is replaced with `engine_doctor_error`.

JSON mode is one compact object. Human mode starts with `OSBORN Brain doctor: GREEN|RED` and lists the same authoritative fields. Green exits `0`, red exits `1`, and invalid arguments exit `2`.

## Engine Isolation

`GbrainCliAdapter.doctor` checks the same frozen version/commit as sync/query, uses the existing project-local isolated home, clears model/database credentials through the B-06 command environment, applies a 120-second hard timeout, and retains no raw output. It does not use or repair the global gbrain state.

## Verification

Tests cover exact green equality, stale lag, projection ahead, ledger/engine disconnect, required check failure, malicious detail redaction, JSON Schema, both render modes, CLI exit behavior, actual read-only SQLite head inspection, fake engine replacement, and a real full doctor against the synchronized frozen PGLite fixture.

B-12 must call the doctor after its full projection rebuild and treat any red result as a failing Gate B assertion.
