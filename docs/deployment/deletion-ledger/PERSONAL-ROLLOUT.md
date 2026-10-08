# Personal deletion ledger rollout (owner beta)

Status (2026-10-08): **personal ledger live at `https://ledger.osbornpa.com/v1/deletion-ledger`; HTTPS acceptance passed; PA enablement in progress.**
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

## Executed (2026-10-08, from merged main a7b4220)

| Step | Result |
|---|---|
| Tooling upload | six files hash-verified against main before install; host `apply-caddy.py` already equal to the repo |
| Synthetic route | `switch-caddy.py off`: `daoplatform.ai` root 200, `/v1/deletion-ledger` 404; synthetic DB and credentials retained |
| Personal config | built on the operator Mac, sent encrypted to a one-time host RSA-4096 key (OAEP-SHA256), installed by `install-config.sh` (0400, UID 10001); key and plaintext shredded |
| Supervision | `brain-ledger.service` enabled; first start failed because host `start.sh` is mode 0644 (the rehearsal always ran `bash start.sh`). Both scripts now invoke it through `bash` (this change); host copies patched identically |
| Site | `apply-site.py check` then `apply`: only the new host route and TLS subject; Let's Encrypt certificate for `ledger.osbornpa.com` (valid to 2027-01-06) |

### HTTPS acceptance (operator Mac, synthetic random subject)

| Check | Result |
|---|---|
| `latest` / `advance` / same-operation retry | durable receipts, retention 36500 days, `Cache-Control: no-store`; retry returned the same receipt |
| Conflicting operation | **503** — by design in managed mode an unproven conflict never maps to a durable 409 (`managed.test.ts`); no receipt issued |
| No auth / bad token | 401 / 401 |
| GET / other path | 404 / 404 |
| Body > 2048 bytes / wrong content type | 413 / 400 |
| Wrong namespace / wrong generation | 409 / 503 |
| 20 sequential `latest` | p50 401 ms, p95 406 ms (Mac → Singapore) |
| Declared 2048-byte body, none sent | HTTP 200 with a zero-byte body and no receipt (known Caddy 2.8 case); PA treats it as `LEDGER_UNAVAILABLE` |
| `systemctl restart brain-ledger` then `latest` | epoch 2 read back (durable across restart) |

## Remaining order

1. PA: owner adds `BRAIN_READING_LEDGER_TOKEN` and `BRAIN_READING_LEDGER_INDEX_KEY` (index key escrowed by the owner);
   URL, namespace, `BACKUP_WINDOW_DAYS=30` (PA export retention), `RUNTIME_GENERATION=1` and `LEDGER_VERIFIED=on`
   are set. Then deploy, policy registration SQL, `BRAIN_READING_ENABLED=owner`, `BRAIN_DAILY_LOOP_ENABLED=owner`.
   `BRAIN_DAILY_AUTOMATION` and learning stay off.

## Accepted for the beta, open gates

- Controlled primary failover with every acknowledged receipt verified, old-primary fencing and
  lagged-standby behaviour: not exercised on the personal namespace. Personal traffic is a single
  owner; a lost acknowledgement after failover could resurrect cleared personalization.
- Index-key/token escrow off the host and the operator Mac; expiry alerting (next expiry above).
- PA production backup restore with generation rotation in an isolated target.
- Caddy 2.8 slow-body case (zero-body HTTP 200): accepted as fail-closed because the PA client
  validates the full receipt and treats it as `LEDGER_UNAVAILABLE` (retry same operation).
