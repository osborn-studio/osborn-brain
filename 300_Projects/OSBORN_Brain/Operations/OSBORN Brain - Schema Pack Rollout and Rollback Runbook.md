---
type: runbook
status: reviewed
topic: OSBORN Brain Schema Pack rollout and rollback
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-19
confidence: high
review_state: approved
source: ADR-007 and C-02 generated PGLite canary
related:
  - "[[ADR-007 - osborn-core-v1 Schema Pack]]"
  - "[[OSBORN Brain - osborn-core-v1 Schema Pack Contract]]"
  - "[[2026-07-18-C-02-osborn-core-schema-pack]]"
tags:
  - "#osborn/brain"
  - "#operations"
  - "#schema-pack"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain — Schema Pack Rollout and Rollback Runbook

## Current Authorization

This runbook currently authorizes only the disposable generated canary. It does not authorize changing a real Vault, global gbrain config, PA database, or production projection.

## Reproduce the Accepted Canary

Use the frozen clean upstream checkout:

```bash
bun run bootstrap:gbrain
bun run canary:schema-pack --upstream "$PWD/vendor/gbrain"
```

Acceptance requires `status=PASS`, 13/13 checks, 40 canonical fixtures, one generated company probe, dry-run/apply totals of 41, idempotent apply 0, exact type counts, both rollback checks, protected hashes true, cleanup true, and `production_mutated=false`.

`--keep` is diagnostic-only. It leaves the exact printed temporary run root for read-only inspection; remove only that named generated directory after diagnosis.

## Frozen PGLite Stop Condition

Do not run DB-aware `gbrain schema sync`, `stats`, `detect`, or related schema CLI verbs against a file-backed PGLite brain at frozen commit `f72de97943eb9dc1292a80f85d19db7e311855dc`. Its schema CLI connection helper omits `database_path` and can report an empty in-memory database.

The canary's explicit-core workaround is test infrastructure, not blanket production authority. A real rollout requires one of:

- a newer frozen upstream commit whose CLI carries `database_path` and passes this canary without the workaround; or
- an approved, separately reviewed migration adapter with a named target, backup, preview, and restore proof.

## Future Named Rollout Preconditions

- exact source database and owner approved;
- full backup plus tested restore location;
- active pack, pack file, database, and global config hashes recorded;
- generated canary PASS on the same gbrain commit;
- real-corpus dry-run reviewed by type and sample slug;
- no unknown type, prefix collision, or unexpected zero/dead prefix;
- maintenance window, rollback custodian, and stop threshold named;
- Query API and doctor smoke tests ready before apply.

## Future Rollout Sequence

1. Stop writers and record the authoritative event/projection offset.
2. Snapshot config and ordered `pages.id/source_path/type` data.
3. Install the exact reviewed `pack.json`; verify its SHA and identity.
4. Run manifest validate and file-plane lint.
5. Run a dry-run on the named database and review every prefix/count/sample.
6. Apply once; verify total and per-type counts.
7. Reapply and require zero changes.
8. Run doctor, citation queries, deletion negatives, and freshness checks.
9. Resume writers only after all checks pass.

Any mismatch stops the rollout and enters rollback. Never “fix forward” by editing real Markdown types in bulk during the same window.

## Rollback Sequence

1. Stop writers.
2. Restore the prior pack configuration explicitly.
3. Verify the prior pack resolves.
4. Restore `pages.type` from the pre-apply snapshot in one reviewed operation.
5. Compare the restored ordered snapshot exactly.
6. Clear or rebuild pack-keyed derived caches only through their documented rebuild path.
7. Run doctor and the same smoke/deletion/freshness suite.
8. Retain evidence and do not delete the pre-change backup until the rollback window closes.

`gbrain schema downgrade` alone is insufficient because it restores config only.

## Escalation Data

Record gbrain commit/version, pack identity/hash, database engine/path identifier without credentials, dry/apply counts, per-type counts, first failing command, sanitized stderr, snapshot checksum, config before/after, cleanup result, and whether any real source was mutated. Never include note body, credentials, or connection passwords.
