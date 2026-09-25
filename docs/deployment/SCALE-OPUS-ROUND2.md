# Claude CLI Opus 5.5 — round 2

Static review of source diff, not production verification. Actual returned model: claude-opus-5-5

# Second adversarial review: budget admission and pending feedback

I reviewed only the diff you pasted and ran no tools. I didn't treat the fixes you listed as addressed as open again, and I left out anything that depends on code outside the diff.

**Verdict:** no P0 in source-only scope. Three P1s: two budget-control gaps and one replay liveness bug. Each contradicts something you said the code does, so fix them before calling the budget or replay work complete.

---

## P1-1: Renaming the budget `id` resets both the spend total and the violation latch

`budget.ts`: `machine_budget_total`, `machine_budget_violation` and the config record are all keyed only by `config.id`. `budget_config_conflict` makes any tariff or limit change need a **new** `id`, and a new `id` starts at `committed: 0` with no violation latch. So:

- The cumulative cap only applies to one config. Nothing covers the whole account or owner.
- The "permanent" violation latch goes away with a routine config edit.
- Nothing requires the previous budget to be closed or carried forward.

**Fix:** for the given `owner`/model, require a new budget to name its predecessor, and carry over its `committed` and violation state. At minimum, refuse to create a new `id` while any `machine_budget_call` is still `reserved` or `unknown`, or any violation exists under another id. Or enforce one global running total across all ids.

## P1-2: The startup stop is undone by one ordinary click on Resume

`runtime.ts` sets `setClaimsStopped(true)` on every budgeted startup, but nothing in the code checks that the operator reconciled anything before resuming:

- `control.machineAdmission({stopped:false})` just calls `setClaimsStopped(false)`.
- In the client, the normal Resume button (`cloudMachine && !hardPaused`) sends exactly that.
- After an old-backup restore, the restored `machine_budget_total` is lower than real spend. One click on Resume goes straight back to paid work.

You list restore proof as an explicit production blocker, which is fair. But "operator reconciliation required" is currently a comment, not a control. **Fix:** when a budget is configured, `stopped:false` should require an operator-entered reconciliation record. That could be the provider-console spend for the period, entered as a number at least equal to the ledger, or an explicit acknowledgement keyed to that startup. Or make the UI Resume button unable to clear a startup stop. Otherwise, reword the docs so they don't claim the code enforces reconciliation.

## P1-3: One failing event permanently stalls the replay sweep

In `worker.ts` `#feedback(..., replay=true)`, any per-event exception sets `failed = true`, and `if (replay && !failed)` then skips the cursor update for the **whole page**. The next replay sends the same `after_event_id` and gets the same page, which fails again. So a single event that always fails stops the replay forever, and every event after it never gets restored. That includes:

- a non-UUID `receipt_id`
- a `journal.put` conflict on `feedback` or `feedback_receipt` against a local record from an old backup
- a stop during the page (`#stopping` also sets `failed`, which is fine because it's temporary)

That contradicts "cyclic sweep fills old-backup holes." Pending mode is resilient per event; replay is not.

**Fix:** advance `last` past events that fail validation and record them (count or event_id) as `replay_skipped` for the operator. Keep "don't advance" only for temporary failures (`#stopping`, or the request itself throwing).

Smaller point in the same path: `journal.put("feedback", …)` runs *before* the replay-only `receipt_id` and ordering checks. A rejected event still leaves a decision record in the journal. Move the replay checks above the first write.

---

## P2 findings

**P2-1: The violation latch can be rolled back.** In `settle`, the violation record is appended, and then `this.amount(input, output)` can throw `invalid_budget` when the reported usage is large enough to overflow `MAX_SAFE_INTEGER`. That rolls back the whole `bridgeTransaction`, including the violation latch. The outer catch turns this into `budget_ledger_unavailable`, which only stops admission, and admission can be resumed. So you get over-ceiling usage with no latch, and `committed` stays at the reserve rather than the reported amount. **Fix:** append the violation in its own transaction first, or cap or saturate `reported` instead of throwing.

**P2-2: `budget_model_conflict` is reported to PA as `quota`.** It's a configuration or integrity fault, not quota. It's mostly unreachable because of the runtime model check, but if it ever fires, a job is labelled as failed on quota with no dispatch. `validation` or `dependency_unavailable` would be more accurate.

**P2-3: Cloud mode no longer has a UI hard pause.** In `client.ts`, when `cloudMachine` is true, the Pause button now only stops admission. The in-flight job keeps making provider calls until it finishes (up to its reserved budget), and the UI has no way left to reach `/api/control/pause`, which is the stop that `gate()` presumably checks between calls. If that's intended, keep a separate "emergency pause" control. Losing the only UI brake that works between calls is an ops regression for paid work.

**P2-4: Pending feedback can be permanently blocked by 20 failing events.** `brain_machine_feedback_pending` always returns the oldest 20 unreceipted events (`LIMIT 20`, ordered by `created_at, event_id`, no cursor). If 20 or more events fail ACK every time, every later event is starved forever. That applies to whatever the ACK RPC refuses; I can't see that code, so this is conditional. Per-event continuation only helps within a page. Consider a backoff or skip record, or a secondary cursor for events that keep failing.

**P2-5: Test gaps behind the claims.**

- **No end-to-end budget test.** No test runs the real `machineProcessor` with a real `MachineBudget` through `ArticlePipeline`. The worker "budget refusal" test uses a fake `process` that throws `budget_exhausted` directly. So nothing shows:
  - that a `budget_*` message thrown from inside the `onDispatch` hook reaches the worker's `startsWith("budget_")` branch unchanged, and isn't wrapped by the pipeline;
  - that an `onDispatch` throw rolls back the reservation (the nested-transaction claim);
  - that a `reserve` throw prevents any HTTP dispatch.
- **No test of the runtime-to-control wiring for `machine-admission`.** If the `machineControl` object that runtime passes to `ConsoleControl` doesn't expose `setClaimsStopped`, the endpoint always returns `control_busy`. The UI test mocks `fetch`, so it can't catch this.
- **No test that a budgeted runtime startup leaves `claims_stopped: true`.**

**P2-6: Nothing prevents configuring a cache-hit input price.** One `input_micro_cny_per_million` is applied to all input tokens. That's conservative only if the operator enters the cache-*miss* price. The schema and docs should say so explicitly, because the constructor can't tell the two apart.

---

## Checked and found no issue

- **Reserve and dispatch fence:** they run in one transaction; replay of the same key is denied across restarts; `ceil` rounding is correct; `canStart` and `reserve` both check the latch.
- **Settle:** unknown, mismatched, or missing-usage outcomes keep `max(reserved, reported)`. Settling twice is a no-op.
- **Replay ordering:** comparing UUID strings in lowercase matches PostgreSQL uuid ordering, and the regexes on both sides are lowercase. Resetting the cursor to `null` on an empty page gives the cyclic behaviour.
- **SQL function:** it's `security definer` with `search_path=pg_catalog`, uses schema-qualified tables, and is executable only by `service_role`. Input validation rejects extra keys, non-UUID cursors and uppercase. The migration is idempotent (the test applies it twice), and the rollback keeps feedback and receipt history.
- **Transport layers:** HTTP, egress Python and `transport.ts` agree on key sets and cursor validation.
- **Admission gating:** `claiming` or no state is frozen, while claimed, running and publication work continues. `canStart` is checked only before a claim, and each call's `reserve` still enforces the cap mid-job.

---

## Bottom line

Fix P1-1 through P1-3 before calling the budget or replay work "complete". P1-2 is the practical enforcement point for the restore-proof blocker you already listed. The P2 test gaps are what would turn "fenced in the same nested transaction" from a reading of the code into a tested claim.
