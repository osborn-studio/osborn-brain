---
type: evaluation_contract
status: reviewed
topic: OSBORN Brain fail-closed Gate C decision
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: frozen P1 regression, C-08 security canary, C-09 real-value evaluator, and Gate C schema
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Longitudinal Value Observation Contract]]"
  - "[[OSBORN Brain - Security Deletion Canary Contract]]"
  - "[[2026-07-18-C-10-gate-c-stop-report]]"
tags:
  - "#osborn/brain"
  - "#gate"
  - "#evaluation"
  - "#stop-condition"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — Gate C Decision Contract

## Status

**Decision contract accepted; current decision is `STOP_AT_RETRIEVAL_CAPTURE`.** `bun run gate:c` reruns the locked P1 regression and the isolated C-08 security canary, reads only the production C-09 observation path, and emits `osborn-gate-c-report-v1`. It exits zero only for `PASS_TO_P2`; every stop result exits one.

This is a scope-control decision, not a claim that the project has failed permanently. While C-09 is waiting, “stop” means do not add candidate types, connectors, P2 integrations, or P3 UI. Capture, retrieval, and real observation may continue.

## Inputs

Gate C has three independent inputs:

1. **Regression, temporal, and citation:** the C-03 answer candidate and 40-note corpus must remain hash-locked; all 44 new P1 cases must pass, including 8 temporal and 7 injection-supported cases with exact target citations. The prior 20 P0 development questions remain the accepted Gate B baseline, producing 64 registered questions total and 32 held-out.
2. **Security and deletion:** C-08 must pass all eight final non-retrieval layers with zero cloud callbacks, tool callbacks, and secret disclosures.
3. **Longitudinal value:** C-09 must return `PASS` from at least 14 active days and 20 real cards. `WAITING`, `ITERATE`, and `STOP` all block P2.

C-05's authoritative interval projection and stale behavior remain the implementation contract behind the temporal cases. The Gate C percentage is synthetic engineering evidence and does not replace C-09's real product observation.

## Decisions

### `PASS_TO_P2`

Requires all of the following with an empty reason list:

- locked regression status `PASS`;
- temporal accuracy ≥0.90;
- citation support rate ≥0.95;
- security status `PASS`, 8/8 deletion layers, and zero cloud/tool/secret counters;
- longitudinal decision `PASS`.

Only this result sets `p2_authorized=true`. It allows conditional P2 integration tasks, not automatic deployment or unrestricted connector expansion.

### `STOP_AT_RETRIEVAL_CAPTURE`

Any engineering failure or non-PASS longitudinal state selects the stop branch. The report then fixes:

```json
{
  "p2_authorized": false,
  "allowed_capabilities": ["capture", "retrieval"],
  "blocked_capabilities": ["new_candidate_types", "new_connectors", "p2", "p3"]
}
```

Reasons are machine-bounded and explicit: regression, temporal, citation, or security failure; or longitudinal waiting, iterate, or stop.

## Current Accepted Decision

The 2026-07-18 run reports:

- regression PASS, 64 registered / 32 held-out, candidate locked;
- temporal 8/8 = 1.00 against a 0.90 threshold;
- citation 15/15 = 1.00 against a 0.95 threshold;
- C-08 security PASS, deletion 8/8, cloud/tool/secret counters all zero;
- C-09 `WAITING`, 0/14 active days and 0/20 real cards;
- `STOP_AT_RETRIEVAL_CAPTURE`, `p2_authorized=false`, exit code 1.

The stop reason is exactly `longitudinal_waiting`. Engineering PASS values cannot cancel a missing real-time input.

## Re-Evaluation

Gate C may be rerun after new same-day C-09 receipts. The candidate lock and security canary rerun every time. A changed answer candidate invalidates the held-out lock and requires a new candidate/held-out rotation; it cannot reuse the accepted hidden set for tuning.

If C-09 returns `ITERATE`, repair ranking or interaction inside the current scope. If it returns `STOP`, remain at capture/retrieval and reassess the product thesis. Only a genuine C-09 `PASS` can make a later Gate C run eligible to authorize P2.

## Self-Evaluation

Self-evaluation bias risk is **HIGH** for the synthetic temporal/citation/security evidence. The value input is protected from substitution by remaining empty rather than treating tests as real. The most important current result is therefore the fail-closed stop behavior, not the favorable engineering percentages.
