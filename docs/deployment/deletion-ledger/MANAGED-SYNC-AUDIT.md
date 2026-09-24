# Managed-sync audit and acceptance — 2026-09-24

Claude CLI authentication was restored. Three actual calls returned
`modelUsage.claude-opus-5-5` with provider `firstParty`; no substitute model was
used. These were source/design reasoning reviews with tools disabled, not tests.
Private raw responses are retained by the operator outside Git.

| Review finding | Disposition |
|---|---|
| Cancelled COMMIT and read-only retries can acknowledge unreplicated history | Every call writes a barrier; success requires post-commit standby flush proof |
| Insert LSN/replay feedback can stall on unrelated WAL | Capture locally flushed WAL after COMMIT; check remote flush, not replay |
| Driver reconnect or proxy can move the proof to another backend | Capture backend PID/start epoch plus random session nonce inside transaction; check after COMMIT and each proof |
| Sync connection may not be the promotion target | Admin-pinned simple name, one sync physical target; control-plane identity remains a release gate |
| Database conflicts can describe unproven state | Managed database conflicts/fences return 503, not a claimed durable 409 |
| Old single-primary process could bypass managed proof after enrollment | Expected mode is set by each store and checked while locking the database mode row |
| Readiness/proof used multiple replication snapshots | One aggregate validates count, exact pin, state and flush position per observation |
| Privileged or unlimited runtime credentials | Role membership allowlist and connection limit 4–8; stats granted only to non-login owner |
| Upgrade drift/partial changes | One-shot transactional upgrade validates columns/types/keys, owner, no custom trigger/rule/RLS; fixture checks identity/history preservation and rejection rollback |
| Enrollment could silently repin | Initial enrollment requires exact owner and unconfigured single-primary mode; recovery/repinning remains separate work |
| Replica receiver PID could be stale in fault tests | Refresh PID and check its parent is this disposable cluster's postmaster before signalling |
| Synthetic records would pollute indefinitely retained real ledger | Use a separate disposable cloud database; production namespace/tombstones unchanged |

Third focused review reported no blockers in the declared preview scope.
Additional hardening after that review pinned identity formatting to epoch seconds,
made initial enrollment one-shot and rejected trigger/RLS drift. Its non-blocking
availability caveats are in [MANAGED-SYNC.md](MANAGED-SYNC.md).

## Executed evidence

- Unit tests: eight ledger tests cover admission, endpoint boundaries, reconnect,
  missing nonce, unknown conflicts, timeout cleanup and four-request capacity.
- Real local single-primary PostgreSQL: persisted receipts, idempotency, contended
  CAS, privilege denial, generation fencing and absent-storage rejection.
- Real local physical primary/standby: legacy upgrade, wrong-shape rollback,
  preserved namespace/generation/history, enrollment and grants; fresh/read/retry
  paths; paused receiver; cancelled replication wait; clearing sync names during
  COMMIT; same-operation recovery; mode, pin and privilege drift. Cancel/drift
  cases confirm the row committed locally while the API still refused success.
- Tencent PostgreSQL 18.4, separate temporary database: verified TLS, managed
  enrollment proof, advance/retry/latest, one winner under concurrent CAS and
  stale generation rejection. **No primary failover or PA restore was run.**
- The temporary cloud database, its owner/runtime roles and local credential
  were removed after acceptance. The production ledger still has zero tombstones
  and its legacy schema is unchanged.
- Cloud rehearsal ran from Mac with a **15-second** timeout. The seven measured
  calls took 6.2–11.7 seconds. This does not validate the server's 4.5-second limit
  or PA's 5-second HTTP timeout from the eventual Singapore service; production
  latency admission remains open.

The production ledger was not upgraded or enrolled, and no production Brain
worker, PA recommendation flag, HTTPS ledger endpoint or generation was changed.
Production remains gated on measured deployment latency, cloud validation of recovery tooling,
controlled failover, PA backup restoration and ledger self-restore policy.

## Controlled recovery follow-up

The disposable physical fixture now stops the old primary, promotes its standby
and builds a new named replica. It checks every historical tombstone before and
after owner-only recovery, rejects the old pin, wrong generation, wrong prior pin
and invalid new pin, then verifies a single atomic generation increment and
stale-client/replay rejection. These are executed local PostgreSQL tests, not a
Tencent failover result.

Singapore request timing remains unmeasured: the host SSH public key was obtained
through authenticated Tencent TAT, but the available SSH identity was rejected
with `Permission denied (publickey)`. No SSH trust checks were disabled, credentials
were not placed in TAT commands, and running services were not changed.

Claude CLI `claude-opus-5-5` reviewed the recovery follow-up. It found that a
post-COMMIT proof failure could be mistaken for rollback, negative tests accepted
any error, and the documented command omitted SET ROLE. All three were addressed:
explicit committed/unproven errors, repeatable verify-only mode, targeted negative
assertions, and an executable owner-role invocation. The fixture injects a failure
in the proof block **after actual COMMIT**, verifies the persisted generation, then
proves it twice without a second increment. This injection tests operator recovery
semantics; it is not a simulated cloud network failure. The replacement standby is
also queried independently for the recovered generation and pin.

A second actual `claude-opus-5-5` call reviewed the corrected recovery flow and
reported no blocking safety bugs within preview scope. It noted that PostgreSQL
query cancellation can bypass the custom post-commit error wrapper; the runbook
therefore treats **any** post-commit interruption as unknown and requires verify-only
reconciliation. Verification proves the observed state, not the identity of the
operator who changed it. Model review is not counted as an executed test.

## Singapore-host measurement supersedes the SSH blockage

A subsequent isolated test used authenticated Tencent TAT with an ephemeral
encrypted credential transfer, without changing SSH authorization. Actual host
measurements are in [SINGAPORE-LATENCY.md](SINGAPORE-LATENCY.md): six of eleven
baseline calls hit the unchanged deadline. The latency release gate remains closed.
