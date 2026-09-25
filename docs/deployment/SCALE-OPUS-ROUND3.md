# Claude Opus 5.5 第三轮静态复审

# Final focused audit: budget.ts and worker.ts

**Verdict:** I found no concrete P0 or P1 blockers in the paid-dispatch path for a source-only merge. All five items you listed as fixed hold up in this code. Production enablement stays blocked for the reasons you gave. The items below are remaining defects and wiring checks. Two of them block turning on `pendingFeedback`.

## Checked and holding

- **Budget binding.** The runtime is bound to one immutable budget ID, and the config digest is checked inside a single transaction. Any change to the tariff or model means `budget_config_conflict`, so it needs a migration.
- **Startup latch.** `setClaimsStopped(false)` refuses while `#reconciliation` is set. `reconcileBudget` needs the exact startup UUID and `!#busy`, and it does not resume. `claims_stopped` is saved to the store, so a crash between reconciling and resuming latches again on the next start.
- **Reconciliation.** `accounted >= expected >= 0`. `expected` must equal the committed total, checked inside the transaction. Committed can never go down.
- **Nothing is sent to the provider while stopped.** A `claiming` job, or a `claimed` job with no packet, returns `paused`. A `running` job becomes an `outcome_unknown` hold. Only delivery of an already-saved packet goes ahead.
- **Reserve and settle.** Rounding is up (ceil) in BigInt. `canStart` needs room for 2× the worst case. Replaying the same call key is denied, even after a restart. An unknown outcome keeps the larger of the reserve and the reported amount. A usage report over a ceiling sets a permanent violation latch.
- **Budget errors in the worker.** Admissions stop. `budget_ledger_unavailable` and `budget_dispatch_replay` are reported as `outcome_unknown`. Refusals before dispatch are reported as `quota`.

## Remaining concrete issues

**P2-1: An empty replay page resets the replay cursor to null.** The code is `after_event_id: reply.events.length ? last : null`. Once replay reaches the end, the next replay starts again from the very first event, so the whole history is rescanned forever. It also appends a `cloud_feedback_replay` record on every replay tick even when nothing changed. That is unbounded growth of about one record every 5 ticks, even when idle. Fix: when the page is empty, keep `cursor`, and only append when `last !== cursor`. This blocks `pendingFeedback`.

**P2-2: Replay can stall permanently if event IDs don't sort in PA's order.** The replay order check compares `event.event_id <= last` as strings. If an event fails that check, the catch sets `failed = true` and does not quarantine it, so the cursor never moves and the same page repeats forever. This is only safe if PA orders replay by `event_id` as a string and the IDs sort by time (UUIDv7, not v4). Before enabling, confirm that in the PA contract and add a test with a regressed event. Separately, the second replay check inside `if (replay)` repeats the first one and can be deleted. This also blocks `pendingFeedback`.

**P2-3: The worker's model must be set explicitly.** If `options.model` is undefined, a job whose `source.model` differs from the budget model gets through `start`. `reserve` then throws `budget_model_conflict`, which reports the job as `quota` and stops all admissions. That is safe but noisy. When a budget exists, the runtime should require `options.model === budget.config.model` at construction.

**P2-4: A reserve that was never sent is charged in full, permanently.** When `dispatched === false` and there is no usage, the charge is the full reserve. Because reconciliation can never lower committed, local failures before sending use up budget for good. If "dispatched: false" means definitely not sent, releasing the reserve would be safe. Otherwise, write down that this is intended conservative behaviour, so operators can plan for budget running out early.

**P3-1: A ledger failure does not force reconciliation again.** After `budget_ledger_unavailable` or `budget_dispatch_replay`, admissions stop, but `#reconciliation` stays null. An operator can resume without reconciling. The retained reserve keeps this conservative, but calling `requireBudgetReconciliation()` in those two cases would make the operator record evidence before paid work continues.

**P3-2: `settle` skips silently.** It returns quietly when the call isn't in the `reserved` state. If the processor ever settles without reserving, the call goes unaccounted with no signal. Make it throw `budget_ledger_unavailable` when there is no prior record.

**P3-3: Startup order.** Check that `requireBudgetReconciliation()` runs before the tick scheduler starts, not just after the worker is built. Otherwise the first tick can claim before the latch is set.

**P3-4: Config digest on restart.** The constructor compares `machineDigest(prior)` with `machineDigest(config)`. If `latestBridgeRecord` ever returns extra metadata fields, every restart fails with `budget_config_conflict`. Confirm there is a test that builds the budget twice on the same store.

**P3-5: Unbounded record appends outside budgets.** `claimsStopped` avoids duplicate writes, but the replay cursor does not (P2-1). Check the other periodic writes for the same pattern.

## Not re-raised

I did not re-raise the lack of a live tariff, the provider's enforced input ceiling still needing verification, cache discounts not being assumed, the violation latch having no clear path except migration, or cost figures being estimates rather than invoices. Your release gate already blocks all of these.

## Recommended before merge

- Fix P2-1.
- Add the P2-2 test.
- Add the P2-3 check at construction.

I'd leave the rest as tracked follow-ups.
