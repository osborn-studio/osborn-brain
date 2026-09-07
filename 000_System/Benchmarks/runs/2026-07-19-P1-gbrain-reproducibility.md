---
type: benchmark_run
status: passed
topic: OSBORN Brain project-local frozen gbrain reproducibility repair
project: OSBORN_Brain
created: 2026-07-19
updated: 2026-07-19
confidence: high
review_state: approved
source: project submodule identity, bootstrap output, full verification, deletion canary, and Gate C rerun
related:
  - "[[2026-07-18-A-01-gbrain-upstream-freeze]]"
  - "[[OSBORN Brain - gbrain Adapter Contract]]"
  - "[[OSBORN Brain - Doctor and Freshness Runbook]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#reproducibility"
curation_version: osborn-vault-curator-v0.7
---

# P1 — gbrain Reproducibility Repair

## Result

**PASS.** The accepted official gbrain dependency is now part of the repository as
`vendor/gbrain`, pinned to commit `f72de97943eb9dc1292a80f85d19db7e311855dc` and version
`0.42.62.0`. No active code, test, or current runbook depends on the former volatile `/tmp`
checkout.

## Repair

- Added an official Git submodule with the exact accepted commit.
- Added `bun run bootstrap:gbrain` to initialize the submodule, enforce the official remote URL,
  verify commit/version/clean state, and install its frozen Bun lockfile.
- Centralized the default upstream path for Gate A, Gate B, Gate C, P0 smoke, security canary,
  doctor CLI, and real adapter tests.
- Rejected relative, filesystem-root, `/tmp`, and `/private/tmp` upstream overrides.
- Scoped project lint, tests, and docs lint so vendored upstream sources are not misrepresented as
  OSBORN-owned verification targets.

## Verification

| Check | Result |
|---|---|
| bootstrap identity | official URL, exact commit/version, clean worktree, frozen install PASS |
| focused resolver tests | 3 pass, 9 assertions |
| doctor + real adapter tests | 5 pass, including real isolated PGLite sync/query |
| project verification | 176 tests, 717 assertions, lint/typecheck/docs PASS |
| deletion/security canary | PASS; 8/8 layers; 0 cloud/tool/secret escapes |
| Gate C executable | schema-valid `STOP_AT_RETRIEVAL_CAPTURE`, expected exit 1 only for longitudinal waiting |

The historical 2026-07-18 reports retain their original `/tmp` paths as immutable evidence of how
those runs were performed. They are not current setup instructions.
