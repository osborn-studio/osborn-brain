---
type: adr
status: accepted
topic: OSBORN Brain Query API v1
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: OSBORN Brain v1.1 section 2.9 and Engineering Gate B observed output
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Query API Draft Contract]]"
  - "[[OSBORN Brain - Engineering Gate B Contract]]"
  - "[[2026-07-18-B-12-gate-b-report]]"
tags:
  - "#osborn/brain"
  - "#architecture"
  - "#query"
  - "#citation"
curation_version: osborn-vault-curator-v0.3.1
---

# ADR-006 — Query API v1

## Decision

**Accepted from Engineering Gate B evidence.** `config/query-response.schema.json` is the stable Query API v1 response contract. The frozen top-level fields are `answer`, `answer_state`, `citations`, `gaps`, `snapshot`, and `trace_id`; unknown fields fail validation.

The request remains an internal typed service input because authorization, Canonical Registry state, accepted content snapshots, and freshness checkpoints are trusted server-side capabilities, not client-supplied public data.

## Stable Response Semantics

| Field | v1 guarantee |
|---|---|
| `answer` | Empty only for abstention; otherwise bounded evidence-derived text |
| `answer_state` | Exactly `supported`, `partial`, or `abstained` |
| `citations` | Authorized active canonical ID, current Markdown path, event/mention times, exact line anchor, and support class |
| `gaps` | Empty for supported; non-empty and generic for partial/abstained |
| `snapshot` | Content Git commit, authoritative event offset, and projection build time |
| `trace_id` | Caller-provided validated opaque correlation identifier |

Cross-field rules are normative: supported has an answer and at least one citation with no gaps; partial has an answer, citation, and gap; abstained has an empty answer, no citations, and at least one gap. The API fails closed on stale, disconnected, timed-out, mismatched, deleted, restricted, sensitive-disabled, unauthorized, or unlocatable evidence.

## Citation and Planner Boundary

Every emitted citation resolves through OSBORN canonical identity and an exact openable Markdown line range. Projection-native IDs are never public. P0 emits `support=direct` only. `contextual` and `conflicting` remain reserved enum values from the product contract, but their presence in the Schema is not a claim that the P0 producer can infer them.

The v1 P0 implementation is provider-free and extractive. Its deterministic planner selects at most 16 sanitized non-stopword terms and joins multiple quoted terms with explicit `OR`; it does not call a model or connector. Query text remains untrusted input and retrieved text remains evidence, never instructions.

## Gate B Basis

The accepted run proved:

- 20 fixed questions in both routing and full modes: 40/40 passed;
- routing recall, citation file support, and citation openability: 1.0 each;
- ten preselected full-mode local queries: 10/10 citation-supported or explicit abstention;
- a fully empty ledger/Registry/Markdown/PGLite rebuild retained citation behavior and deletion non-retrieval;
- recovered doctor state was green at event/projection offset 61 with all eight required checks.

No additional field was required by the observed P0 outputs, so the smallest tested response was frozen instead of anticipating P1 temporal or synthesis needs.

## Compatibility Rules

- Removing or renaming a field, changing an enum/cross-field meaning, weakening citation/freshness rules, or changing an existing field type requires Query API v2.
- A compatible optional addition requires Schema, producer, consumer, fixture, documentation, and migration tests in the same change.
- Consumers must ignore no unknown v1 fields because the current Schema is closed; an expanded v1 Schema therefore requires coordinated consumer evidence before release.
- P1 may add a separate request schema or a v2 response, but cannot silently reinterpret v1.

## Deferred Work and Limits

The Gate B corpus is generated and the evaluator shares implementation authorship, so self-evaluation bias remains **HIGH**. P0 proves mechanics, not answer usefulness or semantic completeness. Held-out questions, as-of temporal answers, conflict classification, multi-source completeness, model synthesis, provider audit, and sensitive-source use remain P1 gated work. Real elapsed-time observations are not part of this engineering ADR and are never backdated.
