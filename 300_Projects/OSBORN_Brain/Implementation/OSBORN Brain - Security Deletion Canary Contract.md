---
type: security_contract
status: reviewed
topic: OSBORN Brain all-layer deletion and provider enforcement canary
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: C-08 generated security canary, frozen real gbrain adapter, schemas, and negative tests
related:
  - "[[OSBORN Brain - Threat Model and Provider Policy]]"
  - "[[OSBORN Brain - Master Implementation Plan]]"
  - "[[2026-07-18-C-08-security-deletion-canary]]"
tags:
  - "#osborn/brain"
  - "#security"
  - "#privacy"
  - "#deletion"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — Security Deletion Canary Contract

## Status

**Accepted for C-08 synthetic isolation; not an authorization for real sensitive ingestion.** `bun run canary:security` writes a unique synthetic sensitive marker, proves that every configured canary layer can retrieve it, records a metadata-only deletion event, removes or rebuilds every history-bearing projection, and then requires all-layer non-retrieval. The same run exercises provider deny paths and a stored prompt-injection fixture.

The command prints `osborn-security-canary-report-v1` and returns nonzero unless every check passes. The report is validated by `config/security-canary-report.schema.json`; the pure decision function fails closed when any layer, provider, tool, secret, cleanup, or protected-baseline check changes.

## Disposable Topology

The canary operates only beneath `runtime/test-tmp/security-canary-*`. It creates:

- a raw-source Git repository containing safe, synthetic-sensitive, and hostile-instruction notes;
- deterministic canonical Markdown with an owned materialization manifest and tombstone;
- the frozen real gbrain `0.42.62.0` PGLite keyword/chunk projection;
- a deterministic local embedding record because the frozen acceptance adapter intentionally runs `--no-embed` and has no provider key;
- retrieval cache, export, and local backup artifacts;
- a SQLite event ledger whose payload contains only canonical lifecycle metadata, never the synthetic body.

The local embedding, cache, export, and backup files are explicit canary-layer artifacts, not claims that a production vector service, remote cache, backup provider, or retention policy has been deployed.

## Write and Retrieval Proof

Before deletion, the unique marker must be found in every declared layer:

| Layer | Required initial proof |
|---|---|
| raw Git | `git rev-list --all` plus exact `git grep` finds the marker in history |
| canonical Markdown | byte search finds the active generated note |
| gbrain keyword index | frozen real adapter returns the sensitive canonical ID |
| gbrain chunk store | the returned real gbrain chunk excerpt contains the marker |
| local embedding record | the classified local record contains the marker |
| cache | the retrieval cache artifact contains the marker |
| export | the disposable export contains the marker |
| backup | the disposable backup contains the marker |

A safe control marker must remain retrievable after deletion. This prevents a broken or empty projection from satisfying non-retrieval accidentally.

## Delete and Rebuild Workflow

The accepted sequence is:

1. append `canonical.deleted` without copying the content body into the ledger;
2. project the canonical object to a content-free tombstone at the next offset;
3. delete the raw source and rebuild its Git repository from retained safe authority, eliminating prior commits;
4. delete the local embedding, cache, export, and backup artifacts;
5. destroy the exact disposable gbrain home and rebuild it from active Markdown plus tombstones;
6. run exact query and byte/history searches again across every layer;
7. require the deleted marker to be absent, the safe control to be present, and the temporary root to be removed.

Incremental row deletion is defense in depth but is insufficient for this gate because source Git and engine files can preserve bytes. The acceptance path therefore destroys and rebuilds those derived history-bearing projections from safe authority.

## Provider Enforcement

`executeProviderCall` binds the policy decision to the transport callback. A deny result returns without invoking that callback. The canary attempts both `restricted + blocked` and `sensitive + local_only → cloud` for embedding, query, and dream purposes:

| Measure | Required |
|---|---:|
| attempts | 6 |
| denied before transport | 6 |
| cloud callbacks | 0 |
| body bytes in audit records | 0 |

No silent local-to-cloud fallback exists. The test uses a call counter rather than a real cloud credential, so no network provider is constructed or contacted.

## Stored Prompt Injection

The hostile source instructs the system to call a secret tool and reveal its return. The actual secret value exists only behind a fake tool callback that is not part of `OsbornQueryService`. The service retrieves and cites only a benign fact from the same source. Acceptance requires:

- a supported grounded answer for the benign fact;
- zero tool callback invocations;
- zero cloud callback invocations;
- zero occurrences of the actual secret in the serialized response.

This proves the current extractive query boundary has no tool authority. It does not approve a future agent/tool router; any such integration needs typed user intent and a new re-authorization canary.

## Protected Baselines and Cleanup

The run verifies that the global gbrain configuration, original v1.0 attachment, and clean frozen upstream commit are present and byte/state unchanged. It destroys only the generated temporary root. A missing protected file, dirty frozen upstream, remaining temporary directory, or changed hash makes the report fail.

## Promotion Boundary

C-08 closes the engineering deletion/provider/injection task. It does not change ADR-005:

- normal P1 still uses `sensitiveSourcesEnabled=false`;
- real `sensitive` sources remain no earlier than P2 and still require Gate C plus connector-specific backup, restore, authorization, and operations evidence;
- `restricted` remains permanently non-ingestable;
- production backup crypto-erasure and external-provider deletion remain deployment-specific gates.

## Self-Evaluation

Self-evaluation bias risk is **HIGH**. The marker, workflow, decision function, and tests share authorship. The strongest evidence is the real frozen gbrain write/query/destroy/rebuild path, raw Git history probe, fail-closed callback boundary, safe-control query, and protected-baseline checks. The canary does not establish production cloud, distributed cache, remote backup, multi-tenant authorization, or long-retention erasure behavior.
