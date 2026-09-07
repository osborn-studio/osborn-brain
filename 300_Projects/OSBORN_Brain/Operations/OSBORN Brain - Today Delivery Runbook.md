---
type: runbook
status: reviewed
topic: OSBORN Brain Today delivery activation, monitoring, and rollback
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-19
confidence: high
review_state: approved
source: ADR-008, launchd templates, Brain CLI, PA route, and production-path checks
related:
  - "[[ADR-008 - Today Delivery and Same-Day Receipt Bridge]]"
  - "[[OSBORN Brain - Today Delivery and Receipt Contract]]"
  - "[[2026-07-18-C-09-today-delivery-path]]"
tags:
  - "#osborn/brain"
  - "#operations"
  - "#telegram"
  - "#runbook"
curation_version: osborn-vault-curator-v0.7
---

# OSBORN Brain — Today Delivery Runbook

## Preconditions

Do not enable the LaunchAgents until all checks pass:

1. PA `/api/brain-today` is deployed on the intended production alias.
2. An unauthenticated GET returns 401, not 404 or 200.
3. PA production has `CRON_SECRET`, Telegram bot/chat/allowlist/webhook values, and `KV_REST_API_URL` plus `KV_REST_API_TOKEN`.
4. The local protected PA env file exists at `/Volumes/AIMATE_WORK/Developer/CodeX/Osborn-PA/apps/web/.env.local`, is owned by UID 501, and has no group/other permissions. The legacy ClaudeCode copy is rollback-only and is not the scheduler default.
5. `runtime/today-input.json` is either absent intentionally or contains genuine, explicitly curated candidates. Never copy a unit fixture into this location.
6. `brain today refresh` succeeds, proving that candidate event IDs, paths, sensitivity, Registry, and ledger offset reconcile.
7. A local dry-run succeeds before the first live attempt.

## Dry-Run

For the reviewed 2026-07-19 Vault batch, provision only after every source hash still matches:

```bash
bun run provision:today-candidates \
  --vault-root "/Volumes/AIMATE_WORK/osborn knowledge"
```

This command reads source notes without editing them, captures bounded derivative evidence through
the authoritative ledger, merges rather than discards existing candidates, and is idempotent. A
source hash mismatch stops the whole preflight before any new ledger write. Do not change a stored
hash merely to bypass review; create and review a new batch instead.

```bash
bun run src/cli/brain.ts today refresh \
  --runtime-dir /Volumes/AIMATE_WORK/Developer/CodeX/Osborn-brain/runtime \
  --input /Volumes/AIMATE_WORK/Developer/CodeX/Osborn-brain/runtime/today-input.json \
  --json

bun run src/cli/brain.ts today deliver \
  --runtime-dir /Volumes/AIMATE_WORK/Developer/CodeX/Osborn-brain/runtime \
  --input /Volumes/AIMATE_WORK/Developer/CodeX/Osborn-brain/runtime/today-input.json \
  --dry-run \
  --json
```

Expected states:

- `no_input`: no snapshot exists; no send and no active day;
- `empty`: snapshot is valid but no eligible card exists; no send and no active day;
- `dry_run`: one through three previews; still no send and no active day.

Any validation error blocks activation. Do not edit timestamps or IDs merely to make the command pass.

## Enable

The installer requires the exact audited owner/repository and an explicit flag:

```bash
./ops/bin/install-osborn-brain-today-launchd.sh --enable
```

It validates all three plists, copies the wrapper to `/Users/osborn/.osborn/bin/osborn-brain-today`, installs only these exact labels, and bootstraps them into `gui/501`:

- `com.osborn.brain-today-delivery` — 07:00 local time;
- `com.osborn.brain-today-receipts` — every 300 seconds and at load.
- `com.osborn.brain-today-backup` — 20:00 local time to the internal disk.

No secret is copied into a plist. The wrapper loads the protected CodeX PA env file at execution time and refuses symlinks, unsafe ownership, or group/other permissions.

## First Live Acceptance

Before relying on the next 07:00 run, invoke the installed delivery wrapper once only if a genuine eligible card exists:

```bash
/Users/osborn/.osborn/bin/osborn-brain-today deliver
```

Accept only when all are true:

- JSON says `delivered` or an expected idempotent `already_delivered`;
- Telegram contains the expected plaintext card and five fixed buttons, including `撤销`;
- a retry produces no second Telegram message;
- local `runtime/today-delivery.sqlite` contains that local-day delivery;
- `runtime/value-observations.json` is still absent until the owner actually clicks a same-day button.

After a real click, receipt polling appends the matching `card.*` event. It does not invent maintenance or queue facts. Record those facts explicitly before the day ends:

```bash
bun run src/cli/brain.ts today operations \
  --runtime-dir /Volumes/AIMATE_WORK/Developer/CodeX/Osborn-brain/runtime \
  --maintenance-minutes <actual-minutes> \
  --queue-opening <actual-opening> \
  --queue-arrivals <actual-arrivals> \
  --queue-handled <actual-handled> \
  --queue-closing <actual-closing> \
  --json
```

The command rejects unreconciled arithmetic. Queue opening is immutable for the day; maintenance, arrivals, and handled counters can only increase. If the callback arrived first, this command materializes the deferred observation. If operations were recorded first, the receipt poll materializes it. Only the combination is the first possible C-09 clock tick.

## Monitoring

```bash
launchctl print gui/501/com.osborn.brain-today-delivery
launchctl print gui/501/com.osborn.brain-today-receipts
launchctl print gui/501/com.osborn.brain-today-backup
tail -n 100 /Users/osborn/Library/Logs/osborn-brain/today-delivery.err.log
tail -n 100 /Users/osborn/Library/Logs/osborn-brain/today-receipts.err.log
tail -n 100 /Users/osborn/Library/Logs/osborn-brain/today-backup.err.log
bun run observe:value
```

Interpret `observe:value` honestly. Before 14 active days and 20 cards it must remain `WAITING`, regardless of provisional rates.

## Failure Handling

| Symptom | Meaning | Action |
|---|---|---|
| production route 404 | PA bridge not deployed | keep both LaunchAgents disabled |
| production route 401 without auth | expected fail-closed surface | proceed to authenticated dry/live check |
| `no_input` | no real snapshot | fix the upstream read-model/input process; do not send filler |
| `invalid_provenance` | candidate no longer reconciles with the authoritative ledger/Registry | correct or remove the candidate fact; never bypass refresh |
| `mailbox_unavailable` | KV/Redis missing or down | fix PA environment/service; no C-09 write occurred |
| `telegram_unavailable` | Telegram explicitly rejected before acknowledgement | retry is safe after reservation release |
| `delivery_state_unavailable` or `delivery_in_progress` | network/response/storage outcome may be uncertain | inspect Telegram/logs; do not clear the same-day hold |
| callback rejected | late, malformed, future, unknown, or invalid state transition | preserve rejection; never backdate |
| operations rejected | counters are missing, decrease, or do not reconcile | inspect actual same-day Review Queue facts; do not enter convenient zeros |
| backup verification fails | bytes, hash, or SQLite integrity differs | quarantine that backup and use the latest independently verified snapshot |
| repository volume unavailable | local authority is offline | restore the mount; do not recreate state elsewhere |

## Disable and Rollback

Disable only the three exact jobs:

```bash
launchctl bootout gui/501 /Users/osborn/Library/LaunchAgents/com.osborn.brain-today-delivery.plist
launchctl bootout gui/501 /Users/osborn/Library/LaunchAgents/com.osborn.brain-today-receipts.plist
launchctl bootout gui/501 /Users/osborn/Library/LaunchAgents/com.osborn.brain-today-backup.plist
```

Disabling delivery does not require deleting evidence. Preserve `ledger.sqlite`, `today-delivery.sqlite`, and `value-observations.json` for audit. If PA code must roll back, deploy the prior PA build after all three jobs are stopped. Do not remove Redis receipts until the local ledger proves all eligible callbacks were either applied or explicitly rejected.

## Backup Verification and Recovery Drill

Create an on-demand snapshot before any runtime repair:

```bash
bun run src/cli/brain.ts today backup \
  --runtime-dir /Volumes/AIMATE_WORK/Developer/CodeX/Osborn-brain/runtime \
  --backup-root /Users/osborn/.osborn/backups/brain-today \
  --retain 30 \
  --json

bun run src/cli/brain.ts today verify-backup \
  --manifest /Users/osborn/.osborn/backups/brain-today/<timestamp>/manifest.json \
  --json
```

Recovery is deliberately non-destructive. Stop all three jobs, verify the selected manifest, and restore into a path that does not exist:

```bash
bun run src/cli/brain.ts today restore \
  --manifest /Users/osborn/.osborn/backups/brain-today/<timestamp>/manifest.json \
  --target-runtime /Users/osborn/.osborn/recovery/brain-today-<timestamp> \
  --json
```

Inspect the recovered SQLite integrity, ledger head, delivery rows, and observation report before any manual cutover. The restore command never overwrites `runtime/`; replacing live authority is a separate, explicit operator decision after the jobs are stopped.

The scheduled backup performs verification before success and keeps the newest 30 independently verified snapshots. `retention.pruned` counts only old verified snapshot directories. Any damaged, unexpected, staging, or symlink entry increments `retention.skipped` and remains in place for investigation. Never lower retention below two; do not delete a skipped entry until its provenance and replacement recovery point are understood.

The completed live-state drill is recorded in [[2026-07-19-C09-recovery-drill]]. It is safe to inspect its recovered runtime, but it is not the live authority and must not be used to backfill an observation.

## Daily Product Ritual

The owner spends at most three minutes on at most three cards, clicks exactly the disposition that matches reality, records actual maintenance/queue facts, and does not “help the metric.” Use `撤销` only to reverse the latest mistaken action. No eligible card means no active day. Previously shown cards are not sent again; add only new genuine candidate facts. After 14 active dates and 20 real cards, run `bun run observe:value`, then `bun run gate:c`; accept `PASS`, `ITERATE`, or `STOP` as produced.
