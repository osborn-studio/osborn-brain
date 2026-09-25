# Claude CLI Opus 5.5 — round 1

Static review of source diff, not production verification. Actual returned model: claude-opus-5-5

# Adversarial review: Brain/PA scale workpack

**Verdict: don't enable `pending_feedback` or `budget` yet.** Seven problems need fixing first. I didn't run any tools, so this review covers only the diff you pasted. Items marked **(verify)** depend on code I didn't see: `pipeline.ts`, `provider.ts` and the PA `brain_machine_access` `feedback_ack` branch. This review doesn't authorize deployment or a real budget.

## Blockers

**B1. Stopping admission also blocks recovery of jobs already in progress.** In `src/cloud-machine/worker.ts`, the `if (this.claimsStopped()) return "paused"` check runs before `states.find((s) => active.has(s.phase))`. After a restart, a claimed or running journal state is never recovered or held while admission is stopped. The PA lease can then expire while local state stays active, and the two drift apart.
- **Fix:** gate only the new-claim branch: `if (!state && !this.claimsStopped() && …claim…)`. Return `"paused"` only when there is no active state. Add a test: active state, then stop admission, then restart. The job should resume or be held.

**B2. Usage above a ceiling is charged too little.** In `src/cloud-machine/budget.ts`, `settle()`: when `input_tokens > input_token_ceiling` or `output_tokens > 8192`, `known` is false and `charged = prior.reserved`. That amount is lower than the estimate from the usage the provider actually reported. The ledger then understates spend in exactly the tariff-mismatch case.
- **Fix:** if both usage values are safe non-negative integers, charge `max(reserved, amount(input, output))` whether or not the envelope matches. Still record the violation. Add a test: 1001/9000 tokens should be charged the real estimate.

**B3. `settle()` can throw after a billed dispatch.** Three things can throw: `env.actual_models.length` when `actual_models` is missing (likely on transport or unknown-outcome envelopes), `amount()` throwing `invalid_budget`, or SQLite. In `processor.ts`, `settle` runs after the provider returns, so a throw discards a paid result. The worker then classifies the failure through the generic path.
- **Fix:** make `settle` never throw. Wrap the body in try/catch and fall back to recording an `unknown` call at the full reserve. Use `Array.isArray(env.actual_models)`. If the fallback write also fails, call `setClaimsStopped(true)` and rethrow a `budget_ledger_unavailable` error that the worker holds as `outcome_unknown`.

**B4. Every `budget_*` error is handled the same way.** In `worker.ts`, the catch does `startsWith("budget_")`, stops admission globally and sends a terminal `"quota"` report. That's wrong in three cases:
- **`budget_dispatch_replay`** means the outcome of an earlier dispatch is unknown. It should be held as `outcome_unknown` for that job only, without stopping admission globally.
- **`budget_model_conflict`** is a config error. Check `budget.model === provider.model` in `runtime.ts` at config load and fail startup. Today the first job gets failed on PA as `quota`.
- **`budget_exhausted` / `budget_tariff_violation`:** because the check only happens at dispatch time, each time an operator resumes admission, the next job is claimed and then failed on PA. Before claiming, check that the remaining budget covers at least one full reserve (ideally calls-per-job × reserve). If it doesn't, stay stopped without claiming. Hold with `pause=true` rather than sending a terminal `quota` report, unless PA treats `quota` as retryable **(verify)**.
- Also store `{stopped, reason, at}` in the admission record, and show `budget.status()` in `MachineWorker.status()`. Right now operators see `claims_stopped: true` with no reason.

**B5. The budget key has no attempt number.** The key is `{budget, run, operation, input_hash}`. If the provider retries internally (429/5xx) and goes through `onDispatch` again, or the pipeline retries the same input, `reserve` throws `budget_dispatch_replay`. Combined with B4, that stops admission globally. Pause or drain mid-call has the same risk: if resume re-dispatches the same `run_id` and operation, you get the same failure.
- **(Verify)** that each `ProviderRequest` enters the fence exactly once, and that the journal never re-dispatches after an unknown outcome.
- **Otherwise:** add a durable dispatch ordinal to the key and reserve once per attempt.

**B6. Restore rolls back the spend and dispatch-fence records, but money already spent at the provider stays spent.** `machine_budget_total`, `machine_budget_call` replay keys and `cloud_machine_control/admission` all live in the same SQLite recovery image as the journal. Restoring an older backup has three effects:
- Committed spend goes backwards, so the limit can be exceeded by everything spent since the backup.
- Replay keys disappear, so the same jobs can be re-dispatched and paid for twice.
- Admission can flip back to running.

There's also a feedback-loss problem. Suppose feedback was ACKed after the backup. PA now excludes those events from pending (`not exists receipt`), so after restore they never reach the local journal again. They are lost for good.
- **Fix:** restore tooling must write `admission stopped` and a `budget_restore_latch` before the worker starts, and `reserve` must refuse while that latch exists. To clear it, the operator rotates the budget with a committed amount carried forward from the old ledger.
- **Fix:** add a worker-only feedback resync action (for example `feedback_resync {since}`) that also returns receipted events. `feedbackReceipt(decision)` is deterministic, so re-ACKing is idempotent. Test the restore path end to end.

**B7. One bad event blocks all global feedback.** In `worker.ts` `#feedback`, a single event that fails validation throws `feedback_invalid` and aborts the whole batch. A single failed `feedback_ack` does the same. Pending has no cursor by design, so that event sits at the head of the queue for good. Before, per-job round-robin limited the damage to one job; now all feedback stops.
- **Fix, server side:** make `brain_machine_feedback_pending` use the same predicate that `feedback_ack` accepts. In the DB test, add ACKs for events on revoked, withdrawn and expired jobs. That's the "delivered after revocation" claim, and it's currently untested **(verify)** the ACK branch has no job-state gate.
- **Fix, client side:** handle each event separately and move on to the next after a failure. Log invalid events once with only the `event_id`, no content.

## Should fix (P2)

- **Output ceiling:** the hardcoded `8192` must match the `max_tokens` the provider actually sends, including reasoning tokens on `deepseek-v4-pro` **(verify in `provider.ts`)**. Export one constant and assert `request.max_tokens <= it` in `reserve`.
- **Input ceiling isn't enforced before dispatch.** Refuse any request whose prompt byte length plus template overhead is over `input_token_ceiling`.
- **Reserve happens after the journal dispatch fence** (`processor.ts`). A `budget_exhausted` failure leaves "dispatched" evidence even though nothing was sent. Both records are in the same store, so write them in one `bridgeTransaction`, reserve first.
- **Budget IDs can't change.** Any tariff correction needs a new `id`, which resets `committed` to 0, and the violation latch can never be cleared. Add `supersedes` with carry-forward.
- **Rollout coupling:** with `pending_feedback: true`, a missing egress action, route or DB function stops *all* feedback and there's no fallback to per-job `feedback_outbox`. Either fall back on `machine_unavailable`, or document the order. Enable: migration → PA web → egress → Brain flag. Roll back in reverse, with the Brain flag off first.
- **Multiple installs for the same owner:** whichever install reads pending first ACKs globally, so the others never see those events. Document one consumer per owner or enforce it.
- **Query cost grows with delivered history.** Pending scans the owner's whole feedback history every tick. A `delivered_at` column or a pending table would make it proportional to undelivered events only. `CREATE INDEX` isn't `CONCURRENTLY`; that's fine at current size.
- **Scope check:** pending brings in feedback for jobs this install never handled, including revoked ones. Confirm nothing that reads the `feedback` journal treats a feedback record as permission to process or train.

## Missing tests

- Budget errors going through the real `ArticlePipeline` to the worker's hold.
- `settle` with a malformed envelope.
- Usage above the ceilings being charged correctly (B2).
- Recovery of an in-flight job while admission is stopped (B1).
- A poisoned head event (B7).
- ACK after job revocation.
- Local restore with a budget and a receipted-feedback gap (B6).

The client-side lost-ACK test (same `receipt_id` sent again after restart) looks right. PA-side isolation (`security definer`, `search_path=pg_catalog`, grant only to `service_role`, worker-only route, exact keys) looks sound.
