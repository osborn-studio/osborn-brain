# Managed-ledger phase diagnostics

Opt-in diagnostics measure where the client spends time before its internal
ledger decision. They do not change the 4.5-second deadline or authorize deployment.
See [Singapore measurements](SINGAPORE-LATENCY.md) for the observed latency gate.

```ts
import { ManagedLedgerDiagnostics } from "./src/deletion-ledger/diagnostics.ts";
import { managedStore } from "./src/deletion-ledger/managed.ts";

const diagnostics = new ManagedLedgerDiagnostics(64);
const store = managedStore(createRequestOwnedConnection, 4500, diagnostics);
// Use only an isolated synthetic fixture for diagnostic probes.
// After awaiting admitted requests (including rejected promises):
const samples = diagnostics.drain();
```

The collector keeps at most 64 samples by default (configurable 1–256), evicting
oldest completed samples. Drain removes the retained samples. It has no logging,
network, file writes, callbacks or asynchronous export. No subjects, operation IDs,
namespace IDs, articles, credentials, backend IDs, LSNs or raw errors are recorded.
Busy requests rejected before admission are counted separately.
`counters` exposes cumulative `evicted` and `rejected_busy` counts; draining samples
does not reset these counters. Concurrent samples are
ordered by decision completion, not request start; do not correlate by array index
except in a sequential probe.

| Phase | Client-side interval |
|---|---|
| connect | factory plus explicit Bun connection startup |
| role | runtime privilege query |
| begin | sending BEGIN until transaction callback starts |
| settings | fixed transaction-setting batch |
| session | nonce-setting query |
| state_before | pre-mutation topology/session state and checks |
| call | ledger mutation/read barrier query |
| prepare_commit | disabling statement timeout before COMMIT |
| commit | transaction callback return until Bun resolves BEGIN/COMMIT |
| state_after | post-commit locally flushed LSN/session query and checks |
| proof | standby flush proof queries and conservative polling sleeps |

Explicit `connect()` is invoked only when a collector is provided; the default
path retains lazy connection establishment. This makes startup distinguishable
from the first privilege query, but means diagnostic samples are instrumented
runs, not a controlled performance comparison with the uninstrumented path.

Durations use the monotonic clock and are rounded to whole milliseconds;
rounding can make the sum of phase durations differ slightly from the total.
Retained samples and their phase maps are frozen copies. `outcome` is `success` (internal durability
proof obtained), `deadline`, `invalid_input` (only the two allow-listed SQLSTATEs rejected by the pre-commit ledger call), or `error`; it is **not an HTTP response or rollback
verdict**. Total elapsed time ends at that decision, excluding connection cleanup
and HTTP transport. The deadline freezes the sample; later callbacks cannot
change its outcome or durations. A generic error can include transaction rollback
unwinding in its terminal phase, so these are driver/client intervals, not pure
server execution times. A phase not reached is absent, not zero.

Treat missing proof as an unknown outcome and reconcile with the same operation
identity. Use per-phase observations to select the next experiment; a slow COMMIT
interval alone cannot distinguish network delay from synchronous replication wait.
Never weaken durability proof to make a latency graph look healthier.

## Executed Singapore probe — 2026-09-24

An isolated synthetic database on the existing Shanghai managed instance was
called from Singapore Daoplatform using Bun 1.3.13, verified TLS, request-owned
connections and the unchanged 4,500 ms deadline. Eleven sequential calls ran:
eight latest, one advance, its same-operation retry and a final latest.

| Outcome / terminal phase | Count | Meaning |
|---|---:|---|
| success / proof | 2 | Complete internal proof, 3345 and 4028 ms |
| deadline / connect | 1 | Startup had not completed at 4501 ms |
| deadline / begin | 2 | Budget exhausted before transaction body |
| deadline / call | 3 | Mutation/barrier request outcome unproven |
| deadline / prepare_commit | 1 | Budget exhausted before COMMIT phase |
| deadline / proof | 2 | Transaction returned, proof still unconfirmed |

Completed connection-startup intervals ranged from 630 to 3383 ms; the censored
startup sample reached 4501 ms. The four completed COMMIT intervals were 267,
101, 239 and 106 ms. Other queries also varied: nonce-setting reached 1689 ms
and privilege checking reached 1116 ms. These are client intervals, not a server
profiler or a network packet trace. No deadline landed in the COMMIT phase in
this small sample; that does not prove replication can never be the bottleneck.

Both advance attempts and the final latest timed out, so final epoch and write
receipt remain **unknown** in this probe. Do not infer rollback, lost data or a
new operation identity. This database contained only disposable synthetic data.

The sample does not establish an improvement versus earlier runs: it was later,
small, non-interleaved and explicitly instrumented. It establishes that connection
startup can consume most or all of this deadline and that delay occurs in multiple
round trips. Keep the deployment latency gate closed.

## Next deployment experiment

Keep Brain on Singapore Daoplatform. Compare one of these isolated configurations
with the current cross-region provider path, using the same synthetic protocol:

1. **Singapore ledger database near the existing host.** This keeps the ledger
   service with Brain and removes cross-region SQL round trips. It requires a
   separate managed database with equivalent synchronous durability and recovery
   validation; the retired Shanghai database need not force the product topology.
2. **Shanghai ledger endpoint near the existing database.** Brain stays in Singapore
   and accesses a separately authenticated HTTPS ledger service. This preserves
   the existing database but introduces another service host and operations boundary.

No existing Shanghai Lighthouse/CVM instance was found in the prior inventory.
No new paid instance/database, service migration or production enablement has been
performed. Selection needs current resource pricing, region/network constraints
and an explicit resource choice; neither option is certified by this probe.

Acceptance must measure the actual HTTPS/PA path with margin under its five-second
HTTP budget, repeat cold-connection and concurrent cases, preserve same-operation
reconciliation, and pass controlled cloud failover plus PA restore independently.
Batching more SQL or increasing timeouts alone does not satisfy these requirements.

## Audit and cleanup

Three actual Claude CLI `claude-opus-5-5` reviews checked privacy, late completion,
phase semantics and test coverage. Adopted bounded/frozen whole-millisecond samples,
separate invalid-input classification, capacity/busy counters, and regression tests
for the default lazy path. Follow-up also identified a pre-existing possibility of
post-commit SQLSTATEs being classified as input errors. Classification is now allowed
only when the ledger call itself rejected the input before COMMIT; tests cover both
SQLSTATEs with diagnostics enabled and disabled. A final focused review found
no concrete bug in this classification fix. No proof is bypassed.

The cloud phase sample preceded this final error-classification hardening and
contained only success/deadline decisions, not input-error classification events.
It is latency evidence, not an exact-final-build production certification. Local
physical tests also exercise diagnostics during paused-replica deadlines, prove
nonce/flush boundaries, and check fixture identities are absent from samples.

The disposable cloud database, its roles, and local credential were removed.
An authenticated control-plane check confirmed the remote temporary directory
was absent and the existing Brain service active. The production ledger remains
empty with unchanged legacy schema; no production service or flag was switched.
