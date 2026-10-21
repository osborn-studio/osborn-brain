# Rebuild the cloud Brain host (phase 1)

Status (2026-10-08): **the tooling and CI drill exist; no real host has been rebuilt.** The live host is
Tencent Lighthouse `lhins-cafjip8t` (ap-singapore, "Daoplatform"). Design:
[2026-10-08-host-bootstrap-design.md](../superpowers/specs/2026-10-08-host-bootstrap-design.md).

This is an ordered checklist for replacing the Brain host with a fresh Ubuntu 24.04 instance. Steps 1–4 and
6 are exercised end to end by CI (`cloud-install` job, `scripts/verify-cloud-install.py` step 8) on a disposable
runner with synthetic credentials. Steps 5, 7 and 8 involve Daoplatform's shared Caddy, the operator's Mac
and DNS, and are **not** tested.

Conventions: `HOST$` is root on the new instance (TAT or SSH); `MAC$` is the owner's Mac in the repository
checkout at the commit being deployed. `T=/root/osborn-bootstrap/ops/cloud` is a copy of `ops/cloud` from
that commit on the host. Verify the uploaded copy's hashes against the repository before step 1
(`shasum -a 256 ops/cloud/*.py ops/cloud/*.service ops/cloud/*.socket ops/cloud/*.timer` on both sides).

## What the owner must supply

| # | Item | Where it goes | Secret |
|---|---|---|---|
| 1 | DeepSeek API key | bundle `deepseek` → `/etc/osborn-brain/deepseek.json` (0600) | yes |
| 2 | PA machine worker key | bundle `pa_machine` → `/etc/osborn-brain/pa-machine.json` (0600) | yes |
| 3 | Backup recipient certificate (`~/.osborn/brain-cloud-backup/` certificate) | bundle `backup_recipient_cert` → `/etc/osborn-brain/backup-recipient.pem` | no (integrity matters) |
| 4 | Backup private key | stays on the Mac; used only by `reseal-backup` in step 3 | yes |
| 5 | Console tunnel public key (`~/.ssh/osborn_brain_console_ed25519.pub`) | bundle `console_public_key` → `/etc/ssh/osborn-brain-console/authorized_keys` | no |
| 6 | `cloud_machine`: `owner` UUID, `producer_commit`, `max_jobs`, `pending_feedback`, `budget` | bundle → first `runtime.json` | owner-only data |
| 7 | `provider_model` (`deepseek-flash` or `deepseek-v4-pro`) | bundle → `runtime.json` | no |
| 8 | Ledger runtime config `{databaseUrl, token, namespace}` and its generation | step 5, `install-config.sh` | yes |
| 9 | Release archive, sha256, release id (built from main, [CLOUD-INSTALL.md](CLOUD-INSTALL.md)) | steps 1–2 | no |
| 10 | `bun` 1.3.13 Linux x64 binary (official release, checksum verified) | `--bun` | no |
| 11 | `claude` binary at the version the runtime config records (still a required dependency) | `--claude` | no |
| 12 | Alibaba Cloud DNS console access | step 8 | owner only |

The backup does **not** contain `runtime.json`, so item 6 must come from the owner's records: the budget must
be the one the restored ledger is bound to (after a migration, the migration target), otherwise Brain refuses
to start. `bootstrap_host.py` never generates or embeds a secret; a missing field refuses the whole run.

Bundle template (built in a private directory on the Mac, never committed):

```json
{
  "schema": "osborn-brain-host-secrets/1",
  "deepseek": {"provider": "deepseek", "platform": "deepseek", "api_type": "standard", "api_key": "<1>", "saved_at": "<time>"},
  "pa_machine": {"provider": "pa-machine", "api_type": "worker", "api_key": "<2>"},
  "backup_recipient_cert": "-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----\n",
  "console_public_key": "ssh-ed25519 AAAA…",
  "provider_model": "deepseek-flash",
  "cloud_machine": {"owner": "<uuid>", "producer_commit": "<40 hex>", "max_jobs": 1, "budget": {"id": "…", "…": "…"}}
}
```

## Host prerequisites

Ubuntu 24.04 (systemd ≥ 255), `openssh-server`, `logrotate`, `openssl`, `python3`, `util-linux`, `e2fsprogs`;
root disk with ≥ 20 GB free after `data.img` (the installer's threshold) and ≥ 3 GiB available memory;
same VPC as the managed PostgreSQL `10.60.2.10` (ledger); Docker for the ledger container.

## 1. Bootstrap

```sh
HOST$ python3 -I $T/bootstrap_host.py keygen --out /root/osborn-once      # prints cert path + cert_sha256
MAC$  # copy /root/osborn-once/cert.pem to the Mac; compare its sha256 with the printed cert_sha256
MAC$  python3 ops/cloud/bootstrap_host.py seal --cert host-cert.pem --in bundle.json --out bundle.cms
MAC$  rm -P bundle.json                                                    # upload bundle.cms to /root/
HOST$ python3 -I $T/bootstrap_host.py --dry-run --secrets /root/bundle.cms --key-dir /root/osborn-once \
        --archive <brain.tar.gz> --sha256 <sha> --release-id <id> --label <label> \
        --bun /root/bun --claude /root/claude --data-size 20G
HOST$ python3 -I $T/bootstrap_host.py apply  …same arguments…
HOST$ python3 -I $T/bootstrap_host.py --check ; echo "exit $?"
HOST$ python3 -I $T/bootstrap_host.py apply                                # must print "unchanged"
HOST$ shred -u /root/osborn-once/key.pem /root/bundle.cms
```

`seal` refuses a bundle the host would refuse; `apply` decrypts in memory only.

- **Verify:** `apply` prints `"status": "applied"` and the staged release; `--check` exits 0 with
  `"status": "no_drift"`; the second `apply` prints `"unchanged"` with no actions;
  `systemctl is-active osborn-brain osborn-brain-console.socket` are active; Brain starts hard-paused.
- **Rollback:** a fresh instance has nothing to restore: fix the input and re-run `apply` (idempotent),
  or discard the instance. `apply` never deletes anything it did not create; extras are only reported.

## 2. `install_release`

Bootstrap already staged the archive from step 1. If that is the release to run:

```sh
HOST$ python3 -I $T/install_release.py --archive <file> --sha256 <sha> --release-id <id> --label <label> --check-drift
```

If a newer release is wanted, run `--dry-run` and then the install exactly as in [CLOUD-INSTALL.md](CLOUD-INSTALL.md).

- **Verify:** `"differs": []` and `current_release` is the expected directory; after an install,
  `"status": "installed_paused"`.
- **Rollback:** automatic on a failed install; otherwise re-run the installer with the previous archive.

## 3. Restore state from the latest `.cms`

The newest export is on the Mac (`~/.osborn/brain-cloud-backup/exports/`, kept by the pull agent). The
backup private key never leaves the Mac: the export is re-encrypted to a one-time host key.

```sh
MAC$  python3 ops/cloud/backup_pull.py drill --export <exports/brain-….cms> --key <backup key> \
        --cert <backup cert> --work <new private dir>                     # must print restore_verified
HOST$ python3 -I $T/bootstrap_host.py keygen --out /root/osborn-restore
MAC$  python3 ops/cloud/bootstrap_host.py reseal-backup --export <exports/brain-….cms> --key <backup key> \
        --cert <backup cert> --host-cert restore-cert.pem --out restore.cms
MAC$  # upload restore.cms and the export's sidecar brain-….json
HOST$ python3 -I $T/bootstrap_host.py restore --bundle /root/restore.cms --sidecar /root/brain-….json \
        --key-dir /root/osborn-restore
HOST$ shred -u /root/osborn-restore/key.pem /root/restore.cms
```

`restore` checks the plaintext hash against the original sidecar, then uses the installed release's own
`verifyBackup`/`restoreBackup` in the Brain sandbox, checks integrity and per-table counts, confirms the
current store opens the data unchanged, forces the hard pause through Brain's store if the backup was not
paused, stops Brain, swaps `brain.sqlite`, `sources/`, `artifacts/` and `local-console.json` in, and starts it.

- **Verify:** `"status": "restored_paused"`; `restored_fingerprint` equals
  `python3 -c 'import importlib.util as u,sys;s=u.spec_from_file_location("bp","ops/cloud/backup_pull.py");m=u.module_from_spec(s);s.loader.exec_module(m);print(m.logical_fingerprint(sys.argv[1]))' <drill dir>/restored/brain.sqlite`
  on the Mac; `--check` still exits 0.
- **Rollback:** any failure after the swap restores the previous data automatically (`"status": "rolled_back"`).
  The previous data is always kept in `pre-restore-<time>/` on the Brain volume: stop Brain, move its items
  back into `state/`, start Brain.

## 4. Hard pause and budget reconcile

The host side of the console is already installed. Open a temporary tunnel (the host key comes from
`ssh-keyscan` run **on the host** and read back over TAT, never trusted on first connection):

```sh
MAC$ ssh -N -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=<pinned file> \
       -i ~/.ssh/osborn_brain_console_ed25519 -L '[::1]:43127:127.0.0.1:43127' brain-console@<new IP>
MAC$ open http://brain-cloud.localhost:43127/
```

1. Confirm paused: console status, or
   `HOST$ python3 -c "import sqlite3;print(sqlite3.connect('file:/var/lib/osborn-brain/state/brain.sqlite?mode=ro',uri=True).execute('select pause_intent from control').fetchone())"` → `(1,)`.
2. The restored ledger is up to 24 hours old. Collect the external evidence: DeepSeek usage since the
   export's `captured_at`, and PA's machine execution records for the same window.
3. In the console submit the startup reconciliation: `expected` = the shown `committed_micro_cny`,
   `accounted` = evidenced spend (≥ expected), `evidence` = a reference id.
4. Check PA's view of claimed or running jobs for this owner since the export; abandon or re-queue them in PA
   before resuming admission. Unpause only after the owner decides.

- **Verify:** status shows `budget_reconciliation: null`, `claims_stopped: true`, still paused.
- **Rollback:** nothing to undo; while paused and stopped, Brain dispatches nothing.

## 5. Ledger (only if the ledger moves with the host)

The personal deletion ledger runs on the same Daoplatform host behind **Daoplatform's shared Caddy, which
Brain does not own**. Every Caddy step needs the Daoplatform owner's approval for that window. Follow the
reviewed procedures in [HTTPS-REHEARSAL.md](deletion-ledger/HTTPS-REHEARSAL.md) and
[PERSONAL-ROLLOUT.md](deletion-ledger/PERSONAL-ROLLOUT.md); in order:

1. **Network:** install the tooling into `/opt/brain-ledger-rehearsal` (hash-verified), then
   `HOST$ bash ops/deletion-ledger/https/prepare-network.sh` (owned bridge `172.30.77.0/29`, narrow rules,
   saves `/var/lib/brain-ledger-rehearsal/bridge-approved.rules`).
   Verify: the script's own negative checks. Rollback: `teardown.sh`.
2. **Config:** one-time RSA-4096 host key; the owner encrypts the config on the Mac (OAEP-SHA256);
   `HOST$ bash install-config.sh <decrypted.json> <generation>`; shred key and plaintext.
   Verify: `{"ledger_config_installed":true,"ready":true}`. Rollback: stop `brain-ledger.service`.
3. **Service:** install `brain-ledger.service`, `systemctl enable --now brain-ledger`.
   Verify: authenticated `latest` from inside the container (as `install-config.sh` does). Rollback: `systemctl disable --now brain-ledger`.
4. **Site:** attach Caddy to the owned network (`.3`, `--gw-priority -1`), then
   `apply-site.py check site.caddy` and `apply-site.py apply site.caddy`.
   Verify: the HTTPS acceptance table in PERSONAL-ROLLOUT.md. Rollback: `apply-site.py remove`.

The managed PostgreSQL is not on the host and is unchanged; the namespace and generation stay the same.

## 6. Backup timer

```sh
HOST$ python3 -I $T/bootstrap_host.py apply --with-backup-timer           # only enables + starts the timer
HOST$ systemctl start osborn-brain-backup.service && journalctl -u osborn-brain-backup.service -o cat | tail -1
HOST$ python3 -I $T/bootstrap_host.py --check --with-backup-timer
```

- **Verify:** the receipt says `"status": "exported"`; `--check --with-backup-timer` exits 0. On the Mac, the
  pull agent must point at the new instance id (see untested notes) and its next pull reports `pulled_verified`.
- **Rollback:** `systemctl disable --now osborn-brain-backup.timer`.

Arm the timer only after step 3: an export of the empty pre-restore database would become the newest export.

## 7. Console tunnel

Make step 4's temporary access permanent: update `HostName` of `daoplatform-console` in `~/.ssh/config`
([CLOUD-CONSOLE.md](CLOUD-CONSOLE.md)) and replace the pinned host key in `known_hosts` with the one read over TAT.

- **Verify:** `sh scripts/cloud-console-tunnel.sh` then `http://brain-cloud.localhost:43127/` loads;
  `ssh daoplatform-console id` is refused; a forward to any other port is refused.
- **Rollback:** restore the previous `~/.ssh/config` entry; host-side revocation is in CLOUD-CONSOLE.md.

## 8. DNS switch (owner, Alibaba Cloud console)

Only names Brain owns: `ledger.osbornpa.com` → the new public IP (only if step 5 moved the ledger). Lower the
TTL beforehand. `daoplatform.ai` belongs to Daoplatform's owner.

- **Verify:** `dig +short ledger.osbornpa.com` returns the new IP; the HTTPS acceptance checks pass; PA's
  reading loop reports durable receipts.
- **Rollback:** point the record back to the old IP while the old instance still exists.

## Read-only check against the live host

```sh
HOST$ sudo python3 -I $T/bootstrap_host.py --check --with-backup-timer
```

It takes no lock, writes nothing (bytecode writing is disabled; installed credentials are validated in
place with the relay's own `read_key`), never prints secret values and exits 0 (no drift) or 3 (drift).
Anything the repository does not describe (for example Jev egress units or `typesafe.json`) is listed under `extra`.

### Live host as the reference (first read-only check, 2026-10-08)

The first `--check` on `lhins-cafjip8t` (release `release-retry-791040a9fb5d`) reported drift; the expected
state now follows production:

| Finding | Resolution |
|---|---|
| `deepseek.json` `credential_invalid` | The live file also carries `platform` and `saved_at`. Bootstrap now validates credentials with `deepseek-egress.py`'s own `read_key`, which accepts them; the bundle accepts the same shape, so the live file can be pasted verbatim |
| extra `osbornbrain.slice` | Added verbatim as `ops/cloud/osbornbrain.slice` (aggregate CPU 60%, memory 2G) and installed by bootstrap |
| mount unit differs | The live definition (`nodev,nosuid,noexec,nofail`, `TimeoutSec=15`) is now canonical |
| stricter live modes | Expected now: `/etc/osborn-brain` 0700, `osborn-brain.service.d` 0700, `bun`/`claude` 0555, `deepseek-egress.py` 0444. `install_release.py` never rewrites these paths (it writes unit files inside the drop-in directory, and only compares the relay's content), so the two scripts agree |
| `/var/lib/osborn-brain` 0755 (expected 0700) | **Known deviation:** `--check` reports it under `info.known_deviations`, not as drift, and `apply` never changes it on an existing volume. A fresh volume is built 0700 (CI exercises Brain, backup and restore that way). Tightening the live host to 0700 is an owner-approved step: `chmod 0700 /var/lib/osborn-brain` in a window, then `--check` |
| `/var/lib/osborn-brain/intake` missing | `runtime.ts` requires the cloud machine's single `source_roots` entry to exist as a private directory (`ima_inbox` is refused for cloud machines). Bootstrap now expects exactly the roots the installed `runtime.json` names, and creates `DATA/intake` only for a fresh build's own config. If the live config names `DATA/intake` while it is missing, Brain cannot restart: that remains drift |

## Phase 2 (owner-approved): live drill on a temporary instance

Requires explicit owner approval because it creates a paid resource. Proposed shape:

1. Create a temporary Lighthouse instance in ap-singapore, same VPC, smallest size meeting the prerequisites,
   with a deletion date set.
2. Run steps 1–4 and 6 with a **separate synthetic PA owner UUID and no real DeepSeek/PA keys** (or keys with a
   zero budget), so the drill instance can never claim the owner's jobs; keep Brain paused throughout.
3. Restore the real latest export (step 3) and record the measured whole-host RTO in CLOUD-BACKUP.md.
4. Run `--check` and `install_release.py --check-drift`; compare `--check` output with the live host's.
5. Skip steps 5, 7 and 8 (no Caddy, no DNS); destroy the instance and the one-time keys; record receipts
   under `~/.osborn/verification/` (no secrets in Git).

## Honest notes: still untested

- No real host has been rebuilt; CI runs on a GitHub runner with stubbed egress relays and a synthetic `claude`.
  The real `bun`/`claude` download and checksum steps are manual.
- After the alignment above the live host has not been re-checked; run the read-only `--check` again and expect
  only `known_deviations` in `info`.
- `backup_pull.py`'s `TatFetcher` defaults to instance `lhins-cafjip8t`; a new instance id needs a code change
  (and a reinstall of the pull agent) before the Mac pulls from it.
- The ledger steps (5), the tunnel host key pinning (7) and DNS (8) are documentation only. The build command of
  the ledger's `container-entry.js` is not recorded in this repository.
- Spend between the last export and the loss of the old host is not in the restored ledger; step 4 depends on
  external evidence. PA-side claims made after the export are reconciled by hand.
- A rebuilt Brain gets a new host SSH key and IP; anything pinned to the old ones (known_hosts, firewall
  allowlists outside this repository) must be updated by hand.
- `apply` never restarts a running unit. When it repairs the file of a unit that is already active, it reloads
  systemd and reports `"status": "restart_required"` (exit 3) with the units to restart; `--check` reports
  `restart_pending` until they are restarted. On a running host prefer `install_release.py`.


## Per-user sealing, erase and restore (P3-c, spec 7.4)

Status: source implementation with a CI drill (`tests/security/drill.test.ts`); not deployed. **Nothing in this
section has run on the live host.**

Records that carry user content are encrypted per user (AES-256-GCM, AAD `{table, row_id, user_id,
key_version}`): snapshot raw files, artifacts, receipts/results/raw receipts and the content fields of the
publication and feedback journal records. Ids, states, times, `user_id` and hashes stay plaintext. **Erasing a user
is destroying that user's keys**; the append-only triggers are untouched. The classified surface is
`src/security/encryption-surface.ts`; `bun run scripts/encryption-surface.ts --check` fails when a schema column is
not classified (CI), `--list` prints the surface, `--scan <dir>... --needle <text>...` byte-searches a tree.

### Where keys live (and never go)

`osborn-brain.service` has no network and can write only `/var/lib/osborn-brain`, so everything the service
touches lives there; root-only places (`/etc`, `/var/backups`) are used by the operator tools and the nightly export.

| Location | Content |
|---|---|
| `/var/lib/osborn-brain/user-keys/<user>/<key_version>.key` (0600, directory 0700) | host key, **outside** `state/` |
| `/var/lib/osborn-brain/escrow/user-keys/<user>/<key_version>.key.cms` | escrow copy encrypted for the backup certificate, written **before** the key is first used; destroyed with the key |
| `/var/lib/osborn-brain/escrow/spool/{requests,receipts,ops}` | the erase spool the Mac answers through TAT (`serve-escrow`) |
| `/var/lib/osborn-brain/escrow/backup-recipient.pem` | service-readable copy of the (public) backup certificate (bootstrap installs it) |
| `~/.osborn/brain-cloud-backup/user-keys/<user>/<key_version>.key.cms` on the Mac | pulled by `backup_pull.py sync-user-keys`; excluded from Time Machine; README inside |
| `/var/lib/osborn-brain/erase-ops/`, `tombstones.log` | erase intent, local tombstone chain |
| `/var/lib/osborn-brain/control/` | `fence.sock`, `restore-session.json`, `watermark-proof.json`, `deletion-ledger.json` (ledger credentials, 0600) |

Keys are excluded from `backup_export.py` archives (`backup_member_key_material`), from `backup.ts` internal backups
(`forbidden` names), and from any HOST-REBUILD archive (none of these directories is inside `state/`).
`bootstrap_host.py` creates the directories and the certificate copy.

### One-time migration of the plaintext store (rollout step, hard-paused)

`brain-seal-migrate` (service stopped, Brain hard-paused, `cloud_machine.owners` already migrated):

```sh
HOST$ bun src/cli/brain-seal-migrate.ts build   --runtime-root /var/lib/osborn-brain/state --keys-dir /var/lib/osborn-brain/user-keys \
        --escrow-recipient /var/lib/osborn-brain/escrow/backup-recipient.pem --escrow-dir /var/lib/osborn-brain/escrow/user-keys
HOST$ bun src/cli/brain-seal-migrate.ts verify  --runtime-root … --keys-dir …     # counts, every sealed column/file vs the original, no old plaintext
HOST$ bun src/cli/brain-seal-migrate.ts switch  --runtime-root …                  # state -> state.old-plaintext, state.v2 -> state
# add "sealing": {} to cloud_machine in runtime.json, start the service, check health
HOST$ bun src/cli/brain-seal-migrate.ts destroy --runtime-root … --also /var/lib/osborn-brain/config-backup-* \
        --also /var/backups/osborn-brain/brain-*.cms --also /var/backups/osborn-brain/brain-*.json \
        --scan /var/lib/osborn-brain --scan /var/backups/osborn-brain
MAC$  # every pulled export *.cms from before the migration is plaintext history: delete them and the unpacked work
```

The new store is built beside the old one (`brain.v2.sqlite`, `state.v2/`): the append-only tables cannot be
rewritten in place. Each step is gated by a journal (`seal-migration.json` beside `state/`): `switch` runs only after `verify` succeeded, `destroy` only after `switch`; a failed or rejected build is removed with `discard` and rebuilt. `destroy` overwrites and unlinks the old tree, internal backups, exports and rollback copies,
then scans the survivors for fragments of the old plaintext; any hit fails the step. The fragments (short windows of the old text) are written 0600 to `seal-migration.needles` beside `state/` before the first deletion so a stopped `destroy` can be rerun, and shredded after a clean scan. After
`switch` there is no way back to plaintext.

### Erase

`sudo -u osborn-brain bun src/cli/brain-erase.ts erase <user> --config /var/lib/osborn-brain/state/config/runtime.json`
(outside the service sandbox, so it has the network for the ledger) after PA put
the user's operation in `erase_pending`. The operation is recorded (host and Mac) and advanced one idempotent step at
a time; run `resume <op_id>` after any interruption, also with the service stopped. Steps: 0 online tenant fence
(local work stopped, callbacks drained, memory released, aborted tasks listed with their usage) -> 1 destroy host
keys (only after the Mac acknowledged the exact operation record, including aborted tasks and their usage: the host writes it to the escrow spool, `serve-escrow` copies it and writes `acks/<op_id>.json {sha256}`; `erase` otherwise stops pending at step 1, nothing destroyed) -> 2 the Mac destroys its copy and returns an RSA-signed receipt (`backup_pull.py serve-escrow` answers the
host's spool through TAT; an unreachable Mac leaves the erase at step 2, fenced) -> 3 local tombstone +
`tombstone_append` (CAS, replay-safe) + confirmation line -> 4 `erase_receipt` to PA. Until step 4 the tenant is
fenced (no claim, processing, feedback). A host with no key, no tombstone and an unfinished erase op is a normal
recovery state; a key missing with none of those refuses to start (`user_key_missing`).

### Restore

After `bootstrap_host.py restore` of a cipher backup (or a sealing-enabled runtime) the service is left **stopped**
(`restored_stopped_pending_watermark`) and `/var/lib/osborn-brain/control/restore-session.json {restored_at, backup_id}`
exists. **Only then** the next start needs the deletion-ledger watermark. The sandboxed service has no network, so the
operator first runs `sudo -u osborn-brain bun src/cli/brain-watermark.ts verify --config …`: the local tombstone chain
is continuous, the ledger chain is continuous and its hashes recompute, every Brain tombstone in the ledger exists
locally with the same hash, the heads agree, and no erased user has a key on the host. It leaves
`watermark-proof.json {backup_id, local_head}`; the service consumes the proof (and the session file) at start and
refuses (`restore_watermark_required` / `restore_watermark_failed`) when the proof is missing, for another restore or
for another log; start the service (`systemctl start osborn-brain`) only after the proof and the key import. Ordinary restarts never touch the ledger. Escrowed keys are re-imported with
`brain-keys import <user> <version> --config … --key-file …` (decrypted on the Mac with the owner key); it refuses a
user that has a tombstone or a ledger subject. Backups made from a sealed store carry `manifest_version: 2,
cipher: true`: payload hashes cover ciphertext; `backup_pull.py drill` restores them without any key.

Known limit of the sandbox: the service cannot reach the ledger, so the start-up auto-resume of an unfinished erase
only works where the host process has network; otherwise run `brain-erase resume <op_id>` (the tenant stays fenced
meanwhile).
