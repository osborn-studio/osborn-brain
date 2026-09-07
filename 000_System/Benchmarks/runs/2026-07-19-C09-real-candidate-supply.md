---
type: benchmark_run
status: passed
topic: OSBORN Brain C-09 genuine source candidate supply
project: OSBORN_Brain
created: 2026-07-19
updated: 2026-07-19
confidence: high
review_state: approved
source: 20-file process_batch, pinned source hashes, runtime ledger, and Today dry-run
related:
  - "[[2026-07-18-C-09-value-observation-waiting]]"
  - "[[2026-07-18-C-09-today-delivery-path]]"
  - "[[2026-07-19-C09-real-candidates]]"
  - "[[OSBORN Brain - Today Delivery Runbook]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#today"
  - "#vault-curation"
curation_version: osborn-vault-curator-v0.7
---

# C-09 — Genuine Source Candidate Supply

## Result

**PASS for supply, not product value.** Twenty non-secret governance/project/index notes from the
real OSBORN Vault were reviewed under `process_batch`. Their exact source paths and SHA-256 values
are pinned in the batch catalog. The source Vault remained read-only.

The provisioner captured 20 bounded derivative records through the authoritative Brain ledger,
retained the already-shown candidate, and produced a 21-candidate runtime snapshot at ledger offset
43. The new batch uses only existing types: six `explicit_reminder` candidates and fourteen
`evidence_gap` candidates. Card budget is two.

## Safety and Fidelity

- every source path is relative, normalized, confined below the named Vault root, and not a symlink;
- all 20 hashes are checked before the first ledger write;
- source bodies are not copied into Telegram-facing cards;
- financial and relationship details are omitted from titles;
- stale/uncertain source state is phrased as a decision or verification gap;
- original notes are not edited, moved, or deleted;
- no contradiction was asserted without two-sided verification;
- no callback, operations fact, active day, or real-card observation was created by provisioning.

## Verification

| Check | Result |
|---|---|
| batch-plan limit | 20/20 sources |
| source preflight | 20 paths and SHA-256 values match |
| first provision | 20 captured, 0 duplicate, 21 total candidates, head 43 |
| repeat provision | 0 captured, 20 duplicate, head remains 43 |
| dry-run | 2 previews, 0 deliveries, 0 evidence writes |
| mix | 6 reminders + 14 gaps; no new candidate type |
| C-09 evaluator | still `WAITING`, 0/14 active days, 0/20 real cards |

If the user acts truthfully on two cards for the first six active dates and one card for the next
eight, the batch can supply 20 observations across 14 dates. This is a capacity statement only;
eligibility, usefulness, same-day action, operations facts, and final Gate C outcome remain external
facts and may fail.
