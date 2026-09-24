# Owner reading beta: execution order and resource decision

2026-09-24. User priority: (1) colocate the ledger and complete recovery/PA rollout;
(2) three genuine reading loops; (3) subscriptions, old-article retrieval and engineering
handoff; (4) learning and complex investment integration only after real feedback.
Resource provisioning has started after explicit owner approval; recovery and PA rollout remain unaccepted.

## Verified starting point

- Brain W0/W1, PA W2/W3 and W4a source are implemented; PA #51/#54 and Brain
  #16–#19 are merged; the current PA deployed SHA must still be inspected. W4b learning remains deferred. Do not restart W0/W1 development.
- Independent ledger durability/recovery and bounded phase diagnostics exist in source
  and local tests; provider-controlled failover is not cloud-certified.
- Singapore-to-Shanghai requests failed the latency gate. The last instrumented
  probe returned 2/11 successes, with one deadline exhausted during connection startup.
- Production ledger remains empty/legacy; no personal reading enablement by this work.
- Singapore PostgreSQL `postgres-nujo9j7v` was created after the owner approved the one-month CNY 362 proposal. Prior
  Shanghai Lighthouse/CVM inventory found no reusable service host.

## Approved resource and provisioning receipt

The owner approved one independent managed ledger database in **Singapore**, keeping Brain
compute on Daoplatform. A fresh API inquiry before the single create call returned:

| Field | Approved value |
|---|---|
| Region / primary zone at creation | ap-singapore / ap-singapore-2 |
| Specification | pg.it.small2, 1 CPU / 2 GiB |
| Storage | 10 GB PHYSICAL_LOCAL_SSD |
| Type | primary, one primary plus one standby |
| Term | one prepaid month; no automatic renewal |
| Quoted instance/storage price | CNY 362.00 (36200 fen) |
| Intended use | independent deletion ledger only, not all Brain/PA data |

Fresh quote request ID: `2e7535f6-3c31-4677-9e95-ee7e1973b799`. The single
CreateInstances request returned order `20260925677178776044661`, bill `4215783677`,
and request ID `37d4f47c-4192-41e2-9304-e917ba775e95`. DescribeOrders subsequently
mapped it to `postgres-nujo9j7v`. Billing independently returned `RealTotalCost=36200`, `Currency=CNY`, matching
the approved **CNY 362.00**. Optional paid
features and backup overage are not authorized.
Singapore VPC/subnet and Lighthouse are now connected through a same-region CCN.
SQL observed client IP 10.3.4.7 and verified TLS 1.3 to private 10.60.2.10.
Prefer private connectivity; any temporary public path must use verified TLS and
explicit source /32 controls, never open database access to the internet at large.

Alternative: a Shanghai ledger endpoint alongside the existing database. A listed
2 CPU / 2 GiB Lighthouse bundle starts at CNY 35/month, but adds another host,
HTTPS/network and maintenance boundaries; availability, endpoint suitability and
full deployment cost are not certified by that listing. No alternative was bought.

The owner explicitly approved this new one-month resource. The API confirms
PREPAID, AutoRenew=0, 1 CPU / 2 GiB / 10 GB, PostgreSQL 18.6, primary zone 2 and
standby zone 4 at creation; after the rehearsal these roles are reversed. Provider expiry is `2026-10-25 03:33:00` (provider timestamp, UTC+8);
continuity decision is due October 18 (UTC+8). Created at 2026-09-24 19:31:26 UTC
(2026-09-25 03:31:26 UTC+8). Deletion protection is enabled. The instance reached running status; this alone is not an acceptance result. Dedicated security group permits only Daoplatform private
10.3.4.7/32 TCP 5432; no shared security group was modified. The initially prepared contingency public /32
rule was removed after private routing worked; no public database endpoint was opened.
The old Shanghai instance is retained until a separate retirement decision.

## Actual paths, boundaries and renewal gate

| Caller/component | Placement and path |
|---|---|
| Brain and new ledger Bun process | Existing **Singapore Daoplatform** host; separate service identity and resource limits |
| Ledger SQL connection | New Singapore managed DB via CCN private route; verified TLS 1.3 and source IP confirmed |
| PA reading/clear/control client | Vercel; actual function region(s) recorded from deployment before gate testing; HTTPS to Singapore ledger, never direct SQL |
| Mac IMA connector | Collection only; no ledger administrator credential or direct deletion write |

The intended colocated pair is ledger API + database, not every HTTP caller.
A remote PA region has one HTTPS request rather than many cross-region SQL requests,
but its actual latency still must pass. HTTPS terminates on a dedicated authenticated,
rate-limited virtual host on existing Singapore ingress, after DNS ownership, certificate,
host capacity and non-interference checks. No new compute host is proposed. The CNY 362
quote covers the DB/storage term only; existing host charges remain, and any extra
paid connectivity, domain or backup feature requires a revised budget before activation.

`ModifyDBInstanceHAConfig`, `DescribeDBInstanceHAConfig` and
`SwitchDBInstancePrimary` are available in the installed Tencent API. The prior Shanghai
fixture verified synchronous configuration with degradation thresholds absent; this
is not a guarantee of Singapore behaviour. Verify actual configuration and control-plane
standby identity on the new instance. The app's post-commit remote flush proof remains
mandatory even if a provider setting changes; no nonzero loss allowance is introduced.

Ledger fields are an HMAC-derived subject index, epoch, operation/receipt UUIDs,
timestamps, namespace, generation and durability metadata. No article body/title or
profile reasons are stored. These remain **pseudonymous personal metadata**, not a
claim of anonymization. Record Singapore placement and the separate access/backup
boundary in the operator enrollment. Cloud credentials and recovery-owner credentials
stay outside PA and runtime secret sets; verify the active cloud principal and scoped
permissions before provisioning, and never copy administrator keys to the service.

Before personal enrollment, record the actual purchase expiry, owner, cloud expiry
notification and a decision deadline seven days before expiry. Require at least 14 days
remaining for beta, or an approved extension. Prepare a verified independent logical
export and continuity plan before any retirement; an export alone does not prove no
acknowledged deletion was lost. If renewal/continuity is unresolved, pause personal
operations before expiry and preserve recovery evidence. The one-month quote is not
permission to let a live authoritative deletion ledger silently expire. Shanghai is
retained infrastructure, not an enrolled automatic fallback; existing charges continue
until a separate retirement decision.

## Stage 1 — isolated ledger and recovery acceptance

1. Revalidate region, product version, standby identity, charge and routing. Install
   only pinned Bun/source in a separately restricted ledger process; preserve the
   article worker's network isolation. Store credentials outside source and logs.
2. First create a disposable synthetic ledger database. Establish non-login ownership,
   restricted runtime role, connection limits, verified TLS and non-degrading synchronous
   replication. Pin independently verified namespace, generation and promotion target.
3. Exercise direct and actual authenticated HTTPS requests: cold connections, sequential
   and bounded concurrent calls, same-operation retry, input rejection, wrong namespace,
   denied privileges, source outage and drift. Preserve the 4.5-second provider deadline.
   Proposed acceptance budget: from each actual PA deployment region, 100 sequential
   fresh-connection requests followed by 25 groups of four concurrent requests;
   complete HTTPS p95 below 3 seconds, each below the PA five-second budget, and
   zero unexpected failures. Any unexpected failure blocks release until fixed
   and the entire run is repeated; negative fault tests are scored separately; this is an engineering gate, not a long-term SLO.
4. Use provider-supported fencing/switchover, not manual PostgreSQL promotion;
   perform controlled failover on the isolated
   workload. Compare **every acknowledged receipt** with the promoted database. Repin
   and advance generation using owner-only recovery; verify-only must not increment again.
   Old-generation clients must reject. Do not infer cloud certification from local tests.
5. Restore a disposable PA backup while paused, against the live independent synthetic
   ledger: clear before restore, enforce generation/epoch, reject old/offline requests,
   demonstrate that deleted state cannot reappear. Do not overwrite production PA.
6. Preserve redacted acceptance receipts and retain the synthetic namespace through
   Stage 2 rehearsals. Only after all synthetic PA rehearsals pass, enroll a separate
   real empty ledger once and remove synthetic resources. Never transplant a synthetic
   namespace into personal deployment or blindly reset an existing real namespace.

## Stage 2 — controlled PA rollout

- Inspect current PA main and actual deployed SHA before selecting the complete delta.
  Build on the deployed Node runtime; verify both pinned policy artifacts in a clean
  traced directory. Do not deploy an old feature branch solely because it passed tests.
- Restore-check a PA backup into an isolated target before production migrations;
  restrict backup access and never send backup contents to models. Back up and
  pause/drain reading traffic. Validate and apply migrations in order:
  `20260924040000_brain_reading_loop.sql`, then
  `20260924080000_brain_policy_control.sql`. Keep policy paused initially.
- Configure the independent HTTPS ledger identity/token, stable separately recoverable
  index key, backup window and runtime generation. Register the verified owner and
  synthetic rehearsal class; protect Brain/PA control credentials separately.
- All rehearsal routes point to the synthetic ledger namespace and isolated PA
  target, never the personal namespace. Rehearse real session authentication, shadow, activation, baseline rollback, pause,
  revoked sources, interrupted clear and recovery. Activation/rollback do not unpause.
- Retain the schema and pause reading for code rollback; do not use destructive
  down migrations or revive old unfenced RPCs. Restore only through the independent
  generation/epoch gate.
- Only after acceptance switch to the separately enrolled personal namespace and
  set verified attestation, traffic_class=personal and the
  owner-only reading enablement. These flags are attestations, not bypasses. Preserve
  emergency pause and non-destructive rollback; W4b remains off.

## Stage 3 — three real reading loops

Select at least 20 currently authorized real WeChat materials with source revision,
readable body and explicit completeness; do not upload or expose previously local-only
content without its applicable cloud grant. The existing recent-100 candidate window
is the current scope, not all-vault retrieval. Unknown factual quality stays unknown.

Each of three distinct daily sessions:

1. Generate a 60/90/120-minute queue from the user's explicit current questions/interests.
2. User reads and provides completion/defer/value judgments. AI can assist analysis,
   but cannot manufacture owner reading, usefulness, understanding or investment choice.
3. Record actual available/failed sources, recommendation reasons, feedback coverage,
   C* known/unknown rate and unfilled-budget reasons. No feedback is not a negative.
4. Preserve at least one owner-accepted action draft with a working original citation
   across the three sessions; verify the article and recorded judgment can be found again.

A ledger outage, permission/recovery regression or missing source evidence pauses
the session; record it as incomplete, not one of the three accepted loops. C* means
the quality-evidence tier, not the raw eight-dimension score. Twenty materials are
a sample minimum, not a promise to fill 120 minutes; record unfilled budget explicitly.

Completion means three evidenced loops plus recovery acceptance, not three generated
lists or three synthetic browser runs. The user’s reading time cannot be automated.

## Subsequent work remains ordered

After the beta: active subscription/capture health, old-article retrieval beyond the
recent-100 window, then engineering draft/accept/dispatch/completion receipts. Automatic
learning and complex investment linkage require sufficient real feedback and separate
contracts/evaluation; neither is a prerequisite to these first three reading loops.

## Review status

Claude CLI `claude-opus-5-5` performed a read-only challenge. Adopted caller/host
placement, synthetic-versus-personal namespace separation, backup preflight, fixed
latency sample design, expiry/continuity ownership, pseudonymous-field disclosure
and an explicit distinction between quote, purchase and deployment proof. That review preceded purchase; it does not certify provisioning or deployment acceptance. Documents passed the OSStack documentation loop.

## Provisioning verification — 2026-09-24 UTC

- Resource and payment created exactly once; independent billing confirms CNY 362.
- CCN same-region private connection uses one ordinary VPC attachment plus Lighthouse.
  Inventory contained no earlier CCN. Current two-attachment free quota lasts until
  2027-04-01; Lighthouse is excluded from attachment charges. No cross-region bandwidth
  was purchased. Recheck account-wide quota and pricing at renewal; this is not a
  perpetual-free promise. [Provider billing](https://cloud.tencent.cn/document/product/877/18676).
- DB public endpoint remained unopened. SSL certificate is bound to the private IP;
  admin operations use a temporary forwarding-only SSH key and local verified-TLS psql.
  Administrator password was never transferred to Daoplatform. Only the synthetic
  restricted runtime credential was encrypted for temporary host testing.
- HA API reports Semi-sync and null MaxSyncStandbyLatency/MaxSyncStandbyLag.
  Provider documentation defines null for Semi-sync as non-downgradable; it is not
  inferred from the mode name. SQL observed one streaming synchronous sender.
  [HA API definition](https://intl.cloud.tencent.com/zh/document/product/409/57240).
- First direct managedStore probe: 11/11 success, 28–39 ms, fresh connections,
  verified TLS, same-operation receipt equality, final epoch 2. Synthetic only;
  not the 200-request PA HTTPS gate, cloud disaster proof, or production readiness.
- Claude Opus 5.5 challenged the provisioning plan. Adopted actual egress-IP and
  TLS checks, private-route resolution, local-only administrator secret, early-beta
  cutoff (October 11 UTC+8 to retain 14 days), and explicit control-plane failover checks.
  The model's uncertainty about null thresholds is resolved by the
  official HA API definition above. Its payment concern was resolved by billing.
- Remaining gates include old-primary independent fencing evidence and failover
  under unavailable/lagging-standby conditions, PA restore, HTTPS caller regions/latency, secret
  recovery escrow and expiry notifications. Deletion protection does not guarantee
  preservation after expiry. Owner beta remains off.

### Executed provider switchover and recovery (synthetic)

Tencent `SwitchDBInstancePrimary` was called once with `Force=false`, immediate
switch, task 142180. This was a graceful, drained switch with no in-flight writes;
the one-receipt sample does not establish behaviour under concurrent loss. Control-plane placement changed primary zone 2 → 4 and
standby zone 4 → 2. PostgreSQL backend address and synchronous sender changed.
The entire pre-switch tombstone set (one acknowledged advance; duplicate returned
the same receipt) matched after switching. The old pinned sender made storage_ready
false. Owner recovery updated the pin and generation 1 → 2; verify-only returned
2 again and all tombstones remained unchanged.

Epoch 2 is the subject deletion floor; generation 2 is the independent recovery
fence. Their equal numeric values are incidental.

From Daoplatform after recovery, an old-generation request was rejected; 100 fresh
sequential reads plus 25 groups of four concurrent reads all succeeded (200/200,
p95 60 ms, maximum 66 ms). This is a direct provider read baseline, not the PA
acceptance run; that run must include advance/clear operations. No deadline increase or durability downgrade was used.
The remote temporary process exited and removed its credential directory.
This is a clean provider switchover rehearsal, not arbitrary-loss disaster recovery.
The provider does not expose an independently reachable old backend for a direct
old-primary write-fencing probe in the recorded API response; that evidence is
still open. No claim of injected unavailable-standby cloud acceptance is made.

A separate synthetic database inside the newly purchased instance is retained separately for the PA restore rehearsal;
no personal namespace or HTTPS ledger service has been enrolled or enabled.
The temporary forwarding-only SSH credential was removed from host authorized_keys
and the local private-key file. TAT cleanup returned key_removed=true, both probe
directories absent, and existing Brain service active. Meanwhile,
all database admin credentials remain local outside source control. Existing Brain
service was not restarted. Raw receipts and credentials remain in the private
operator evidence directory, not this repository.

### Follow-up review and next checks

A second actual Claude CLI Opus 5.5 text review supports preparing synthetic HTTPS
and PA restore, not personal activation. Incorporated creation-versus-current zones,
UTC/UTC+8 timestamps, separate epoch/generation meanings, precise one-row/drained
switchover scope, and cleanup evidence. Review is not test certification. Before final
rollout repeat provider switching with concurrent synthetic writes and compare all
acknowledged receipts; retain the unavailable/lagging-standby and fencing gates.
Track native backup usage against the included allowance; no overage monitoring or
expiry notification is yet claimed configured. Vercel clients require bearer identity,
not an assumed fixed outbound IP. Record deployed SHA/regions before HTTPS tests.
