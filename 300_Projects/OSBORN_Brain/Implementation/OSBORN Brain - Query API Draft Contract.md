---
type: architecture_contract
status: reviewed
topic: OSBORN Brain Query API draft
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: OSBORN Brain v1.1 section 2.9 and B-07 executable contract tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[ADR-006 - Query API v1]]"
  - "[[OSBORN Brain - gbrain Adapter Contract]]"
  - "[[OSBORN Brain - Threat Model and Provider Policy]]"
  - "[[2026-07-18-B-07-query-api-draft]]"
tags:
  - "#osborn/brain"
  - "#architecture"
  - "#query"
  - "#citation"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — Query API Draft Contract

## Status

**Historical B-07 draft; superseded by [[ADR-006 - Query API v1]] after Engineering Gate B.** The executable boundary remains `OsbornQueryService`, and the stable machine response is `config/query-response.schema.json`. This document retains the rationale and observed amendments that led to the frozen v1 contract.

B-07 is local and extractive. It does not call a query model, provider, tool, URL, connector, or raw source. Its answer text is assembled only from exact adapter excerpts that resolve to authorized active canonical content and an openable deterministic Markdown line span.

**B-08 amendment:** the raw natural-language question is deterministically converted to at most 16 quoted non-stopword terms joined by explicit `OR` before the adapter call. This closes the observed `websearch_to_tsquery` strict-AND gap without a provider or model. A single sentinel term is preserved unchanged, and punctuation/operator text is neutralized.

## Request

The service requires:

- a trimmed question;
- current validated Canonical Registry and accepted content snapshots;
- the caller's explicit set of authorized canonical IDs;
- content Git commit, authoritative event offset, and projection build time;
- a valid trace ID;
- optional evidence maximum and minimum.

The default citation maximum is 12. A caller may expand the evidence ledger to 45, matching the product specification, but the answer body composes at most the first 12 evidence excerpts. `minimumEvidenceCount` is explicit and cannot exceed the requested citation maximum.

## Pipeline

```mermaid
flowchart LR
    Q["Question + authorization + snapshot"] --> F["Adapter freshness query"]
    F --> P["Active lifecycle and sensitivity filter"]
    P --> L["Exact deterministic Markdown line locator"]
    L --> C["Canonical citations"]
    C --> A["Supported, partial, or abstained response"]
```

The authorization list is enforced after retrieval and before any snippet enters the response. A deleted, merged-away, missing, path-mismatched, restricted, unauthorized, or P0-disabled sensitive result is omitted without exposing its title, path, canonical ID, or excerpt in a gap message.

## Response

```json
{
  "answer": "[1] Exact evidence excerpt",
  "answer_state": "supported",
  "citations": [
    {
      "canonical_id": "cnt_<ULID>",
      "path": "notes/example.md",
      "event_time": "2026-08-01",
      "mention_time": "2026-07-18T12:00:00.000Z",
      "anchor": "L21-L21",
      "support": "direct"
    }
  ],
  "gaps": [],
  "snapshot": {
    "content_commit": "<40 lowercase hex>",
    "event_offset": 42,
    "projection_built_at": "2026-07-18T12:05:00.000Z"
  },
  "trace_id": "trc_example"
}
```

| Answer state | Required condition |
|---|---|
| `supported` | At least the declared minimum of authorized, exact-line-locatable citations; no known omission gap |
| `partial` | At least one citation, but minimum evidence is unmet or another match was safely omitted |
| `abstained` | No citation, adapter non-`ok`, stale checkpoint, invalid projection offsets, or no locatable evidence |

An abstained response has `answer=""`, no citations, and at least one actionable generic gap. A supported response has a non-empty answer, at least one citation, and no gaps. A partial response has a non-empty answer, at least one citation, and at least one gap. The JSON Schema enforces these cross-field rules.

## Citation Discipline

Every emitted citation is resolved through all of the following:

1. adapter hit canonical ID is in the explicit authorization set;
2. Registry object is active and its current path equals the hit path;
3. accepted content snapshot exists and passes its content/provider-policy contract;
4. restricted content is always denied; sensitive content is denied unless the service's later gated option is explicitly enabled;
5. the normalized excerpt occurs byte-for-byte in deterministic rendered Markdown;
6. the citation anchor is the resulting one-based `Lstart-Lend` range;
7. citation event time is the explicit effective date when present, otherwise the canonical update time; mention time is the latest provenance capture time.

B-07 emits only `support=direct`. Contextual/conflicting support remains in the draft enum for observed future behavior but is not invented by this implementation. Duplicate chunks collapse to one canonical citation.

## Freshness and Failure

The request's event offset is passed to the adapter. `disconnected`, `stale`, `timeout`, `mapping_error`, and `error` all produce a generic abstention with empty citations. An adapter claiming `ok` is still rejected as stale when its required offset differs, its projection offset is behind, or any hit carries another projection offset. Raw adapter detail, gbrain IDs, subprocess output, stack traces, and content are never copied into gaps.

## Security Boundaries

- Retrieved text remains untrusted evidence; this service has no tool or provider capability.
- Provider credentials are neither accepted nor inherited by this API.
- Query input and trace metadata are validated and are not echoed in errors.
- Authorization/lifecycle/sensitivity omissions use generic messages, preventing forbidden-match disclosure.
- The response exposes canonical paths and IDs only for authorized active citations.
- B-07 does not cache answers or snippets, so deletion cache purge remains a later integrated Gate B/C-08 concern.

## Frozen and Deferred Boundary

Engineering Gate B froze the observed fields and cross-field rules without adding speculative status codes or temporal structures. Model synthesis, inference labels, emitted contextual/conflicting classification, multi-source completeness judgment, and as-of temporal evaluation remain P1 work and must not be inferred from the P0 extractive PASS. Any breaking response change requires v2; compatible optional additions require Schema, tests, and migration notes together.
