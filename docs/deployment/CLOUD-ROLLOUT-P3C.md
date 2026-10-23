# Cloud rollout record — P3-c multi-tenant Brain with sealed storage (2026-10-23)

Executed on the Daoplatform `cloud_machine` host from merged main `c57cebc` (PR #69 P3-c, #70 CI), release
`release-p3c-8300a5198338` (manifest id `8300a519…`, archive sha256 `38ceac7c…`). PA side: osborn-pa main
`62a0a558` → `2791bbe0`, migrations through `20261023100000` applied earlier the same day. Operator: Claude
Code via TAT (read-only probes first, every phase explained to the owner before execution). No secret
left this record or the TAT command history: every credential went to the host through a one-time
RSA-4096 OAEP key generated on the host (ciphertext only in TAT).

Owner decisions (verbatim, coordinating session): "批准 brain-seal-migrate switch 和 destroy，账本 tombstone
升级推迟到第一次需要擦除用户之前再做。"

## Timeline (UTC)

| Time | Step | Result |
|---|---|---|
| 12:05 | `POST /api/control/pause` (console, netns) | paused; PA queue already empty (0 pending/claimed) |
| 12:10 | relay `/opt/osborn-brain/egress/deepseek-egress.py` replaced by hand with main's protocol-2 relay | backup `/root/brain-p3c/deepseek-egress.py.f5e7361d`; the installer refuses egress changes (`egress_update_not_supported`), as on 2026-10-09 |
| 12:13 | `claim_cursor` table pre-created in the live store as the Brain user | needed: the installer's compatibility probe fingerprints the whole `sqlite_master`, so the additive P3-c table alone produced `compatibility_changed_database` |
| 12:15 | `install_release.py … --check-drift / --dry-run / install` | `installed_paused`; backup `deploy-backup-20261023T121540Z-ce3c73` (destroyed later, see below) |
| 12:17–12:18 | `configure_machine.py migrate-owners`, `add-owner` ×2 (max_jobs 100, budgets `deepseek-flash-50cny-<user8>-v1`, 50 CNY, same tariff) | per-article bound 4,131,088 µCNY, bound version `56fbc3920fca4ae9`; config backups `config-backup-20261023T12{1752,1816,1840}Z-*` (destroyed later) |
| 12:19 | PA `brain_worker` principal `d40a32b2-badd-4f32-b616-956156620ac1` (scope: owner + 2 invitees) registered; `/etc/osborn-brain/pa-machine.json` replaced; `osborn-brain-pa-egress.socket` restarted | PA closes the legacy `BRAIN_MACHINE_WORKER_TOKEN` from the first principal onward (env left in Vercel pending owner approval to delete) |
| 12:20 | P3-c directories (`user-keys/ erase-ops/ control/ escrow/…`, 0700 Brain user), `escrow/backup-recipient.pem`, `control/deletion-ledger.json`, `/etc/osborn-brain/policy-console.env` | created by hand (bootstrap_host.py needs its sibling modules; not re-run) |
| 12:23 | service stopped; `brain-seal-migrate build` | refused `migration_unexpected_entry`: `state/.bun` (4.5 GB Bun cache, HOME=state) is not in the known layout → moved out |
| 12:24 | `build` again | generic `migration_failed`: the CLI was launched from `/root/brain-p3c`, unreadable to the Brain user; from the release directory it works |
| 12:27–12:28 | `build` + `verify` | 163 sources, 157 artifacts, 16,692 events, 1,498 needles; journal `verified` |
| 12:36 | `switch`; `"sealing": {}` added to `cloud_machine`; start | start failed `unsafe_file`: the built `brain.sqlite` was 0644 → `chmod 600` → service up, paused |
| 12:39–12:46 | `destroy --also <42 paths> --scan …` | first run: four `quality-check-*` diagnostic databases still held fragments → added; second run: the only hit was the needle file itself (written under the data dir that the documented `--scan /var/lib/osborn-brain` covers) → scanned every data-dir entry except the needle file; `destroyed`, needles shredded, data volume 20 GB → 57 MB used |
| 12:53 | pause → `machine-budget-reconcile` ×3 (expected = accounted: owner 12,226,016 µCNY; invitees 0; evidence `p3c-rollout-2026-10-23-seal-migration-verified-expected-equals-accounted`) → `machine-admission {stopped:false}` → resume | runner `ok`, `last_success_at` advancing; PA `runtime_model` shows the owner's bound at 12:54 |
| 12:56 | Vercel `BRAIN_MACHINE_ENABLED=allowlist` + production deploy (`tidecalendar-b30jl9sye`); invitee admission reopened | PA now answers the invitees' `feedback_pending` with `ok` |
| 12:57–13:05 | runner `retrying pa_unavailable` (attempts 1–3) | cause: `claim` for a tenant that has never captured anything is refused by SQL with `CANONICAL_IMPORT_REQUIRED` (no `knowledge_capture_account` row), which PA's HTTP layer rewrites to `source_unavailable`, which the worker transport maps to `pa_unavailable` (global backoff). Fixed live by creating the two account rows (`capture_epoch 1`, audited `brain.machine.capture_account_init`) — the same row a first capture creates |

## Verification

- Protocol-2 probe with the new principal before the flag flip: owner `feedback_pending` ok; invitees `machine_disabled`; an out-of-scope user `scope_denied`; protocol 1 `protocol_required`.
- Host: `find state -type f ! -perm 0600` = 0; `scanForNeedles` over the data volume, `/var/backups/osborn-brain` and `/root` after destroy = 0 hits.
- PA `service_principal.last_used_at` for the brain_worker principal advances with each tick.

## Deferred / owner actions

- **Deletion-ledger tombstone upgrade (P3-d, #68) is deferred** by owner decision until before the first user erase: `ops/deletion-ledger/upgrade-tombstone.sql` as the NOLOGIN owner through the temporary admin tunnel (PERSONAL-ROLLOUT.md) + `container-entry.js` rebuilt from main (`bun build --minify --target bun src/deletion-ledger/container-entry.ts`, sha256 `f316d5d0…`, kept on the operator Mac). Ordinary restarts never need the ledger; an erase does.
- On the Mac: delete every pre-migration export (`/Volumes/AIMATE_WORK/Developer/_backups/brain-cloud/*.cms` and unpacked work dated before 2026-10-23) — they are plaintext history; then `backup_pull.py sync-user-keys` to escrow the owner's key `1.key.cms`.
- `BRAIN_MACHINE_WORKER_TOKEN` in Vercel: delete once the owner approves (PA already refuses it).
- `max_jobs` 100 and 50 CNY per invitee are the Phase 3 defaults; raising either is an owner decision.

## Tooling follow-ups found on the live host (none blocked the rollout)

0. **PA + Brain (cross-repo)**: a tenant without a `knowledge_capture_account` row cannot be claimed for (`CANONICAL_IMPORT_REQUIRED`); PA should answer `claim` for such a tenant with `job: null` (or `brain_tenant_init` / the invite trigger should create the row), and the Brain transport should treat an unknown per-tenant refusal as that tenant's problem, not as a global `pa_unavailable` backoff.

1. `install_release.py`: the compatibility fingerprint covers all of `sqlite_master`; an additive table (`claim_cursor`) is refused. Allow-list known additive objects or compare the schema minus them.
2. `store-migration.ts` build: the new `brain.sqlite` is created 0644 (Bun default umask); the runtime then refuses `unsafe_file`. Create it 0600.
3. `brain-seal-migrate destroy`: the needle file is written beside `state/` and the documented scan root includes it, so a clean destroy always reports `migration_plaintext_found`. Exclude the needle file (or write it elsewhere).
4. `brain-seal-migrate` fails with a generic `migration_failed` when launched from a directory the Brain user cannot read; print the underlying error code.
5. `KNOWN_ENTRIES` should tolerate (or the service should not create) `state/.bun`: with `HOME=state` Bun's cache lands inside the state tree (4.5 GB on this host).
6. `bootstrap_host.py` cannot run standalone (imports `backup_pull.py` etc. from its directory); the P3-c directory layout was created by hand.
7. `console.py` (`/root/brain-m6`) briefs the status and hides `owners[]`; a full-JSON variant is at `/root/brain-p3c/console-full.py`.
