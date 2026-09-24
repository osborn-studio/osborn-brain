# W4a audit disposition

Actual reviewer: Claude CLI `claude-opus-5-5`, confirmed in `modelUsage` for plan,
implementation challenge and follow-up review. Tool-less source review; Claude did
not execute tests. Codex independently ran the verification below. Private raw
prompts/results are outside Git in the operator verification directory.

## Findings resolved

- Restore generation: global floor initialized from existing accounts; all calls
  reject older generations; only restore raises it and forces pause. Compound
  runtime/policy CAS prevents restored generation reuse under the documented
  independent-ledger procedure. Actual dump/restore test and stale-user test pass.
- Traffic labels: nullable until explicit maintenance enrollment; all shadow
  operations reject an unset class. No invented synthetic label on personal data.
- New auth foreign keys: operator becomes null; shadow and operation rows cascade.
  Existing v1 account/event/plan cleanup still precedes account deletion; this
  release does not redesign account erasure.
- Integrity: exact verified bundle bytes imported, two packages traced into the
  production build; registry pins checked against migration in CI tests.
- Race/replay: fixed last_good, paused switch stays paused, per-operation UUID,
  global transaction lock and bounded lock wait. Full candidate reauthorization
  catches a source archived during shadow processing. No best-effort success.
- Privacy: numeric aggregate allowlist, no article IDs/body/quotes/profile/input
  hashes, cap/expiry and epoch cleanup. Expired receipts cannot be replayed.

## Findings checked against existing code

- v1 already checks account generations. New global floor additionally protects
  other accounts before their next sync. Services restore before state/plan/control.
- v1 has no hidden account-consent gate: PERSONAL_CONTEXT_GONE relates to stored
  plan expiry. Shadow uses identical sources/source_authorized checks; deliberately
  allowed while paused, blocked while clearing, with epoch/generation CAS.
- Extra manifest key is accepted by v1 outer input. Only recursive call is
  commit → load; no recursive restore/snapshot, no double generation bump.
- Host is an exact loopback allowlist before extensions; extension checks Origin,
  session and CSRF. Server binds 127.0.0.1 and adds CSP/frame/no-store headers.
  Authentication rejection is covered by tests; not suitable for public exposure.
- Legacy load rejects paused policy, including cached plan IDs. The candidate tie
  key matches core ordering except final canonical/version ID tie-break; selection
  membership, budget and all selected item values remain unchanged.

## Deliberate limits

Manual activation is operator judgment. `owner_reviewed` is an operator-supplied
reason, not proof of reading, and does not require shadow evidence. No automatic
promotion claims. Shadow metrics are PA-worker attestations, not independent
verification; `baseline_ms`/`candidate_ms` include startup/golden costs and order
bias. They are not evidence of better recommendation quality or latency.

New manifest deployments need controlled pause; no zero-downtime claim. Enablement
requires reviewed maintenance SQL and provider recovery evidence; GUI cannot resume.
Malformed direct service-role RPC casts may fail as SQL errors rather than typed
codes, still fail closed; public HTTP validates strict shape before RPC.

Follow-up Opus verdict: SQL has no blocking bugs, with confirmations required for
restore-first service behavior, extension CSRF, enrollment and account deletion.
The code/tests/runbook address these, with the legacy account-erasure limitation
explicitly retained. Production deployment and real reading outcomes remain untested.

## Verification

- Brain full verify: 767 tests / 108 files, zero failures, typecheck and docs lint.
  Final focused run after added 100-candidate invariant: 24 tests, zero failures.
- PA full Node 22 suite: 4,986 tests / 228 files. Final focused suite: 13 tests.
- Real disposable PostgreSQL: ownership, revoked private v1 RPC, source revoke,
  concurrent CAS, receipt replay, rollback, pause, shadow isolation, clear and PITR.
- Next production build; both routes' traced artifacts run both golden packages
  from clean directories, package/runtime bytes match pins.
- Browser 320/768/1440: shadow, confirmed activation, lost-response replay, pause,
  no horizontal overflow or page errors. Synthetic control transport fixture only.
- OSStack one finite task, one iteration, success; no background loop installed.
