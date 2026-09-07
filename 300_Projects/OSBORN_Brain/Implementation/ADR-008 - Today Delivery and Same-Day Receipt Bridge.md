---
type: adr
status: accepted
topic: OSBORN Brain Today delivery and same-day receipt bridge
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-18
confidence: high
review_state: approved
source: Gate C scope boundary, existing PA Telegram channel, C-04 Today engine, feedback ledger, and C-09 integrity contract
related:
  - "[[OSBORN Brain - Today Delivery and Receipt Contract]]"
  - "[[OSBORN Brain - Today Delivery Runbook]]"
  - "[[2026-07-18-C-09-today-delivery-path]]"
  - "[[OSBORN Brain - Longitudinal Value Observation Contract]]"
tags:
  - "#osborn/brain"
  - "#architecture"
  - "#telegram"
  - "#evaluation"
curation_version: osborn-vault-curator-v0.7
---

# ADR-008 — Today Delivery and Same-Day Receipt Bridge

## Decision

**Accepted as the minimum operating surface allowed while Gate C is stopped.** The local OSBORN Brain runtime owns deterministic Today selection, delivery state, feedback events, and C-09 evidence. OSBORN PA contributes only its existing Telegram bot/webhook and a bounded Redis mailbox behind a dedicated bearer-authenticated `/api/brain-today` route.

Three local `launchd` jobs operate the path in `America/Los_Angeles` system time:

- authoritative input refresh followed by delivery at 07:00 local time;
- callback receipt polling every 300 seconds.
- automatically verified C-09 state backup to the internal disk at 20:00 local time, retaining the newest 30 verified snapshots.

This is not P2 connector expansion. It adds no source, candidate type, ranking rule, model call, UI, or sensitive-data permission. It makes the already-approved Today and feedback contracts observable by the real owner.

```mermaid
flowchart LR
    L["Append-only ledger"] --> I["Refreshed real-input snapshot"]
    I --> G["Deterministic Today generator"]
    H["Previously shown card IDs"] --> G
    G --> D["Brain delivery service"]
    D -->|"Bearer + idempotency key"| P["PA /api/brain-today"]
    P --> T["Existing Telegram bot"]
    T -->|"Fixed callback"| W["Existing PA webhook"]
    W --> R["Bounded Redis receipt mailbox"]
    R -->|"5-minute pull"| F["Brain feedback ledger"]
    F --> O["Same-day C-09 observation"]
    M["Explicit maintenance + queue facts"] --> O
    O --> B["Checksummed internal-disk backup"]
```

## Authority Boundary

PA is a delivery adapter, not an evidence authority. Redis may retain delivery acknowledgements and callbacks for transport reliability, but it cannot create an active day or decide usefulness metrics. Only Brain can:

1. validate a strict local `osborn-today-runtime-input-v1` snapshot;
2. generate the current-day brief from a trusted runtime clock;
3. append existing `card.*` feedback events;
4. update the local same-day observation file atomically.

The Brain service appends `card.shown` only after PA returns a Telegram message ID. A stable card ID is globally single-delivery across local dates: previously shown IDs are excluded before ranking and checked again immediately before live send. Dry-runs, missing input, empty/no-eligible briefs, repeated cards, failed sends, future callbacks, cross-day callbacks, and callbacks more than one hour after display create no C-09 active day.

Receipt ingestion and evidence materialization are intentionally separate. A valid owner callback is appended to the feedback ledger even when daily operating facts are not yet present. `value-observations.json` is created or updated only after the owner has also recorded explicit maintenance minutes and reconciled Review Queue opening, arrival, handled, and closing counts. Missing facts remain missing; they are never inferred as zero.

## Retry Decision

The bridge prefers at-most-once delivery over duplicate cards:

- PA reserves a SHA-256-keyed Redis record before calling Telegram;
- an explicit Telegram negative response that proves no acknowledgement releases the reservation;
- an acknowledged message stores its Telegram message ID for three days;
- if Telegram may have accepted the message but PA cannot persist the acknowledgement, the pending record remains for three days and retries return `delivery_in_progress`.

Network exceptions, lost response bodies, acknowledged messages without a readable ID, and post-send Redis failures all take the hold path. It is intentionally inconvenient: automatically retrying an uncertain external send could duplicate a card. The next local date uses a new idempotency key and is unaffected. Operators inspect Telegram and logs; they do not clear the hold during the same day merely to make a command green.

## Scheduling Decision

Scheduling remains on the local Mac rather than Vercel Cron because the candidate snapshot and authoritative ledger are local. It also avoids encoding Los Angeles daylight-saving behavior as rotating UTC cron expressions. Before each delivery, Brain rebuilds the Registry and ledger offset in `today-input.json`, validates candidate provenance against ledger events, and atomically replaces the snapshot. Candidate facts remain explicitly curated; refresh never invents a contradiction, reminder, or gap.

The LaunchAgent wrapper and logs live on the internal disk so an external-volume `WorkingDirectory` or log path cannot cause launchd `EX_CONFIG(78)` failures; the wrapper fails explicitly if the repository volume is unavailable. The daily backup also lands on the internal disk. Live SQLite files are copied with `VACUUM INTO`, JSON state is copied without following symlinks, and a SHA-256 manifest is committed by directory rename. Creation verifies every hash plus SQLite integrity before success. Retention removes only old independently verified snapshot directories beyond the configured count; damaged or unknown entries are preserved for review. Recovery refuses to overwrite a live or pre-existing runtime directory.

## Rejected Alternatives

| Alternative | Reason rejected |
|---|---|
| Direct second Telegram bot from Brain | Duplicates token/webhook/allowlist operations and creates another production channel |
| Reuse PA morning Vercel cron | It runs on a different schedule and cannot read the local authoritative snapshot or ledger |
| Store C-09 evidence in PA/Redis | Makes a transport cache an evidence authority and weakens same-day local integrity checks |
| Backfill missed callbacks | Violates C-09's same-day rule and allows elapsed product facts to be manufactured |
| Send a filler card when input is absent | Converts an operating failure into fake product evidence and corrupts the denominator |
| Start P2 connectors to create more candidates | Gate C explicitly prohibits candidate/source expansion while longitudinal value is unproven |

## Consequences and Known Limits

- The PA route must be deployed and return 401 without credentials before LaunchAgents are enabled.
- `runtime/today-input.json` must come from real, grounded source/event state; the delivery implementation does not invent or scrape candidates.
- Input refresh validates the current Registry, ledger head, path, sensitivity, event ID, aggregate ID, and capture time, but it does not create new candidate facts. Operators must add genuine candidates as facts arise.
- The first button is labelled `有用` and records the existing `card.opened` event as the explicit usefulness acknowledgement. It does not deep-link into a local Obsidian app; the source path remains in the message.
- `仍重要` records `card.acted` as the preregistered reinforcement/positive action; `稍后` records snooze; `不相关` records an irrelevant dismissal.
- `撤销` records `card.undo` only for the latest active user transition and restores the prior projected state. It cannot undo `card.shown`, an older transition, or a transition whose undo token is no longer active.
- Maintenance and queue counters are explicit owner facts. Queue opening is immutable for the day; maintenance, arrivals, and handled counts may only increase; queue arithmetic must always reconcile.
- Backups are recovery artifacts, not evidence generators. Restored state retains its original timestamps and cannot be used to backfill a missed active day.
- PA migration branch `codex/pa-security-recovery` is verified at commit `96cde25` on Next 16.2.10 / React 19.2.7 with a zero-finding production dependency audit, full tests, production build, and real Chromium smoke. Draft PR #72 has two green Monorepo Health checks. Production remains on the prior deployment until explicit merge/release authorization; this ADR does not confuse local migration evidence with deployment evidence.
- Self-evaluation bias remains **HIGH**. Real owner actions, not these tests, determine C-09.
