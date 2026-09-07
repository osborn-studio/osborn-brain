---
type: architecture_contract
status: reviewed
topic: OSBORN Brain one-step capture CLI
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: OSBORN Brain v1.1 P0 capture and provider-policy requirements
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[ADR-002 - Event Ledger and Deterministic Export]]"
  - "[[OSBORN Brain - Markdown Materialization Contract]]"
  - "[[OSBORN Brain - Threat Model and Provider Policy]]"
tags:
  - "#osborn/brain"
  - "#architecture"
  - "#capture"
  - "#cli"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — Capture CLI Contract

## Status

**Accepted for B-05.** The executable command is `brain capture`, implemented by `src/cli/brain.ts` and `src/capture/capture-service.ts`. Machine output is defined by `config/capture-result.schema.json`.

## Command

```text
brain capture --text "..." [--title "..."] [--idempotency-key key]
              [--runtime-dir /absolute/path] [--sensitivity internal] [--json]
```

When `--text` is absent, the command reads standard input. Title defaults to the first non-empty line. Runtime defaults to the absolute `./runtime` directory. P0 accepts only `internal`; `public`, `sensitive`, and `restricted` fail with exit code 2. Thus omission can never accidentally publish content.

## Authoritative Flow

```mermaid
flowchart LR
    I["Validate text, policy, and secret patterns"] --> C["append capture.received"]
    C --> E["append canonical.created"]
    E --> R["rebuild SQLite Registry"]
    R --> M["materialize deterministic Markdown"]
    M --> O["return canonical ID and checkpoints"]
```

The CLI does not write Markdown first and backfill authority later. A partial failure after either append is recoverable: the same retry key returns the original capture event; the canonical create key is derived from the persisted canonical ID; Registry and Markdown are rebuilt projections.

## Idempotency

If no key is supplied, the client derives:

```text
capture:sha256:<hash of normalized title, text, and internal sensitivity>
```

Normalization converts line endings and trims only outer whitespace. Exact logical retries therefore reuse the same key. An explicit key must satisfy the A-06 idempotency-key grammar.

The first event stores the issued canonical ID. Concurrent or later retries use the event returned by the unique ledger key, not a newly proposed ID. `canonical.created` uses `canonical:create:<canonical_id>`. A successful first capture therefore creates exactly two events; every duplicate returns those original event IDs and consumes no offset.

## Classification and Defaults

| Field | P0 value |
|---|---|
| canonical type | `source` |
| sensitivity | `internal` |
| provider policy | `local_only` |
| maturity | `seed` |
| review state | `not_reviewed` |
| confidence | `low` |
| path | `inbox/<normalized-title>-<ID-suffix>.md` |
| provenance channel | `manual` |

The capture body is untrusted data. It is stored only after empty/size/NUL checks, the internal-only policy gate, and the same deterministic high-confidence secret scan used by B-04.

## Output and Exit Codes

JSON mode returns:

```json
{
  "status": "captured",
  "canonical_id": "cnt_<ULID>",
  "capture_event_id": "evt_<ULID>",
  "canonical_event_id": "evt_<ULID>",
  "path": "inbox/example-1234abcd.md",
  "sensitivity": "internal",
  "source_event_offset": 2,
  "registry_checksum": "sha256:<64 lowercase hex>"
}
```

| Exit | Meaning |
|---:|---|
| 0 | captured or idempotent duplicate; projections converged |
| 2 | input, policy, argument, or safety validation failure |
| 1 | unexpected storage/materialization failure |

Errors never echo capture text. Human mode prints only status, canonical ID, and generated path.

## Operational Boundaries

- Runtime paths are absolute, non-root, and cannot be an existing symlink or file.
- SQLite ledger and Registry plus generated Markdown live under the isolated runtime directory.
- B-05 does not ingest files, URLs, private connectors, or `sensitive`/`restricted` material.
- B-05 does not call gbrain; B-06 consumes the already materialized projection.
- The CLI result reports the event and Registry checkpoints, not false downstream search freshness.

## Verification

Service tests prove two calls create only two ledger events and identical IDs/checksums, and that rendered Markdown is `internal`, never `public`. CLI subprocess tests cover valid, four duplicates, empty input, restricted input, machine-schema validation, non-echoing errors, and a measured five-run median below 15 seconds. Secret-like input is rejected before the runtime directory exists.
