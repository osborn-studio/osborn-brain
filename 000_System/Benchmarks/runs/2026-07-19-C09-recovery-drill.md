---
type: benchmark_run
status: passed
topic: OSBORN Brain C-09 live-state recovery drill and PA security migration
project: OSBORN_Brain
created: 2026-07-19
updated: 2026-07-19
confidence: high
review_state: approved
source: live read-only state inspection, checksummed snapshot, non-overwriting restore, PA migration tests, and browser smoke
related:
  - "[[2026-07-18-C-09-today-delivery-path]]"
  - "[[OSBORN Brain - Today Delivery Runbook]]"
  - "[[ADR-008 - Today Delivery and Same-Day Receipt Bridge]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#recovery"
  - "#security"
curation_version: osborn-vault-curator-v0.7
---

# C-09 — Recovery Drill and PA Security Migration

## Result

**PASS for the local recovery mechanism and PA migration code; C-09 product evidence remains `WAITING`.** A new live-state snapshot verified itself before success, the retention policy preserved the newest verified recovery points, and the snapshot restored into a new internal-disk target without changing live authority. Separately, PA's framework/dependency migration reached a zero-finding production audit and passed its full test/build/browser checks. The PA commit is not yet a production deployment.

## PA Security Migration Evidence

| Check | Result |
|---|---|
| branch / commit | `codex/pa-security-recovery` / `96cde25` |
| framework | Next 16.2.10, React / React DOM 19.2.7, next-intl 4.13.2 |
| vulnerable direct surfaces | Pretext 0.0.8; official SheetJS 0.20.3 tarball |
| production dependency audit | 0 vulnerabilities; before migration: 12 total, 7 high, 5 moderate |
| Web tests | 116 files, 1,470 tests pass |
| full PA suite | shared packages, Web, bot 21/21, both clippers, and governance pass |
| production build | Next 16 Turbopack pass, no warning |
| real browser smoke | `/` → `/login`; health 200; console warnings 0; page errors 0 |
| privileged Vault write path | same-prefix sibling traversal and symlink-parent escape rejected |
| production release | draft PR #72; both Monorepo Health checks pass; pending explicit merge/deploy authorization |

The protected PA env was copied without printing content from the legacy 0600 file to `/Volumes/AIMATE_WORK/Developer/CodeX/Osborn-PA/apps/web/.env.local`. The new file is Git-ignored, owner 501, mode 0600, and byte-identical. The legacy file remains as an explicit rollback source; it is no longer the Brain scheduler default.

The committed wrapper and all three plist templates were reinstalled after the migration. Installed/source SHA-256 pairs match, the wrapper is mode 0700, the receipt agent's first post-install run exited zero, and the installed wrapper created and verified `/Users/osborn/.osborn/backups/brain-today/20260719T154624837Z/manifest.json` with retention retained 4 / pruned 0 / skipped 0. No Telegram delivery was invoked during this install acceptance.

## Live Recovery Evidence

Snapshot manifest:

`/Users/osborn/.osborn/backups/brain-today/20260719T154103734Z/manifest.json`

Recovery target:

`/Users/osborn/.osborn/recovery/brain-today-20260719T154103734Z`

| Check | Live / restored result |
|---|---|
| create result | 3 files, `verified=true`, retention retained 3 / pruned 0 / skipped 0 |
| manifest verification | valid, captured `2026-07-19T15:41:03.734Z` |
| target permissions | directory 0700; manifest and all state files 0600 |
| ledger integrity | `ok`; 43 events; head offset 43 in both live and restored DB |
| delivery integrity | `ok`; 1 delivery; 0 receipts |
| Today input | schema v1; source offset 43; 21 candidates; budget 2 |
| observation file | absent in live and restored state |
| overwrite protection | second restore refused with `restore_target_not_empty`, exit 2 |
| value evaluator after drill | `WAITING`; 0/14 active days; 0/20 real cards |

SQLite snapshot file hashes are not expected to equal the live files byte-for-byte because `VACUUM INTO` rebuilds database pages. Acceptance therefore uses manifest hashes for the snapshot plus SQLite integrity and logical event/delivery counts.

## Retention Policy

Every scheduled create now performs manifest/hash/SQLite verification before returning success and keeps the newest 30 verified timestamped snapshot directories. Only independently verified directories beyond the count are removed. Damaged manifests, checksum failures, symlinks, staging directories, and unknown entries are preserved and counted as `skipped`; the job fails on unexpected removal errors.

## Non-Claims and Residual Risk

- This is same-host internal-disk recovery, not off-host disaster recovery, encryption-at-rest proof, or a live failover cutover.
- The restore target is evidence for inspection only and is not authorized to replace live `runtime/`.
- Draft PA PR #72 has two green Monorepo Health checks but has not been merged or deployed; production remains on the prior artifact until explicit release evidence exists.
- The legacy PA env copy remains during rollback validation. Secure removal requires confirming no legacy process depends on it.
- Backup/restore/test activity cannot create a C-09 observation. The honest counters remain zero.

Self-evaluation bias risk is **MEDIUM-HIGH**. The drill uses real runtime files and real SQLite engines, but it runs on the same host and implementation that produced the backup code. An off-host restore and production PA release remain independent operational gates.
