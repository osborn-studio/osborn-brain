---
type: architecture_contract
status: reviewed
topic: OSBORN Brain manual supersede and projection convergence
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: append-only ledger, temporal projection, manual service, result schema, and failure-injection tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Timeline and Temporal Projection Contract]]"
  - "[[ADR-002 - Event Ledger and Deterministic Export]]"
  - "[[2026-07-18-C-06-manual-supersede]]"
tags:
  - "#osborn/brain"
  - "#supersede"
  - "#temporal"
  - "#architecture"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — Manual Supersede and Convergence Contract

## Status

**Accepted for C-06.** `acceptManualSupersede` and `rejectManualSupersede` are the authoritative user-action boundary. Both append explicit ledger events with user actor, reason, idempotency key, correlation ID, causation assertion, and canonical subject/predicate. `config/manual-supersede-result.schema.json` freezes their response.

No model may call the apply operation. C-07 shadow candidates remain a separate non-authoritative plane.

## Accept

Accept validates a fresh temporal checkpoint and an open prior assertion before append. One `supersede.accepted` event contains:

- prior assertion event ID;
- subject canonical ID and predicate;
- replacement JSON value and `valid_from`;
- direct canonical Markdown evidence;
- manual reason.

The event is the authority commit. During temporal rebuild, that one event closes the prior interval at the replacement `valid_from` and opens the replacement assertion with the supersede event ID. Projection code validates matching subject/predicate, causation, open prior state, later boundary, safe evidence, and non-overlap.

## Reject

Reject appends `supersede.rejected` with the same prior assertion identity, subject, predicate, user actor, and reason. It does not change truth intervals or require Markdown materialization. The temporal checkpoint still advances over the authoritative rejection event so freshness remains exact.

## Idempotency

The service checks an existing idempotency key before append. An exact retry returns the original event and may re-evaluate convergence. Reuse with changed command, value, evidence, reason, actor, time, correlation, or subject fails with `idempotency_conflict` and cannot consume another ledger offset.

This permits a caller to retry the accepted command after a Markdown worker advances its checkpoint: the authority event stays unchanged while the response moves from `projection_pending` to `converged`.

## Transaction and Failure Semantics

Atomicity exists only inside `timeline.sqlite`. Rebuild calculates the new interval model first and replaces rows plus checkpoint in one SQLite immediate transaction. Close and open therefore both commit or neither commits.

The ledger and projection are not one transaction:

1. append the authoritative supersede event;
2. return the committed event identity;
3. attempt temporal materialization;
4. compare temporal and Markdown checkpoints with the event offset;
5. return `converged` or `projection_pending`.

If temporal materialization fails after the ledger commit, the service does not misreport rollback. The event remains accepted, the previous temporal rows/checkpoint remain intact, and the response reports temporal pending. A later deterministic rebuild applies the same event.

## Convergence Response

Every result includes:

- command, authority state, append/duplicate status, event ID and offset;
- required event offset;
- temporal state and observed checkpoint;
- Markdown state and observed checkpoint;
- overall `converged | projection_pending`.

Accept requires both temporal and Markdown offsets to reach the event. Reject requires only temporal because it has no Markdown truth change. A checkpoint at or above the event proves the continuous worker consumed it; no cross-system atomic claim is made.

## Security Boundary

The service accepts only a user actor, bounded reason/metadata, strict canonical/event IDs, safe evidence path/anchor, valid UTC timestamps, canonical JSON, and a fresh temporal read model. It uses the append-only ledger interface and parameterized SQLite projection. Generated internal-only fixtures are the only C-06 content; sensitive source activation remains blocked.

## Verification

Failure-injection tests prove:

- one accepted event produces a half-open close/open boundary;
- before/after as-of queries select exactly one expected assertion;
- exact retry is idempotent and later checkpoint retry can report convergence;
- rejection is authoritative but interval-neutral;
- an SQLite trigger that aborts the replacement insert rolls back both close and open;
- after that failure, the prior row remains open at the old checkpoint and current-head reads return stale;
- an idempotency collision does not append.

## Limitations

C-06 provides a manual API boundary, not a multi-user UI. Markdown/outbox materialization is represented by an external continuous checkpoint; a real worker/UI is conditional on later product gates. C-07 may generate shadow candidates but cannot call this accepted-event path automatically.
