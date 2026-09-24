# Singapore managed-ledger latency — 2026-09-24

Status: **deployment gate not passed**. A direct provider test on the Singapore
Daoplatform host reached the existing Shanghai managed PostgreSQL database over
verified TLS, using Bun 1.3.13 and the production 4,500 ms request deadline.
This is a small diagnostic sample, not a service-level objective certification.

## Baseline

The source at PR #17's head was bundled without changing its provider implementation.
Eleven sequential synthetic requests used fresh request-owned connections: eight
`latest`, one `advance`, its same-operation retry, and one reconciliation `latest`.

| Request | Elapsed ms | Observed response |
|---|---:|---|
| latest 1 | 4255 | success |
| latest 2 | 3373 | success |
| latest 3 | 4501 | unknown outcome / unavailable |
| latest 4 | 4500 | unknown outcome / unavailable |
| latest 5 | 4501 | unknown outcome / unavailable |
| latest 6 | 3252 | success |
| latest 7 | 4501 | unknown outcome / unavailable |
| latest 8 | 4501 | unknown outcome / unavailable |
| advance | 2558 | success |
| same-operation retry | 4269 | same receipt |
| reconcile latest | 4500 | unknown outcome / unavailable |

Five requests returned success; six reached the deadline. A timeout is **not**
evidence of rollback. The timed-out calls in this sample were read/barrier requests;
the successful advance and retry returned the same receipt. The final latest call
did not return an epoch. The test did not include HTTP ingress or PA, whose five-second
HTTP budget needs additional margin.

## Scoped optimization

The provider now submits its five fixed transaction settings in one constant SQL
batch instead of five separate queries, removing four database round trips per
request. Nonce and article-independent request fields remain bound parameters;
role checks, request-owned connections, four-request admission, WAL barriers,
post-commit flush proof and the 4.5-second deadline are preserved. Resetting the
statement timeout before COMMIT remains separate. The statement and lock timeouts
now also cover nonce/state checks before mutation, making that phase stricter.

Real physical PostgreSQL tests validate multi-statement execution by the pinned
Bun runtime, including cancellation, silent replication-wait release and controlled
promotion/recovery. Claude CLI `claude-opus-5-5` reviewed the source, highlighted
that driver compatibility requires real-database evidence, and warned against
attributing timing changes from two small runs to the optimization alone.

The baseline does not identify where elapsed time is spent. Do not assume the
entire delay is replication or distance. Further diagnosis should measure connection,
role verification, transaction, COMMIT and proof phases with bounded redacted metrics,
and alternate old/new paths under comparable conditions before a performance claim.

## Batched follow-up: gate still failed

The same eleven-request sequence was run later on a fresh disposable database,
using the same host, Bun version, verified TLS and unchanged 4,500 ms deadline.
It again returned five successes and six unavailable/unknown outcomes:

| Request | Elapsed ms | Observed response |
|---|---:|---|
| latest 1 | 4502 | unknown outcome / unavailable |
| latest 2 | 3517 | success |
| latest 3 | 4501 | unknown outcome / unavailable |
| latest 4 | 4501 | unknown outcome / unavailable |
| latest 5 | 4500 | unknown outcome / unavailable |
| latest 6 | 4489 | success |
| latest 7 | 4428 | success |
| latest 8 | 3379 | success |
| advance | 4501 | unknown outcome / unavailable |
| same-operation retry | 4502 | unknown outcome / unavailable |
| reconcile latest | 3024 | success, epoch 2 |

Both write attempts timed out, but the later proven read returned epoch 2. This is
actual cloud evidence of why unknown-outcome reconciliation is necessary. Because
neither write returned a receipt, the test could not compare their receipts; it
does **not** demonstrate that they produced different receipts or duplicate writes.
No performance improvement is established by these two small, non-interleaved runs.
The optimization removes four queries deterministically; network/service latency
remains unresolved. Mac-side administrative connection setup also timed out during
fixture preparation, without establishing a specific cause.

Next experiment: collect phase timings with no credentials/subjects/payloads in
metrics, then compare an isolated ledger endpoint near the existing Shanghai
database with this cross-region provider path. This would leave Brain itself in
Singapore and preserve PA/Brain ledger contracts. No new paid resource, service
migration, database relocation or production timeout change was performed.

## Isolation and remaining gate

The test uses a separate disposable database and restricted runtime login. Remote
execution uses authenticated Tencent TAT; temporary credentials are encrypted with
an ephemeral host-generated RSA-OAEP key before entering the command payload.
Only the isolated process receives them, and its owned temporary directory is removed
on exit. Both temporary databases/roles and local credential files were removed;
a control-plane check confirmed both remote directories absent and the existing
Brain service active. The production ledger still has zero tombstones and its
legacy schema is unchanged. Brain services and PA flags are untouched.

Before deployment, the actual HTTPS/PA path must meet its timeout budget with headroom,
including unknown-outcome reconciliation. If the cross-region path remains unreliable,
place the ledger service near its database or choose an appropriately located ledger
database. Do not bypass durability proof, share uncertain connections, or merely
increase timeouts to label the gate passed. Tencent failover and PA backup restoration
remain separate acceptance requirements.

## Phase diagnosis follow-up

[Opt-in phase diagnostics and executed results](PHASE-DIAGNOSTICS.md) separate
startup, role checking, transaction stages and proof. A later instrumented sample
returned two successes in eleven calls; connection startup alone exhausted one
deadline and completed COMMIT intervals were 101–267 ms. This narrows the next
experiment toward connection/round-trip placement without proving a single root
cause or changing the deployment gate.
