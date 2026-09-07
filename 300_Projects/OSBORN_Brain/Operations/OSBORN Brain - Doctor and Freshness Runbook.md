---
type: runbook
status: reviewed
topic: OSBORN Brain doctor and freshness recovery
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-19
confidence: high
review_state: approved
source: B-11 doctor contract, frozen gbrain canaries, and ADR-002 recovery constraints
related:
  - "[[OSBORN Brain - Doctor and Freshness Contract]]"
  - "[[ADR-002 - Event Ledger and Deterministic Export]]"
  - "[[OSBORN Brain - gbrain Adapter Contract]]"
  - "[[OSBORN Brain - Threat Model and Provider Policy]]"
tags:
  - "#osborn/brain"
  - "#operations"
  - "#runbook"
  - "#freshness"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — Doctor and Freshness Runbook

## First Response

On a fresh clone, initialize and verify the exact official gbrain submodule before running any
engine-backed command:

```bash
bun run bootstrap:gbrain
```

The bootstrap refuses an unexpected remote URL, commit, version, dirty submodule, temporary-path
override, or lockfile drift.

Run the doctor against the project-local runtime and isolated projection home:

```bash
bun run brain doctor --runtime-dir "$PWD/runtime" --gbrain-home "$PWD/runtime/gbrain-home" --json
```

Exit `0` means `green`; exit `1` means a complete but unhealthy report; exit `2` means invalid arguments. Save only the JSON report or its issue codes. Do not paste raw note content, environment variables, database URLs, engine stdout/stderr, or global gbrain configuration into an incident.

Until Gate B is complete, `bun run smoke:p0` is the reproducible disposable engine check. It does not repair a persistent runtime.

## Safety Boundary

- Treat `ledger.sqlite` and checksum-chained exports as authoritative operation history.
- Treat Registry, generated Markdown, gbrain, Today, and feedback state as disposable projections.
- Never point this command at `/Users/osborn/.gbrain` or the user's dirty gbrain checkout.
- Never delete, edit, or move raw Vault notes during recovery.
- Do not truncate, update, or delete ledger rows.
- Copy evidence before any destructive recovery; use a new isolated runtime when the target is ambiguous.

## Issue Actions

| Issue code | Meaning | Immediate action |
|---|---|---|
| `content_commit_unavailable` | Git content snapshot cannot be resolved | Stop publishing; verify the command runs inside the OSBORN Brain Git worktree and that `git rev-parse HEAD` succeeds |
| `event_ledger_disconnected` | `ledger.sqlite` is absent | Confirm the intended runtime path; if this is a fresh install, capture/import authoritative events before building projections |
| `event_ledger_error` | ledger exists but cannot be read safely | Stop writes; copy the runtime; run SQLite integrity inspection on the copy and recover from verified JSONL rather than editing rows |
| `projection_disconnected` | OSBORN gbrain checkpoint is absent | Keep query/Today publication disabled; rebuild only the isolated generated projection from the authoritative ledger/materialized Markdown |
| `projection_stale` | projection offset is behind ledger head | Keep reads explicitly stale; rerun the deterministic materialize → adapter sync path, then require equal offsets |
| `projection_ahead` | projection claims events absent from the ledger | Quarantine that projection home; do not advance the ledger to match it; rebuild a new projection from ledger offset 1 |
| `engine_disconnected` | isolated engine/config is absent | Initialize through the approved adapter workflow; do not fall back to the global gbrain home |
| `engine_timeout` | frozen doctor exceeded its hard timeout | Leave status red; retain generic trace metadata, terminate the subprocess, and reproduce with the disposable PGLite canary |
| `engine_error` | upstream verification, config safety, command, or output failed | Verify frozen commit/version and isolated paths; run the exact frozen doctor locally without provider credentials |
| `engine_required_check_failed` | one of eight mandatory checks is not `ok` | Inspect only the named check state; repair or rebuild before publishing, regardless of the upstream aggregate score |

## Required Engine Checks

OSBORN requires `connection`, `pgvector`, `rls`, `schema_version`, `integrity`, `jsonb_integrity`, `frontmatter_integrity`, and `source_routing_health` to be `ok`. Optional keyless/model/pack warnings may remain, but a mandatory warning or failure is red.

To inspect the frozen engine directly without inheriting provider credentials:

```bash
env -i PATH="$PATH" USER="$USER" \
  GBRAIN_HOME="$PWD/runtime/gbrain-home" \
  GBRAIN_INIT_SKIP_EMBED_CHECK=1 GBRAIN_NO_ONBOARD_NUDGE=1 \
  GBRAIN_NO_RETRY_CONNECT=1 NO_COLOR=1 \
  bun run "$PWD/vendor/gbrain/src/cli.ts" doctor --json --progress-json
```

Raw output is local diagnostic input only. The OSBORN report deliberately retains check states and generic detail codes, not engine messages.

## Recovery Acceptance

Recovery is complete only when a new `brain doctor --json` report is Schema-valid and green, content commit is present, event and projection offsets are equal, all eight engine checks are `ok`, and the relevant query/deletion tests pass. Gate B additionally requires its empty-runtime rebuild and deletion non-retrieval evidence.

Real sensitive sources remain disabled. Before any later sensitive-source approval, the separate security runbook must add encrypted backup, authenticated restore, retention, key custody, crypto-erasure, and full deletion-canary evidence; this P0 freshness runbook does not grant that approval.
