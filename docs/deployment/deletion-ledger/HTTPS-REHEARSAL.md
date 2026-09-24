# Synthetic HTTPS ledger rehearsal

Status (2026-09-24 UTC): synthetic HTTPS deployed and exercised; personal reading stays off.
This is the next step after [Singapore provisioning](OWNER-BETA-ROLLOUT.md).

## Inspected placement and applied ingress exception

The existing Daoplatform Caddy 2.8 container owns ports 80/443 for daoplatform.ai.
It cannot reach a host loopback service from its container network. As inspected on 2026-09-24, PA's
production deployment is dpl_AnrTTcNqWHPbBRkX2oBcB9uVKSs4, commit
6d1c143f1d2d669e5d0a2f5403e12c36c738dd39; the deployment API reports regions=[iad1], and project Node.js is 24.x. The
isolated probe below executed in iad1 on Node v24.20.0; it was not a PA production request.

Use a dedicated resource-limited container and owned Docker network. Only this
ledger and existing ingress may join it. The applied exact-path handler on the
existing certificate/hostname replaces the earlier new-vhost assumption; it avoids
DNS/certificate provisioning. This is a separately reviewed, additive ingress
exception to the early Linux trial rule that froze Caddy changes. It does not
permit modifying existing routes, mounting their data into Brain, or restarting
Caddy/Docker. Validate a temporary candidate inside Caddy and reload only after review,
backup and existing-route baseline checks. If validation fails, restore the exact
original file without reloading; if post-reload checks fail, reload the saved original
and manually stop only the ledger (the config scripts do not stop containers). Retain hashes and private backups outside Git.

## Isolation and budgets

[Compose template](../../../ops/deletion-ledger/https/compose.yaml) pins the Linux
amd64 Bun 1.3.13 OCI manifest digest. Pull a prebuilt image, do not build on the host.
The pulled image reports 69,728,509 bytes; unpacked usage was not separately measured. Idle host inventory showed about
6 GiB available memory and 35 GiB disk; this is not a busy-period performance result.
Runtime: non-root UID 10001, read-only rootfs, no capabilities/new privileges, 256 MiB
memory with no extra swap, 0.25 CPU, 32 PIDs, 8 MiB tmpfs, 10 MiB bounded logs.
Mount only an owned compiled bundle/CA directory and a 0400 runtime JSON file readable
by that UID. It contains the restricted synthetic login/token/namespace, never an
administrator credential or PA secret. Do not put secret values in Docker arguments,
Compose interpolation, TAT content, image layers or version control.

The default server still binds loopback. `DELETION_LEDGER_NETWORK=container` explicitly
opts into all container interfaces, with **no host port publication**. Only Caddy on the owned bridge reaches it.
Unknown network modes reject startup. Never use this mode directly on a host.
Aggregate admission permits a burst of 64 then 16 requests/second, at most 16 HTTP
handlers and the existing maximum four managed SQL calls. Responses are not cached;
429 advises retry after one second. These are bounded process overload protections,
not per-user fairness or DDoS certification. Unauthenticated traffic shares the limit.
Do not use a per-IP map keyed by arbitrary forwarded headers.

Inspect routes before selecting a non-overlapping network subnet. Before exposure,
restrict container egress to the private PostgreSQL address/port plus established
responses, and prevent access to host/internal services. Preserve existing firewall
rules and inspect the actual Docker firewall backend. An unverified egress policy
blocks deployment, not local code/test work.

## HTTP semantics and verification

[Exact-path Caddy fragment](../../../ops/deletion-ledger/https/Caddy.fragment) forwards
only the ledger endpoint. Backend authentication is a distinct bearer token, never PA
cookies. No CORS, upstream retry or request-body/auth logging is introduced. Existing
access/error log configuration must be inspected for redaction before exposure.
Body limits apply in Caddy and Bun; JSON handler retains its body-read deadline.
Managed writes retain their 4.5-second deadline; PA's entire fetch remains five seconds.
Proxy timeouts do not prove cancellation/rollback; clients reconcile the same operation.

Before personal enablement, run actual HTTP tests for missing/bad auth, wrong method,
path/content type, >2048 bytes, stale namespace/generation, lost responses, duplicate
advance and conflicting operation. Confirm no host port publication and verify
that an unrelated network cannot reach the container. Observe existing routes and
resource use before/during/after tests and after stopping just this container.

The required latency gate remains 100 sequential requests plus 25 groups of four
from each actual PA function region, with a mix including advance/clear and readback.
Record acknowledged receipts independently for subsequent concurrent-write switchover
and PA backup restoration. Do not substitute direct SQL/host probes for that gate.
Prepare PA restore against an isolated target and synthetic namespace only; do not
restore production or flip verified/personal flags. Shared-key escrow, expiry handling,
old-primary fencing and degraded-standby tests remain separate gates.

## Exact network and rollback procedure

Run [network preflight](../../../ops/deletion-ledger/https/prepare-network.sh) only on
Daoplatform after review. It checks non-overlap, native nft bridge filtering, and absence of its
owned resources, then installs narrowly matched DOCKER-USER/INPUT rules before
creating 172.30.77.0/29. API is fixed at .2; Caddy attachment must use .3 and
`--gw-priority -1` so its existing default route is retained. Rules permit API egress
only to 10.60.2.10:5432 and established responses; incoming API traffic only from
Caddy .3:43218 or established responses. No host rule is flushed. Bridge DNS is a
Docker facility and is not a general DNS-exfiltration guarantee; runtime uses a
fixed database IP and cannot select arbitrary upstreams from requests.

The container has restart=no and is synthetic only. After host/Docker restart,
recheck rules before any manual start; there is no production boot-persistence claim.
Connect Caddy only after API readiness and negative network tests, with explicit
network alias from Compose. Check gateway, existing public route statuses, config
log_credentials/custom log fields and admin port binding. Caddy buffers at most 2048 bytes with a two-second route body-read deadline and
five-second write deadline. Bun authenticates before its own body read, but proxy buffering happens before
Bun receives the request; this is not an early-auth defense at the proxy. The slow-body
proxy limitation below remains; no HTTP status alone constitutes a durable receipt.

Before apply, compare running admin-API JSON to adapted original configuration,
without logging either (they may contain other service credentials). Store original
and candidate in root-only private operator storage; validate the candidate at a
separate /tmp path inside Caddy, compare adapted JSON so only the exact ledger route
is added, then check original hash again. The single-file bind mount requires an
in-place write, followed by equality of host/container hashes and caddy reload.
Do not atomically rename the mounted file. Refuse detected drift. Both scripts share an advisory operator lock; unrelated tools
do not honor it. Run in an exclusive operator window: an external write in the
check/write interval cannot be categorically excluded. On partial-write failure,
restore only recognized candidate/original bytes or a candidate prefix; otherwise
refuse to overwrite the unexpected content.

Rollback: verify the candidate hash still matches, restore original in place,
verify/validate/reload it, check existing routes, stop only the ledger container,
disconnect Caddy from brain-ledger-rehearsal, remove the owned network, then delete
only exact INPUT/OUTPUT/DOCKER-USER jump rules, BRAIN_LEDGER_IN/OUT chains and
owned nft bridge table, as enumerated in teardown.sh. Never restore the whole saved
iptables snapshot over other operators' changes. Keep runtime data for diagnosis.


## Live rehearsal evidence (2026-09-24 UTC)

Private evidence directory: `~/.osborn/verification/brain-ledger-https-20260924/`.
Raw receipts, tokens, deployment metadata, host configs and backups stay outside Git.
No personal namespace, production PA migration, env update or recommendation enablement occurred.

| Check | Observed result | Limit |
|---|---|---|
| Container | Non-root, read-only, caps dropped; PortBindings empty; only owned network | restart=no; no boot persistence claim |
| Network | Private PG allowed; host SSH, metadata, arbitrary Internet, old Shanghai PG, Caddy 443/admin refused | Point-in-time negative probes, not arbitrary workload isolation proof |
| Caddy attachment | Default gateway stayed 172.23.0.1; existing root 200 | No shared service/container restart |
| HTTP complete requests | Valid 200; no/bad auth 401; wrong method 404; namespace 409; old generation 503; 2048 bytes accepted, 2049 rejected 413; bad content 400 | All normal responses no-store; slow-body exception below |
| Actual-region PA client | 100 sequential + 25 groups of four, 200/200; p95 299.09 ms, max 977.43 ms | Isolated Vercel project, not production PA route/load |
| Idempotency | 25 retry receipts matched prior advance receipt, operation and epoch | Synthetic subjects only |
| PA backup restore | Real PA migrations/service; pg_dump restored old preference, cloud epoch removed it; old epoch/generation rejected; policy paused | Local disposable PA PG, Node26.5.0; cloud ledger generation stayed2; no production backup restore |

PA restore/reconciliation measured 1127.75 ms in this tiny synthetic fixture. It is
not a production RTO estimate. No cloud receipt database was restored with PA.
The region probe used exact PA ledger/state module copies with provenance hashes;
Node24.20.0 execution returned iad1. The temporary Vercel project and its deployments
were deleted (HTTP204), after storing 200 acknowledged synthetic receipts privately.
A first empty-config deployment rejected requests with401; it performed no ledger
operations. Do not equate a separate project's deployment target with PA rollout.

### Known proxy boundary, not an accepted write

With headers declaring 2048 bytes but no body, Caddy2.8.4 closes after about3.5s
including client TLS setup. Both valid and missing auth can receive HTTP200 with
**zero body** and without route no-store headers. Per-route read/write deadlines
and bounded buffering prevent the observed unbounded wait but do not fix this
misleading transport status. The PA client parses and validates the complete
protocol receipt (namespace, subject, epoch, generation, durability, retention and
operation); an empty body becomes LEDGER_UNAVAILABLE. There is no valid success receipt in this response; the write outcome is unknown.
Retry/reconcile using the same operation ID. A commit may have succeeded before a
response was lost. The no-body probe alone does not establish all failure outcomes.
Receipts are bearer-authenticated protocol records, not cryptographic signatures.
Before personal rollout, fix/verify this proxy behavior or explicitly document its
fail-closed client acceptance with monitoring; never count HTTP200 alone as success.

### Reviewed isolation corrections

Five actual tool-less Claude CLI Opus5.5 challenges identified admission/resource,
shared ingress, Docker backend, bridge filtering, startup and rollback hazards.
Model usage receipts identify `claude-opus-5-5`; they are reviews, not test execution.

- Since br_netfilter sysctls were absent, install only an owned native nft bridge
  table; leave global bridge sysctls unchanged. Current bridge rules are stateless.
  API-to-proxy responses require ACK and source43218; API capabilities are dropped.
- IP DOCKER-USER/INPUT/OUTPUT rules cover routed and host access. Start checks exact
  owned chain contents and the approved nft snapshot, not just presence of jumps.
- Caddy group numbers can shift on an added handle. Compare with a bijection that
  preserves group partition/order and every other field; six focused tests cover
  group merge, header mutation and reordering rejection.
- A single-file Caddy bind mount requires in-place replacement, readback and hot
  reload. Config/live drift guards and private rollback artifacts are retained.
- Host runtime contains only restricted synthetic credentials. Transfer used
  ephemeral RSA encryption; those transfer keys were removed. The mounted runtime
  credential remains private while this synthetic service runs.

Use [guarded route switch](../../../ops/deletion-ledger/https/switch-caddy.py) for
`off`/`on` between the reviewed private snapshots. Turning off the route must precede
stopping the ledger; starting the guarded container and testing readiness precedes
turning it back on. The live rollback exercise hot-reloaded the original ingress, verified root200 and
ledger404, stopped only the synthetic container while osborn-brain.service stayed
active, then passed guarded start and re-enabled the route. Post-reenable checks
confirmed authenticated durable200 and bad-token401. There was no shared restart.
The exercise did not independently probe readiness between start and re-exposure;
the updated `on` command now enforces an authenticated generation2 durable-read
probe inside the synthetic API container before exposing it. This fixed enrollment
is a rehearsal guard, not automatic recovery generation discovery. Full network removal was not exercised
and uses the separately provided teardown.

## Remaining controlled-rollout gates

1. Production PA backup/restore acceptance in an isolated target and generation
   rotation; this synthetic fixture cannot substitute for actual backup coverage.
2. Concurrent-write provider failure, old-primary fencing and unavailable/lagged
   standby behavior against independently captured receipts; graceful switch alone
   is insufficient. No personal traffic during destructive rehearsal.
3. Secret/index-key escrow, expiry handling, monitoring and an explicit boot/start
   procedure; database expiry remains 2026-10-25 03:33 UTC+8 without auto-renew.
4. Resolve the slow-body proxy acceptance above, then verify PA identity/owner-only
   flags and staged enablement. Three real reading loops still require user reading
   and feedback; synthetic events never count.


### Final review disposition and verification

The fifth Opus5.5 review identified a rejected-candidate reactivation path. Both
apply/switch now share exact-upstream and exclusive-group checks. Apply records
both snapshot hashes only after successful live verification; switch requires that
approval marker. A failed/rejected candidate cannot be resumed via switch. Existing
pre-marker rehearsals require a one-time operator verification of live/candidate,
original-delta and upstream before recording approval; never generate it blindly.
Rollback now handles interruption, checks bind/live readback, identifies unexpected
operator edits, and does not mask an error with candidate cleanup failure. State
must be root-owned0700. The private switch candidate is retained for diagnosis.

An actual PA client invocation with an injected empty HTTP200 response returned
LEDGER_UNAVAILABLE. This tests parsing rejection, not HTTP-network cancellation
or whether an interrupted advance committed. Shared unauthenticated admission
exhaustion remains an availability risk; no personal availability claim is made.

OSStack finite task `task_f4c5eb56` passed `bun run verify` (lint, types, full tests,
documentation), plus17 ledger tests/159 assertions and the then-four Python guard
tests. Subsequent guard fixes increased Python coverage to six tests and were
rechecked separately; runtime TypeScript did not change after the full run.

The approval-marker migration was subsequently performed only after revalidating the
live candidate against the retained original. A fresh guarded off/on exercise then
passed with the shared delta validator, matching hashes and authenticated readiness.
No production PA setting changed.
