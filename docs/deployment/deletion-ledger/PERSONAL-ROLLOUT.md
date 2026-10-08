# Personal deletion ledger rollout (owner beta)

Status (2026-10-08): **personal namespace provisioned; service cutover and PA enablement pending.**
Owner decisions (PA knowledge loop item 8): renew the Singapore database, serve the ledger at
`ledger.osbornpa.com`, Brain-side operations by the agent, enable the reading plan and the daily
loop only (no daily automation). Follows [owner beta rollout](OWNER-BETA-ROLLOUT.md) and the
[synthetic HTTPS rehearsal](HTTPS-REHEARSAL.md); reuses its reviewed isolation unchanged.

## Done

| Step | Result |
|---|---|
| Renewal | `postgres-nujo9j7v` renewed one month (deal 20261008677182313980211, CNY 362); expiry **2026-11-25 03:33 UTC+8**, auto-renew off |
| Personal database | `brain_ledger_personal`, NOLOGIN owner `brain_ledger_personal_owner`, runtime login `brain_ledger_personal_runtime` (client-role membership and CONNECT only; no TEMP, no public CREATE, no admin attributes); schema at main `ca7fa4e` |
| Enrollment | namespace `6c9fee77-18ff-4209-9b32-737af7514629`, generation 1, `managed_sync` with the single synchronous standby; enrollment flush proof passed |
| Admin path | admin SQL from the operator Mac through a temporary `restrict,port-forwarding,permitopen="10.60.2.10:5432",command="/bin/false"` root key; tunnel closed and key removed afterwards (verified). The administrator password never reached the host |
| Release bundle | host `container-entry.js` equals a fresh `bun build --minify` of main (`ecbb25d1…`); no rebuild needed |

Private evidence: `~/.osborn/verification/brain-ledger-personal-20261008/` (no secrets in Git).

## Remaining order

1. **Retire the synthetic route** on `daoplatform.ai`: `switch-caddy.py off` (reviewed). The synthetic
   database and its credentials stay as recovery evidence; nothing deletes them.
2. **Install the personal config** (`personal/install-config.sh <file> 1`): the JSON
   `{databaseUrl, token, namespace}` travels encrypted to a one-time host RSA key, is installed
   0400 for UID 10001, and the script restarts only the ledger container and requires an
   authenticated durable `latest` at generation 1 inside the container.
3. **Boot persistence and supervision**: install `personal/supervise.sh` and
   `personal/brain-ledger.service` (enable). Every (re)start recreates exactly the owned chains and
   bridge table that `prepare-network.sh` installed (refusing partial state), runs the guarded
   `start.sh`, then waits on the container; `Restart=always` brings it back after an exit or a
   transient database outage at boot. Docker's restart policy stays `no` so the API never starts
   before its firewall rules.
4. **HTTPS site** after DNS `ledger A 43.160.195.112`: `personal/apply-site.py check site.caddy`, then
   `apply`. The only accepted delta is one host route for `ledger.osbornpa.com` (one proxy to the
   ledger upstream under the exact path, 404 otherwise) and the TLS subject; `remove` restores the
   exact pre-apply file. Its private state (`/var/lib/brain-ledger-personal`, root 0700) is created on
   first run. Certificates come from Caddy's existing automatic HTTPS.
5. **Acceptance over HTTPS**: missing/bad auth 401, wrong method/path 404, >2048 bytes 413, wrong
   namespace 409, old generation rejected, duplicate operation returns the same receipt, durable
   readback after a container restart, and the PA client's empty-200 handling (`LEDGER_UNAVAILABLE`).
6. **PA**: owner sets `BRAIN_READING_LEDGER_{URL,TOKEN,INDEX_KEY,NAMESPACE}`,
   `BRAIN_READING_BACKUP_WINDOW_DAYS`, `BRAIN_READING_RUNTIME_GENERATION=1`; after acceptance
   `BRAIN_READING_LEDGER_VERIFIED=on`; policy registration SQL; then `BRAIN_READING_ENABLED=owner`
   and `BRAIN_DAILY_LOOP_ENABLED=owner`. `BRAIN_DAILY_AUTOMATION` and learning stay off.

## Accepted for the beta, open gates

- Controlled primary failover with every acknowledged receipt verified, old-primary fencing and
  lagged-standby behaviour: not exercised on the personal namespace. Personal traffic is a single
  owner; a lost acknowledgement after failover could resurrect cleared personalization.
- Index-key/token escrow off the host and the operator Mac; expiry alerting (next expiry above).
- PA production backup restore with generation rotation in an isolated target.
- Caddy 2.8 slow-body case (zero-body HTTP 200): accepted as fail-closed because the PA client
  validates the full receipt and treats it as `LEDGER_UNAVAILABLE` (retry same operation).
