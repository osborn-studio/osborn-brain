---
type: benchmark_run
status: waiting
topic: OSBORN Brain C-09 production Today delivery path
project: OSBORN_Brain
created: 2026-07-18
updated: 2026-07-19
confidence: high
review_state: needs_user_decision
source: Brain/PA implementation tests, production route probe, launchd validation, and dependency audit
related:
  - "[[2026-07-18-C-09-value-observation-waiting]]"
  - "[[ADR-008 - Today Delivery and Same-Day Receipt Bridge]]"
  - "[[OSBORN Brain - Today Delivery and Receipt Contract]]"
  - "[[OSBORN Brain - Today Delivery Runbook]]"
tags:
  - "#osborn/brain"
  - "#benchmark"
  - "#telegram"
  - "#review/needs-review"
curation_version: osborn-vault-curator-v0.7
---

# C-09 — Today Delivery Path

## Result

**Production operating path active and P0 integrity hardening deployed; real elapsed evidence still `WAITING`.** Brain refreshes the Registry/offset from its ledger, excludes stable card IDs already shown on any date, renders a five-action dry-run without state, sends through a bearer-authenticated PA route, appends `card.shown` only after acknowledgement, ingests owner action/undo callbacks, defers evidence until explicit operations facts exist, and creates automatically verified internal-disk recovery snapshots with bounded retention.

PA pull request #71 is merged into `main` at `1cd5b01` after both Monorepo Health checks passed. Production deployment `dpl_BQ4unS9RfCbGgszXWTYpXxDVXogb` is Ready and aliased to `humaner.me`; the public route returns 401. Three local LaunchAgents are enabled: refreshed delivery at 07:00, receipt polling every 300 seconds, and backup at 20:00. The first live card was acknowledged by Telegram as message `1238` at `2026-07-19T14:00:05.571Z`; no owner callback or operations fact followed, so it is not an active day. The genuine input now reconciles at ledger offset 43 with 21 candidates. Snapshot `/Users/osborn/.osborn/backups/brain-today/20260719T154103734Z/manifest.json` verified three files and restored into a new 0700 target with 0600 members: 43 ledger events at head 43, one delivery, zero receipts, 21 candidates, and no observation file. A second restore refused the existing target. The accepted counters remain 0/14 active days and 0/20 real cards.

## Implemented Boundary

- `brain today deliver`, dry-run by default and explicit `--live` only;
- `brain today refresh`, atomic ledger/Registry refresh with provenance verification;
- `brain today receipts`, authenticated receipt pull with local deduplication;
- `brain today operations`, explicit monotonic maintenance/Review Queue facts with exact arithmetic;
- `brain today backup`, `verify-backup`, and non-overwriting `restore`;
- strict `osborn-today-runtime-input-v1` file contract and no-follow loader;
- Brain local SQLite delivery state, append-only feedback ledger, and atomic 0600 observation store;
- PA authenticated POST/GET route, Redis delivery reservation/result, bounded 21-day callback mailbox;
- existing Telegram webhook callback handling with owner-chat fail-closed behavior;
- 07:00 local delivery, five-minute receipt, and 20:00 internal-disk backup LaunchAgents;
- no new candidate/source type, no model call, no P2/P3 surface, no sensitive-data enablement.

## Verification to Date

| Surface | Result |
|---|---|
| Brain same-day observation store | 5 focused tests pass |
| Brain delivery/receipt service | cross-day dedupe, deferred evidence, explicit operations, undo, retry, and failure tests pass |
| Brain runtime input + CLI | 7 tests pass, including live local HTTP round-trip |
| Brain full verification | 181 tests and 737 assertions pass; lint, typecheck, 133 Markdown, and 25 schemas pass |
| LaunchAgent templates/wrapper | 5 tests pass; all three plists and zsh syntax validate; installed checksums match source |
| PA focused bridge/webhook | 20 focused tests pass with five-button undo, allowlist, mailbox retry, and uncertain-send holds |
| PA full web suite | migration branch: 116 files and 1,470 tests pass on Next 16.2.10 |
| PA production build | migration branch: Next 16 Turbopack succeeds without warning and includes `/api/brain-today` |
| PA main integration | PR #71 merged at `1cd5b01`; both Monorepo Health checks pass |
| public production route | `dpl_BQ4unS9RfCbGgszXWTYpXxDVXogb` Ready; unauthenticated 401, authenticated receipt read 200 |
| Telegram webhook | healthy on the same production project; no pending update or last error |
| local scheduler | delivery 07:00, receipts 300 seconds, backup 20:00 loaded; receipt first run exited 0 |
| real input dry-run | ledger refresh at offset 2; one eligible stable card `card_cc49b4c4ebeb18b47687c4b97ae52c0b`; five buttons; no state/network side effect |
| recovery snapshot | three-file manifest auto-verifies SHA-256 and SQLite integrity; retain 30; live-state restore drill passes; no evidence file |
| C-09 evidence | absent; no acknowledgement/action; 0/14 days, 0/20 cards |

## Security and Reliability Disposition

- Secrets remain environment-only and are excluded from request bodies, logs, plists, and CLI arguments.
- Telegram source text is sent without HTML parsing.
- Delivery retries are remote- and local-idempotent; uncertain post-send state holds rather than duplicates.
- Stable card IDs are globally single-delivery across dates and filtered before ranking.
- Callback IDs/actions are fixed-format, deduplicated, owner-chat constrained, and same-day bounded.
- Missing maintenance and queue facts stay absent; valid callbacks are retained until explicit facts permit evidence materialization.
- Undo targets only the latest active user transition and recomputes observation flags from projected state.
- Recovery verifies byte hashes and SQLite integrity before success, retains the newest 30 verified snapshots, preserves damaged/unknown entries, and refuses to overwrite an existing target.
- PA migration branch `codex/pa-security-recovery` is complete at `96cde25`: Next 16.2.10 / React 19.2.7, fixed SheetJS, zero production advisories, full tests/build, and Chromium smoke. Draft PR #72 has two green Monorepo Health checks; it is not production evidence until explicitly merged and deployed.

## Remaining Unlock Sequence

1. let the 07:00 local LaunchAgent attempt the first live delivery;
2. require a real Telegram acknowledgement before `card.shown` is appended;
3. let the owner make one truthful same-day action—not a test callback;
4. confirm the five-minute receipt poll appends the matching feedback event;
5. record the day's actual maintenance minutes and reconciled Review Queue counters so day-1 evidence can materialize;
6. continue with new genuine candidates and no backfill until C-09 itself returns the value decision.

Self-evaluation bias risk remains **HIGH**. The implementation report cannot substitute for 14 days of product use.
