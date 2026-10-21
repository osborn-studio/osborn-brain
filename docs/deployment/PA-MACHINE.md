# PA machine channel — deployment boundary

Status: source implementation, not deployed acceptance. PA owns source identity;
Brain owns processing receipts. Neither side creates an owner reading decision.
The historical local-only `pa:` bridge remains prohibited from cloud processing.
The separately authorized channel uses `pa-machine:` identities and cannot be
promoted to an accepted Wiki baseline by these operations.

## Runtime

The optional `cloud_machine` runtime object contains an owner UUID, the producer
source commit and an explicit `max_jobs` in 1–2000. Configure **1** for the real
cross-host canary. It requires DeepSeek Unix egress, one private source intake,
and no competing IMA inbox scanner. Credentials do not belong in this object.

The installed worker retains `PrivateNetwork=yes`. The separate fixed PA egress
service connects only to `https://www.osbornpa.com/api/brain-machine-worker`, with
its own systemd credential and Unix socket. HTTP input cannot select a destination,
credential, ordinary owner action or feedback value. The existing DeepSeek egress
uses a different credential and service. No general proxy or TCP listener is added.

One process owns the runtime lock. The machine poller is sequential, checks free
space (256 MiB reserve), and polls no faster than once per 30 seconds after a tick
finishes. Exceptions durably pause processing for inspection. The console can
pause/resume, but cannot submit local public batches or manually retry machine
jobs. Shutdown stops polling and drains current work before closing the database.

## Multiple owners (tenants), protocol 2

`cloud_machine.owners` is a list of `{ user, max_jobs, budget }` (at most 16); it
replaces the legacy scalar `owner` / `max_jobs` / `budget` and the two forms are
mutually exclusive (`config/local-runtime.schema.json`). `configure_machine.py
migrate-owners` converts the scalar form once, `add-owner --user <uuid> --max-jobs N
--budget-file <path>` adds a tenant (converting first if needed) and `remove-owner
--user <uuid>` removes one. Removal is allowed only while Brain is hard-paused and the
user has no active task, and shares the key-operation lock with key creation, escrow
sync, restore import and `erase`. A newly added owner is never started: Brain stays
hard-paused and the budget starts with admission stopped until it is reconciled.
Budget ids and users are unique across owners. Every owner's budget carries
`per_article_bound_micro_cny` (two worst-case calls; PA reserves exactly this per
article) and a `bound_version` derived from the tariff and ceilings; the value is
checked, not trusted, by `configure_machine.py`, `bootstrap_host.py` and the runtime.

The worker speaks **protocol 2** only: the PA egress relay adds the fixed header
`X-PA-Machine-Protocol: 2`; every operation body names its `user_id` (the relay,
`transport.ts` and PA share one exact allowlist, covered by one shared test fixture);
PA echoes the user in every reply and `transport.ts` rejects any other value. `claim`
names the tenant Brain wants to serve, `start / report / publish` carry the `attempt`
returned by `claim`, `publish` carries `usage` and its digest binds
`{analysis, usage}`, and the erase channel (`erase_pending`, `erase_receipt`) is the only
operation without a tenant in its request. A claim reply for another tenant, a reply whose
`user_id` differs, or a feedback replay page containing any other tenant's event is a
validation hold; a replay page is rejected as a whole (nothing written, cursor unchanged).

Each tick works for at most one job, taken from the tenants in least-recently-polled
order (a tenant whose last claim outcome is unknown always goes first and keeps its
request id). The active job rule is unchanged: one task at a time on the host.
`max_jobs` is a lifetime ceiling per tenant on journal task records, not a concurrency
limit. One tenant's budget exhaustion or tariff violation stops only that tenant's
admission (`cloud_machine_control/admission:<user>`); the global switch
(`cloud_machine_control/admission`) remains the master gate. On a host with exactly one
owner both are the same historical record.

Attempts and local processing: the local processing revision is `pa_<job_id>`. An attempt above 1 exists
only because PA raised the pinned bound (`bound_exceeded`) **before** any execution started, so a later
attempt never meets stage states of an earlier one. A PA that re-queued an already processed job would
need a new revision identity; that is not part of the protocol.

### Journal capacity (hard limit 2001)

The machine journal reads its latest state per task in one bounded scan and refuses above
**2001** state records (`journal_limit`). The limit is not configurable and is the hard
ceiling for the **sum of all owners'** task records. Empty polls do not count: they live in
the per-tenant `claim_cursor` table (one row per tenant, overwritten in place, never
appended to the event journal). Admission rule: before taking any new claim the worker
requires `task records + claims in unknown state (cursor rows in 'claiming') < 2001`; when
it would reach the ceiling it takes no new claim, logs
`{"component":"pa-machine","state":"journal_capacity_reached"}` and reports `limit`.
Size `max_jobs` per owner so that their sum stays below the ceiling.

## Model output normalization

Production review (2026-09-28): 4 of 68 automatic analyses failed validation. In every case the model
returned the requested content but not exactly the requested structure. Three responses added an
explanatory key the schema does not declare (`provider_note`, `evidence_gaps`, or a dimension's
`value_note`). One re-typed the 64-hex source hash as 80 characters in `source.filename`, while its 22
citations were all valid. There was no truncation: every response finished with `stop`, and the
longest output in 143 calls was 5,159 of 8,192 tokens.

`normalizeProviderOutput` (in `src/local-console/provider.ts`) runs before schema validation and makes
two changes:

- It drops only keys that a closed object (one with `additionalProperties: false` and its own property
  list) does not declare. Declared values are never changed. Subschemas without their own closed
  property list stay fully strict, and that includes the claims and each dimension's `scope`.
- For a curator `source` with a well-formed `content_hash`, it sets `filename` to `<content_hash>.md`,
  which is the only value artifacts accept anyway. The hash itself is never repaired, so a wrong hash
  still fails source binding.

The raw provider receipt keeps the original response bytes.

A response cut off at `max_tokens` (2026-09-29: a 97 KB article whose body appears twice ended with
`finish=length` at 8,193 tokens) is still a failure. However, its reported usage is now recorded before
the choice is judged, so the budget charges what the call actually cost instead of keeping the full
reservation. Requests stay at `max_tokens: 8192`, which the egress relay pins. The ledger's output
ceiling is 8,193 (`MAX_REPORTED_OUTPUT_TOKENS`), the largest count that setting produces, and applies
to reservation, admission and settlement. A reported count above 8,193 remains a violation.

## Durable evidence

Claim request IDs, source pins (without bodies), processing-start markers, immutable publication
packets, publication receipts and feedback receipts share the existing SQLite
append-only event/backup domain. They are private machine records. This introduces
no second database or unbacked transport journal and changes no schema version.
Metadata reads are bounded; they do not load all article/result bodies into RAM.

The claim ID is committed before the request. PA independently fences the one-time
execution start with a fresh UUID after Brain commits its running marker. A rewind
of Brain cannot repeat an execution already started in PA. A rewind of PA itself
requires an operator pause and revocation of old grants before reactivation. Empty polls append nothing to the journal (a per-tenant claim cursor row is overwritten);
an uncertain reply is recovered with that same request ID for the same tenant. A processor invocation is marked
before it begins. After restart, an invocation without a durable publication packet
is reported as outcome-unknown, never implicitly rerun. An existing packet is
replayed exactly, and only its matching job/digest/receipt counts as PA delivery.
The seven-stage pipeline's export stage performs this actual publication; a local
file or HTTP attempt is insufficient.

Processing uses exact immutable PA bytes, records unknown completeness, and
rechecks authorization before and after each provider call and before export.
The provider's original synchronous paid-dispatch fence remains intact. A revoke
cannot undo a call already in flight; subsequent work/publication is held. Generated intake files are removed after verified snapshot ingestion. Local
source access closes after processing. Immutable snapshots, exact citations and
model evidence remain in private storage/backups for audit and recovery; withdrawal
stops access/processing and does not promise erasure. There is no article body in
the transport metadata journal. An erasure request needs a separate retention and
backup procedure; this deployment never deletes original IMA notes. PA's authenticated Reader independently
checks current source pins and authorization for display.

Only actual PA session feedback is consumed. Brain persists the original decision
and a stable receipt before acknowledging; repeated delivery does not create a
new decision. Feedback remains distinct from research acceptance. The current
poller checks one previously published job per tick; large corpus feedback latency
is proportional to corpus size. This is an explicit throughput limitation.

## Verification and activation

Generated fixtures exercise the actual seven-stage pipeline and Curator, exact
UTF-8 source quotes, two bounded synthetic provider calls, unknown monetary cost,
revocation, lost claims/publication replies, wrong receipts, feedback replay and
SQLite backup-image recovery. A private cross-repository test passed the generated
output through PA's actual analysis validator and matched its canonical digest.
These are not real cloud calls or human review evidence.

The deployment still requires the reviewed complete release, both egress services,
separate protected credentials, PA's additive migration/flags, and one actual
cross-host canary. Validate Linux socket peer identity, limits, cold-start/restart
behavior, original preservation and other-service continuity before raising the
one-job limit. Preserve prior configuration and a stopped-worker database recovery
point; rollback only Brain. Source publication is not activation.

The IMA inventory, successfully captured bodies, PA canonical sources, claimed
jobs, returned analyses, held/errors and genuine owner feedback are separate
counters. Do not overwrite divergent existing originals, synthesize missing bodies,
call a partial REST export a transaction-consistent backup, or count test feedback
as a real user action.

## Operator recovery

Known terminal PA rejections retain the packet and an explicit held reason instead of retrying forever. Validation failures hold only that article.

Transient PA outages (`pa_unavailable`, `transport_outcome_unknown`) no longer pause the runtime: the runner retries the tick after 1 minute, doubling to at most 30 minutes, and returns to 30-second polling after the next successful tick. A retried tick never re-dispatches paid work: a claim resumes by its persisted request id, a job interrupted after `start` without a durable packet is held as `outcome_unknown`, and a durable packet is republished unchanged. Every other tick error (journal conflict, invalid receipt, low disk, scope or machine disabled, unknown) still pauses durably for inspection. Each retry or pause writes one timestamped line to `service.stderr.log` (`{"component":"pa-machine","state":"retrying"|"paused","reason",...,"at"}`, never article text or exception details), and the console status shows it as `machine.runner` (`state`, `reason`, `since`, `attempts`, `next_attempt_at`, `last_success_at`). Background: a single `pa_unavailable` paused production for a week before this change (see `docs/releases/cloud-trunc-and-pause-2026-10-06.md`). The authenticated local status endpoint includes bounded machine-state metadata. With the worker paused and idle, `POST /api/control/machine-abandon` accepts only `{ "state_id": "<UUID>" }` under the existing write/CSRF checks; it records `operator_abandoned`, never deletes evidence, retries a model, or changes a PA owner decision. A new PA authorization still requires explicit revocation/consent.

The initial 2 GiB Brain filesystem is a capacity boundary, not capacity evidence for 2,000 worst-case articles plus backups. Keep the canary limit at one; measure actual artifact/receipt size and reserve recovery space before raising it. A low-space condition pauses the worker. `producer_commit` is a trusted deployment input and must be checked against the exact built source commit; it is not independently attested by PA.

## Per-user encryption and erasure

User content on the Brain host is sealed per user and erased by destroying keys; see
[HOST-REBUILD.md](HOST-REBUILD.md#per-user-sealing-erase-and-restore-p3-c-spec-74). PA sees only the
protocol-2 erase channel: `erase_pending {}` lists this principal's pending operations;
`erase_receipt {op_id, user_id, seq, log_head_hash, receipt, aborted_jobs}` completes one. Every `aborted_jobs`
item that carries `usage` also carries `usage_digest = sha256(canonical_json(usage))`; the tuple is replayable
byte for byte. The deletion-ledger contract Brain relies on (P3-d): `tombstone_append`, `tombstone_head`,
`tombstone_chain` (paged, at most 200 entries per call, `truncated`), CAS on the ledger `hash`, replay by
`(namespace, op_id)` before the CAS, empty-chain head of 64 zeros, chain hash = sha256 of `seq, namespace, op_id,
subject, prev_head_hash, log_head_hash, created_at` joined by newline. The host needs
`/var/lib/osborn-brain/control/deletion-ledger.json {url, token, namespace_id, runtime_generation, subject_key}` (0600; read by the operator tools, not by the network-less service)
(`subject_key` = PA's `BRAIN_READING_LEDGER_INDEX_KEY`, so both sides derive the same pseudonymous subject).
