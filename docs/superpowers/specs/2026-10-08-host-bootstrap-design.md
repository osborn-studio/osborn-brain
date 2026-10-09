# Host bootstrap ("rebuild the host", phase 1) — design

2026-10-08. Scope: provision a cloud Brain host from nothing, compare a host against the expected
state read-only, and restore state from the real encrypted backup, all exercised in CI on a
disposable Ubuntu. No paid resources, no DNS, no contact with `lhins-cafjip8t`.

## Problem

Upgrades (`install_release.py`), worker settings (`configure_machine.py`) and backups
(`backup_export.py` / `backup_pull.py`) are scripted, but the first provisioning of a host only
exists as `provision()` inside the CI script `scripts/verify-cloud-install.py`. Its secrets are
synthetic and inline. A real rebuild has never been rehearsed and `CLOUD-BACKUP.md` lists the
whole-host RTO as "untested".

## Shape

`ops/cloud/bootstrap_host.py`, one stdlib-only module, reusing `install_release.py` (paths,
rendering, staging, sandbox) and `backup_pull.py` (CMS decrypt, safe extraction, sidecar checks).

| Mode | Effect |
|---|---|
| `--check [--with-backup-timer]` | Read-only. JSON `{status, missing, different, extra, info}`; exit 0 = no drift, 3 = drift. Takes no lock, writes no file, never prints secret content |
| `--dry-run …` | The ordered actions `apply` would take; validates (and decrypts) the bundle in memory; changes nothing |
| `apply …` | Converges the host; a second run reports `unchanged` with no actions |
| `keygen --out <dir>` | On the host: a one-time RSA-4096 key and certificate for the operator to encrypt to |
| `seal --cert … --in … --out …` | On the operator Mac: CMS-encrypt (AES-256, RSA-OAEP-SHA256) a bundle to that certificate |
| `reseal-backup …` | On the operator Mac: decrypt a backup `.cms` with the owner's backup key and re-encrypt the identical plaintext to the one-time host certificate (the owner's key never reaches the host) |
| `restore …` | On the host: decrypt the resealed backup, check the plaintext hash against the original sidecar, verify and restore it with the installed release's own `verifyBackup`/`restoreBackup` in the Brain sandbox, force the hard pause through Brain's store if needed, swap it into `state/` with Brain stopped, restart, and roll back on any failure |

### Expected state

One ordered list of resources drives all three modes: system users (`osborn-brain`, two egress
users, `brain-console` with a `*` password), directories and modes, `bun`/`claude` binaries,
repository files (egress relay, backup exporter, logrotate, sshd Match block), rendered units
(main service and drop-ins, DeepSeek and PA egress sockets/services, console bridge, backup
service/timer, the `data.img` mount unit), operator-supplied files (credentials, backup
recipient, tunnel key), the loop volume, the state tree, create-only files (`runtime.json`,
`local-console.json`, the two service logs), and unit enablement/activity. Jev egress is not
enabled in production and is deliberately absent; on a host that has it, `--check` lists it as extra.

Resource policies:

- **exact**: content, mode and owner must match (repository files, units).
- **operator**: content comes only from the bundle; `--check` validates presence, mode, owner and
  format without reading values into the report.
- **create-only**: written once (`runtime.json` is later changed by `install_release.py` and
  `configure_machine.py`); `--check` validates invariants (runtime root, provider, dependency paths,
  current release) rather than bytes.
- The release drop-in is rendered for the release it already points at (as `--check-drift` does);
  only a host with no release stages the archive given to `apply`.

The live host is the reference (first read-only check, 2026-10-08): its mount unit, `osbornbrain.slice`,
stricter modes and credential format are canonical; its 0755 Brain volume root is a known deviation
reported as info, never drift, and never changed by `apply`; source roots follow the installed `runtime.json`.
See HOST-REBUILD.md.

"Extra" means anything in Brain's namespaces that the list does not name: `osborn-brain*` units
and drop-ins in `/etc/systemd/system`, files in `/etc/osborn-brain`, `/opt/osborn-brain/{bin,egress,backup}`,
`osborn*` sshd drop-ins and `osborn-brain*` users.

### Secrets

Never generated, never embedded, never logged. The operator builds
`{"schema": "osborn-brain-host-secrets/1", deepseek, pa_machine, backup_recipient_cert,
console_public_key, cloud_machine}` on the Mac, seals it to the one-time host certificate, and
`apply --secrets <bundle.cms> --key-dir <dir>` decrypts it in memory. Field formats are the ones
the egress relay and runtime already enforce. A missing field, an unexpected field, or a missing
installed secret without a bundle refuses the whole run before any change (fail closed). After the
run the operator shreds the one-time key, as with the personal ledger's `install-config.sh`.
`cloud_machine` is in the bundle because the backup does not carry `runtime.json` and the
runtime refuses a budget that disagrees with the restored ledger.

### Restore

The backup private key stays on the Mac. `reseal-backup` streams decrypt→encrypt through
`openssl` without writing plaintext to disk, after checking the export against its sidecar. On
the host, `restore` re-checks `plaintext_sha256` against the original sidecar, so the resealed
bundle is bound to the verified export. Brain's own code decides validity (`verifyBackup`,
`restoreBackup`, `LocalConsoleStore` open-without-change), inside the same no-network sandbox the
installer uses. The previous `brain.sqlite`, `sources/`, `artifacts/` and `local-console.json`
are kept in `pre-restore-<time>` on the Brain volume. The report carries the logical fingerprint of
the restored database before Brain starts. After the restart, the budget ledger needs the usual
startup reconciliation before anything resumes.

## CI drill (`cloud-install` job)

`provision()` becomes "seal a synthetic bundle, `bootstrap_host.py apply`, `--check` = no drift,
`apply` again = unchanged". Egress relays are stubbed with runtime drop-ins under
`/run/systemd/system`, which `--check` does not scan. The existing steps (drift, dry run,
rollback, upgrade, configure, budget migration, console bridge, tunnel, backup cycle) run
unchanged on the bootstrapped host. Then a new rebuild step:

1. record the budget state, keep the pulled `.cms` and its sidecar;
2. tear the host down completely (units, users, files, volume) and assert `--check` reports drift;
3. new one-time key, new bundle (same `cloud_machine`), `apply` from scratch, `--check` clean,
   `apply` again unchanged;
4. `reseal-backup` with the test owner key, then `restore`; the restored fingerprint equals the
   drill's, the budget bindings and committed spend match, Brain is paused and demands a startup
   reconciliation, which the console accepts;
5. `install_release.py --check-drift` reports no differences; `--check` stays clean.

## Tests

`ops/cloud/test_bootstrap_host.py` (unittest, run by `bun test` through the existing discovery):
bundle validation and fail-closed refusal, real `openssl` keygen/seal/open round trip and
tampering, the reseal plaintext binding, expected-state contents, drift classification with a
fake host on a temporary root (including "no secret value in the report"), apply idempotency,
create-only preservation, the state swap and its rollback, and the CLI mode mapping.

## Not in scope

DNS, buying an instance, the Daoplatform Caddy and ledger container (runbook only), the Jev relay,
and any change on the live host.
