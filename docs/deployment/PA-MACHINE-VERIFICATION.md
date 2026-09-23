# PA machine channel verification — 2026-09-23

Source-only evidence. Cloud activation, real cross-host processing and corpus
completion are not claimed. Originals and human decisions are not fabricated.

## Independent review

Four actual Claude CLI receipts identify `claude-opus-5-5`: an implementation
review and three bounded closure reviews. The reviewer read supplied source,
not the live host, and did not execute tests. Its last verdict closed the paid-work
circuit-breaker finding with no new P0/P1 in that bounded fix. This is not an
unrestricted security certification of all repositories or production operation.

| Finding | Resolution and executed evidence |
|---|---|
| Idle polling grows the journal and performs repeated full scans | Reuse an unassigned claim ID; assigned claims remain immutable; bounded metadata query and additive lookup indexes. 100 empty polls add only one local claim record. |
| Restoring an earlier Brain backup can pay twice | Persist running before PA's independent execution CAS. A different execution ID is rejected after rewind; the restoration test keeps processor calls at one. |
| Source bodies copied into transport journal | Journal only allowlisted pins/metadata; remove generated intake after verified ingestion. Private immutable snapshots and quotation evidence remain under the documented retention policy. |
| Stale/error states can prevent progress permanently | Durable held reasons, terminal report conflict handling and a paused/idle operator-abandon operation. Evidence and immutable publication packets remain intact. |
| Contract-wide publication error could spend across the corpus | After paid work, contract rejection holds the job and pauses the worker. With a limit of three, two ticks invoke the processor only once. Held state and pause commit atomically; injected pause-write failure rolls back the state change. |
| Feedback error blocks unrelated jobs or changes receipt after restore | Isolate feedback delivery; deterministic receipt identity; retain actual immutable PA decisions and never create an owner judgment. |
| Stop does not fence dispatch | Check stop/pause inside the synchronous paid-dispatch hook; drain the machine runner before closing the store. Stop-triggered errors do not persist an unintended pause. |

The atomic held/pause change followed the final review's P2 recommendation and was
verified with a fault-injection test. It was not described as a separate model audit.

## Executed checks

- Final full Bun verification passed after the atomicity correction: 732 tests,
  6,382 assertions across 101 files, type checking and lint; documentation checks
  covered 145 Markdown files and 33 JSON Schemas, including atomic rollback.
- The actual seven-stage pipeline and Curator run with generated article fixtures,
  two synthetic provider calls and verified PA publication callbacks. These
  synthetic provider receipts are not evidence of live DeepSeek execution.
- A private cross-repository test feeds pipeline output to PA's actual analysis
  validator and compares both canonical digest implementations.
- PostgreSQL in a disposable local database verifies concurrent claim/start,
  different-execution rejection, immutable publication replay, CAS feedback,
  source fencing and preservation of originals. No production SQL was applied.
- Local API tests verify session, origin and CSRF checks before machine-abandon
  mutation. The operation cannot run while processing, unpaused or draining.
- Finite Loop Engineering tasks verified the adapter, restore fence and final
  terminal/circuit-breaker/atomic operator-recovery slices.
  Earlier unrelated escalated queue history remains recorded; no claim that the
  entire historical Loop queue is green is made.

Generic HTTP errors are not mapped to source-specific `BRAIN_NOT_FOUND` or
`BRAIN_SOURCE_OR_GRANT_HELD`: the transport only accepts those codes when PA
actually supplies them. Unexpected HTTP/JSON results become unavailable or
unknown-outcome errors, preserving the packet and preventing new model work.

## Outstanding activation gates

Linux socket peer/credential delivery under real cgroup limits, cold-start timing,
unit ordering, drain timeout, measured storage/backup capacity and one actual
PA → cloud Brain → PA return remain deployment checks. The 2 GiB dedicated Brain
filesystem is not proof that worst-case corpus artifacts plus backups fit.

The cloud host was inspected read-only: original Brain PID and private-network,
25% CPU/512 MiB limits were unchanged; five other containers remained running.
This is continuity evidence during development, not a live workload isolation test.
The Chrome upload-permission blocker remains separate from source verification.
