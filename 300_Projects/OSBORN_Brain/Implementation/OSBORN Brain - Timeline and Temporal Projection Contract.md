---
type: architecture_contract
status: reviewed
topic: OSBORN Brain authoritative temporal projection and timeline CLI
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: frozen gbrain capability matrix, append-only event ledger, SQLite projection, and CLI tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[2026-07-18-A-04-gbrain-capability-matrix]]"
  - "[[ADR-002 - Event Ledger and Deterministic Export]]"
  - "[[2026-07-18-C-05-timeline-temporal-projection]]"
tags:
  - "#osborn/brain"
  - "#timeline"
  - "#temporal"
  - "#architecture"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — Timeline and Temporal Projection Contract

## Status

**Accepted for C-05.** `SQLiteTemporalProjection` is the rebuildable OSBORN-owned as-of truth projection, and `brain timeline` is its local CLI reader. `config/timeline-result.schema.json` freezes the public result.

The frozen gbrain timeline index remains the preferred general derived timeline/search surface. A-04 proved its add/read/extraction behavior, but also proved that DB-only timeline events disappear on an empty rebuild and that effective-date filters do not implement historical truth or supersede. C-05 therefore adds only the missing authoritative interval projection; it does not build another search engine, graph, or generic timeline index.

## Authority and Events

Temporal assertions derive from the append-only ledger. They are never manually edited in `timeline.sqlite`.

An accepted assertion uses `decision.accepted` with a strict `temporal_assertion` payload:

```json
{
  "temporal_assertion": {
    "subject_canonical_id": "cnt_...",
    "predicate": "project.scope",
    "value": "capture-and-retrieval",
    "valid_from": "2026-06-25T00:00:00.000Z",
    "evidence": {
      "canonical_id": "cnt_...",
      "path": "decisions/source.md",
      "anchor": "L20-L22"
    }
  }
}
```

The accepted ledger event ID becomes both assertion ID and evidence event ID. A `decision.reversed` event may close it with an exact assertion event ID and `valid_to`. Payloads with missing/unknown fields, invalid canonical IDs, unsafe paths, invalid anchors/timestamps, mismatched aggregates, unknown reversals, double close, or overlapping intervals fail the rebuild before database replacement.

## Interval Semantics

Intervals are half-open: `[valid_from, valid_to)`. Therefore a successor beginning exactly at its predecessor's `valid_to` is the only zero-gap boundary transition. For one subject and predicate, overlapping accepted truth intervals are rejected.

The SQLite read model stores canonical JSON values, canonical subject/evidence IDs, Markdown path/line anchor, opened/closed ledger offsets, and a singleton checkpoint. The checkpoint contains event count, exact last offset, assertion count, and deterministic SHA-256 over sorted normalized rows.

## Rebuild and Freshness

Rebuild takes a fixed continuous ledger head, reads exactly offsets `1..head`, projects in memory, validates all intervals, and replaces assertion rows plus checkpoint in one SQLite transaction. An invalid stream or temporal event leaves the prior projection unchanged.

Every query declares `requiredEventOffset`. The projection answers only when its checkpoint equals that offset exactly. Missing, behind, or ahead checkpoints return:

- `state=stale`;
- no assertion values or evidence;
- required and observed offsets;
- one fixed rebuild gap.

This exact equality prevents a newer projection from silently answering an older snapshot and prevents a lagging projection from presenting stale truth.

## As-of Result

A fresh query requires canonical subject, bounded predicate, explicit UTC `as_of`, and ledger head. It returns:

- `supported` with one or more assertions and canonical evidence;
- `empty` with an explicit no-support gap;
- `stale` with no values and an exact checkpoint gap.

Evidence contains ledger event ID, source canonical ID, current Markdown path, and exact line span. The result never exposes a gbrain page, chunk, or database ID.

## CLI

The local command is explicit and read-fail-closed:

```text
brain timeline \
  --runtime-dir /absolute/runtime \
  --canonical-id cnt_... \
  --predicate project.scope \
  --as-of 2026-07-18T00:00:00.000Z \
  --rebuild \
  --json
```

`--rebuild` materializes from `ledger.sqlite` before the query. Without it, the CLI compares the existing `timeline.sqlite` checkpoint with the live ledger head. Supported and empty results exit zero; stale exits one; invalid arguments exit two. Human output includes interval and canonical evidence but never raw database paths.

## Security Boundary

All SQLite values use bound parameters. Database paths must be absolute and non-root; evidence paths are relative Markdown paths without traversal. Predicates, canonical/event IDs, anchors, timestamps, and arbitrary JSON values are bounded and validated. C-05 uses generated internal-only evidence; real sensitive sources remain disabled until C-08 and the later P2 activation decision.

## Limitations

C-05 supports accepted and reversed historical truth. It does not claim that two ledger appends are atomic, nor that Markdown and SQLite commit together. C-06 adds one authoritative `supersede.accepted` event whose close/open materialization is transactional inside the temporal database, while cross-system convergence remains checkpointed and explicit.
