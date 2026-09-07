---
type: implementation_contract
status: reviewed
topic: OSBORN Brain Today Telegram delivery and C-09 receipt ingestion
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: ADR-008, executable Brain/PA interfaces, strict input schema, and negative-path tests
related:
  - "[[ADR-008 - Today Delivery and Same-Day Receipt Bridge]]"
  - "[[OSBORN Brain - P1 Today Brief Budget Contract]]"
  - "[[OSBORN Brain - Card Feedback Event Contract]]"
  - "[[OSBORN Brain - Longitudinal Value Observation Contract]]"
  - "[[OSBORN Brain - Today Delivery Runbook]]"
tags:
  - "#osborn/brain"
  - "#implementation"
  - "#telegram"
  - "#value"
curation_version: osborn-vault-curator-v0.7
---

# OSBORN Brain — Today Delivery and Receipt Contract

## Status

**Implementation accepted; real elapsed evidence remains `WAITING`.** The contract connects the existing 0–3 Today brief and feedback state machine to the owner's existing PA Telegram channel. It proves dry-run isolation, authenticated live delivery, retry idempotency, callback deduplication, and atomic same-day C-09 recording. It does not claim that a real card has been delivered until production runtime files and Telegram acknowledgement prove it.

## Local Input Contract

The default input path is `runtime/today-input.json`, validated against `config/today-runtime-input.schema.json` as `osborn-today-runtime-input-v1`. It contains:

- authoritative `sourceEventOffset`;
- a canonical Registry snapshot;
- the explicitly authorized canonical IDs;
- precomputed forgotten, verified-contradiction, or actionable-gap candidates;
- a fixed `cardBudget` from 0 through 3;
- optional sensitive-source enablement, which remains false unless separately authorized.

The file path must be absolute, non-root, regular, and not a symlink. The loader opens with `O_NOFOLLOW`, limits input to 5 MiB, rejects additional properties and invalid nested data, and injects the current UTC time itself. A file-provided `now` is forbidden. Missing input is the only condition returning `no_input`; malformed or unsafe input fails closed.

Before live delivery, `brain today refresh` rebuilds the Registry and source offset from `runtime/ledger.sqlite`, verifies every candidate's current path and provenance event, and atomically replaces the input. Schema validity does not establish the candidate claim itself: the operator must still ensure every precomputed reminder, contradiction, or gap is genuine. Refresh never creates candidate facts. Generated fixtures and manually invented event IDs are prohibited from production input.

Previously shown stable card IDs are excluded before category ranking. The live delivery service repeats the global check before transport, so a stale or hand-built snapshot cannot resend the same card on a later date.

## CLI Contract

```text
brain today deliver  --runtime-dir <absolute> [--input <absolute>] [--dry-run|--live] [--pa-base-url <HTTPS>] --json
brain today refresh  --runtime-dir <absolute> [--input <absolute>] --json
brain today receipts --runtime-dir <absolute> [--pa-base-url <HTTPS>] --json
brain today operations --runtime-dir <absolute> --maintenance-minutes <n> --queue-opening <n> --queue-arrivals <n> --queue-handled <n> --queue-closing <n> --json
brain today backup --runtime-dir <absolute> [--backup-root <absolute>] --json
brain today verify-backup --manifest <absolute> --json
brain today restore --manifest <absolute> --target-runtime <new-absolute-path> --json
```

- Delivery defaults to `--dry-run` and does not require a credential.
- `--live` and receipt polling read `CRON_SECRET` only from the environment; there is no secret CLI option.
- The default PA base URL is `OSBORN_PA_BASE_URL` or `https://humaner.me`.
- Non-local HTTP is rejected; production must use HTTPS.
- `no_input`, `empty`, and `dry_run` perform no Telegram call, ledger write, delivery-state write, or C-09 write.
- A valid callback can be durably applied before operational metrics exist; evidence materialization is deferred until both real facts are present.
- Backup verification and restore require no PA credential. Restore only targets a path that does not exist and never overwrites live state.

## PA HTTP Contract

Both methods require exact `Authorization: Bearer <CRON_SECRET>` authentication.

### `POST /api/brain-today`

Accepts a strict `osborn-brain-telegram-message-v1` object with one idempotency key, plaintext message, and one through five fixed callback buttons. The route rejects extra fields, malformed card IDs, arbitrary callback commands, NUL bytes, and oversized values.

Successful responses are:

```json
{ "ok": true, "status": "delivered", "message_id": "991" }
```

or an idempotent replay with `status=duplicate` and the original message ID. An in-progress uncertain delivery returns 409. Missing Redis/Telegram dependencies return 503 and never become a successful local `card.shown` event.

Brain messages explicitly disable Telegram HTML parsing. Titles, reasons, and paths are treated as plaintext, so source text cannot create Telegram markup.

### `GET /api/brain-today`

Returns at most 500 persisted callback receipts. Retrieval does not delete them. Brain's receipt table provides durable local deduplication, while Redis retains the bounded list for 21 days so a local outage does not turn a transient poll failure into silent loss.

## Callback and Feedback Mapping

The existing Telegram webhook first validates Telegram's secret header, then requires an explicitly configured owner chat allowlist for `ob1:*` callbacks. Unlike the legacy message path, the Today callback path fails closed if no allowlist exists.

| Telegram button | Callback | Existing ledger command | C-09 interpretation |
|---|---|---|---|
| `有用` | `ob1:o:<card_id>` | `card.opened` | useful=true, positive=false |
| `仍重要` | `ob1:a:<card_id>` | `card.acted` | useful=true, positive=true |
| `稍后` | `ob1:s:<card_id>` | `card.snoozed` | useful=true, positive=false |
| `不相关` | `ob1:d:<card_id>` | `card.dismissed` with `irrelevant` | useful=false, noise=true |
| `撤销` | `ob1:u:<card_id>` | `card.undo` for latest active user transition | restored active state; undo=true |

No response leaves all subjective/action flags false. This is conservative: missing ratings cannot improve the usefulness rate. The observation includes every shown card, not only cards with clicks.

## Evidence Integrity

A receipt is eligible only when:

1. its callback and card IDs match fixed formats;
2. it is not future-dated;
3. a successful local delivery record exists;
4. callback and display are on the same Los Angeles local date;
5. elapsed morning-flow time is from 0 through 3,600 seconds;
6. the receipt has not already been applied.

Accepted callbacks append existing feedback events. C-09 evidence is materialized only when the same local day also has an explicit operating record: maintenance minutes plus Review Queue opening, arrivals, handled, and closing, with `opening + arrivals - handled = closing`. No missing counter defaults to zero. The observation write uses 0600 temporary files, fsync, rename, fixed `data_origin=real`, fixed `receipt_mode=same_day`, and all shown cards. Cross-day callbacks are recorded as rejected transport receipts, not backfilled product evidence.

Undo recomputes usefulness, positive-action, and noise flags from the active feedback projection rather than historical event presence. The observation retains `undo=true` while the reverted action no longer counts as active product value.

## Backup and Recovery Contract

The backup set contains whichever authoritative C-09 files exist: `ledger.sqlite`, `today-delivery.sqlite`, `value-observations.json`, and `today-input.json`. SQLite snapshots use `VACUUM INTO`; each file is mode 0600 and listed in `osborn-brain-today-backup-v1` with exact byte length and SHA-256. Every create command verifies hashes and `PRAGMA integrity_check` before returning success, then retains the newest 30 verified snapshots by default. Retention never deletes a damaged, symlinked, staging, or unknown entry; those are reported as `skipped` for operator review. Recovery writes atomically to a new runtime directory and includes the source manifest; it refuses any existing target. Credentials, Redis transport cache, generated fixtures, and logs are not backup members.

The 2026-07-19 live-state drill restored a verified three-file snapshot into a new internal-disk target and matched the authoritative logical state: ledger offset 43 with 43 events, one delivery, zero receipts, 21 candidates at source offset 43, and no observation file. A second restore to the same target failed closed. This proves the local recovery mechanism, not off-host disaster recovery or C-09 product value.

## Non-Claims

- Passing tests does not start the 14-day clock.
- Deploying the PA route does not create a real candidate.
- Enabling launchd with no input does not create an active day.
- A Telegram send without a valid Brain acknowledgement does not count as shown.
- This bridge does not authorize sensitive sources, a new connector, P2, P3, or a Cockpit.
