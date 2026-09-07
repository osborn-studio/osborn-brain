---
type: product_contract
status: reviewed
topic: OSBORN Brain P1 Today brief budget
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: P0 Today contract, v1.1 card-budget rules, result schema, and executable tests
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - P0 Today Candidate Contract]]"
  - "[[2026-07-18-C-04-today-brief-budget]]"
tags:
  - "#osborn/brain"
  - "#today"
  - "#product-contract"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — P1 Today Brief Budget Contract

## Status

**Accepted for C-04.** `generateTodayBrief` is the additive P1 interface for a daily brief containing zero through three cards. The P0 `generateTodayCandidate` zero-or-one interface remains unchanged for Gate B compatibility.

`config/today-brief-result.schema.json` is the machine-readable output contract. The generator is provider-free and has no network, tool, persistence, or production-source dependency.

## Input

Every run declares:

- an exact UTC generation time and authoritative source-event offset;
- canonical registry and explicit authorized-ID set;
- card budget `0 | 1 | 2 | 3`;
- bounded candidates with canonical ID, current path, sensitivity, provenance, and category-specific qualification fields.

Candidate categories are fixed:

| Category | Candidate type | Eligibility |
|---|---|---|
| forgotten | explicit reminder | `remind_at` is inside the closed UTC today-through-seven-day window |
| contradiction | verified contradiction | detected no later than `now` and `verified=true` |
| gap | evidence gap | detected no later than `now`, actionable; time-critical gaps require a due time no later than the window end |

Restricted, unauthorized, deleted, stale-path, non-actionable, and unverified candidates are filtered. Sensitive candidates remain disabled unless the caller explicitly enables the already-defined sensitive-source gate.

## Budget and Ranking

The generator first chooses at most one representative per category, then applies the declared total budget. Input order never affects the result.

Within a category:

- forgotten selects the earliest due reminder, then canonical ID;
- contradiction selects severity `critical > high > medium > low`, then oldest detection and canonical ID;
- gap selects time-critical first, then earliest due time, oldest detection, and canonical ID.

Across categories, fixed priority tiers are:

1. time-critical gap;
2. high or critical verified contradiction;
3. forgotten;
4. lower-severity verified contradiction;
5. non-time-critical actionable gap.

Therefore a time-critical gap and high-severity contradiction deterministically displace forgotten when the total budget is constrained. They do not silently erase the decision: `decision.displacements` records selected card ID, displaced category, and one of two fixed reason codes.

## No Filler

The result reports raw eligible count, selected count, omissions from the per-category limit, and omissions from the total budget. It never manufactures a card to reach the configured budget. Budget zero, no eligible candidates, or only policy-filtered candidates produce the accepted empty state and message `今天没有值得打扰你的内容`.

## Card Contract

Every selected card contains:

- stable card ID derived from category, canonical ID, and normalized trigger time;
- canonical ID and current Markdown path;
- category, kind, trigger time, severity, and time-critical flag;
- grounded reason code, deterministic priority tier, and UTC window;
- sorted source-event provenance;
- fixed actions: open source, mark acted, snooze, dismiss.

No dynamic salience, hidden decay, inferred stability, or filler score is stored in source frontmatter.

## Failure and Security Boundary

Malformed time, budget, candidate metadata, category/kind pairing, provenance, path, sensitivity, authorization, and duplicate category/canonical inputs fail closed. Titles and source URLs pass the existing secret-like-content guard. The generator never retrieves source body text and cannot trigger tools from candidate content.

## Verification

`tests/today/today-brief.test.ts` proves:

- three cards maximum and one per category;
- deterministic order independent of input order;
- explained risk displacement at budget two;
- valid budgets zero through three;
- empty/no-filler behavior;
- authorization, deletion, sensitivity, verification, and actionability filtering;
- output conformance to the P1 JSON Schema.

## Limitations

C-04 proves selection mechanics, not usefulness. The generator accepts precomputed verified contradictions and actionable gaps; C-05 through C-07 establish temporal facts, manual supersede, and shadow promotion evidence. C-09 must measure real cards over real active days before Gate C can pass.
