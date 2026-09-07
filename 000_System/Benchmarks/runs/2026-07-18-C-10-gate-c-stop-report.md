---
type: benchmark_run
status: reviewed
topic: OSBORN Brain Gate C stop-at-retrieval-capture decision
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: needs_user_decision
source: live Gate C aggregation of locked regression, isolated security canary, and empty production value evidence
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[OSBORN Brain - Gate C Decision Contract]]"
  - "[[2026-07-18-C-09-value-observation-waiting]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#gate"
  - "#review/needs-review"
curation_version: osborn-vault-curator-v0.3.1
---

# C-10 — Gate C Stop Report

## Decision

**`STOP_AT_RETRIEVAL_CAPTURE`; Gate C did not pass.** Engineering evidence is green, but the required longitudinal evidence is absent. P2 and P3 remain unauthorized. The command exits with code 1 by design.

## Machine Evidence

| Gate | Observed | Threshold | Result |
|---|---:|---:|---|
| registered regression questions | 64 | ≥60 | PASS |
| held-out questions | 32 | ≥30 | PASS |
| candidate/corpus lock | valid | valid | PASS |
| temporal regression | 8/8 = 1.00 | ≥0.90 | PASS |
| supported exact-citation cases | 15/15 = 1.00 | ≥0.95 | PASS |
| security deletion layers | 8/8 | 8/8 | PASS |
| restricted/local-only cloud calls | 0 | 0 | PASS |
| injection tool calls | 0 | 0 | PASS |
| secret disclosures | 0 | 0 | PASS |
| real active days | 0 | ≥14 | WAITING |
| real cards | 0 | ≥20 | WAITING |

The temporal/citation numerator comes from the 8 temporal plus 7 injection-supported C-03 cases. C-05 separately proves authoritative interval rebuild, evidence, and stale behavior. These are generated engineering results, not longitudinal value evidence.

## Scope Enforcement

```json
{
  "decision": "STOP_AT_RETRIEVAL_CAPTURE",
  "reasons": ["longitudinal_waiting"],
  "p2_authorized": false,
  "allowed_capabilities": ["capture", "retrieval"],
  "blocked_capabilities": ["new_candidate_types", "new_connectors", "p2", "p3"]
}
```

The system may continue capturing, retrieving, establishing a real Today delivery path, and collecting same-day C-09 receipts. It may not expand product scope while waiting.

## Verification

- `bun run gate:c`: emits a strict schema-valid stop report and exits 1.
- `bun test tests/gates/gate-c.test.ts`: 3 pass, 0 fail, 9 assertions.
- Negative tests prove regression/security failures stop even if longitudinal evidence is marked PASS.
- Positive decision test proves P2 authorization occurs only when every input, including longitudinal, passes.
- `bun run verify`: 139 pass, 0 fail, 572 assertions; 24 JSON Schemas compile.

## Task Conclusion

C-10 is complete because it produced the required continue/stop report and executed the stop branch specified by the master plan. This does **not** complete C-09, pass Gate C, start P2, or satisfy any real-time threshold.

## Self-Evaluation

Self-evaluation bias risk is **HIGH** for the favorable engineering rates. The stop decision itself has lower optimism risk because it refuses to infer product value from those rates and preserves the missing real facts as explicit zero counters.
