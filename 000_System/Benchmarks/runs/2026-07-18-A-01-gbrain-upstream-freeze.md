---
type: benchmark_run
status: reviewed
topic: OSBORN Brain gbrain upstream freeze
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: local verification of official gbrain upstream
related:
  - "[[OSBORN Brain - Master Implementation Plan]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#gbrain"
curation_version: osborn-vault-curator-v0.3.1
---

# A-01 — gbrain Official Upstream Freeze

## Result

**PASS.** OSBORN Brain is pinned to a clean clone of the [official gbrain repository](https://github.com/garrytan/gbrain), while the installed global wrapper, global database, and dirty local fork remain outside the acceptance environment.

## Frozen Source

| Field | Verified value |
|---|---|
| Repository | `https://github.com/garrytan/gbrain` |
| Disposable clone | `/tmp/osborn-brain-gbrain-upstream-20260718` |
| Branch | `master` tracking `origin/master` |
| Commit | `f72de97943eb9dc1292a80f85d19db7e311855dc` |
| Version | `0.42.62.0` |
| Required Bun | `>=1.3.10` |
| Local Bun | `1.3.13` |
| Clone state | clean |

The commit came from `git rev-parse HEAD`. The version and engine requirement were independently read from the clone's `VERSION` and `package.json`. These local primary-source observations supersede cached web search summaries.

## Isolation Contract

`resolveIsolatedGbrainHome` accepts only absolute paths outside the user's home and rejects the filesystem root, the home directory, relative paths, and `/Users/osborn/.gbrain`. Canary work uses `/tmp/osborn-brain-gbrain-canary` or another freshly allocated temporary directory. Runtime paths remain ignored by Git.

Three TDD tests prove the accepted temporary path and the two rejection classes. No canary command was run against the global database during A-01.

## Non-Mutation Evidence

| Protected state | Before | After | Result |
|---|---|---|---|
| `/Users/osborn/.gbrain/config.json` SHA-256 | `4881491385d879b2b4b453eb84973c34af56a383e8c240109981f172b09be0ec` | `4881491385d879b2b4b453eb84973c34af56a383e8c240109981f172b09be0ec` | unchanged |
| Dirty fork status | `M src/cli.ts` | `M src/cli.ts` | unchanged |
| Dirty fork binary diff SHA-256 | `dd7d1363c3ade303d8b2447f009ff0a7fcea54dd14f7c4ca9e708a7b0fab753d` | `dd7d1363c3ade303d8b2447f009ff0a7fcea54dd14f7c4ca9e708a7b0fab753d` | unchanged |

Only hashes and file status were recorded; credential values and configuration contents were not inspected or copied.

## Verification

- `bun test tests/integrations/gbrain-environment.test.ts`: 3 pass, 0 fail.
- `bun run verify`: 14 pass, 0 fail; lint, strict typecheck, and document/schema checks pass.
- `config/version-manifest.json` records the exact official commit, version, source, and clean state.

## Decision

A-01 is complete. A-02 may execute the PGLite lifecycle canary only from the frozen clean clone and only with a fresh isolated `GBRAIN_HOME`. The global `gbrain` executable is not evidence for this project because it resolves to the protected dirty fork.

## Self-Evaluation

Self-evaluation bias risk is **HIGH** because the same agent designed the isolation guard and collected its evidence. Gate A must therefore re-run these checks from an empty temporary environment and treat any global-state drift as a hard failure.
