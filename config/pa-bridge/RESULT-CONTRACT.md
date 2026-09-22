# Brain result package 1.0

This payload contract adds Brain output to the PA-frozen identity and result envelope.
It does not change the PA source contract. The copied `Scope`, `SourceRef`,
`RightsPolicy`, `ProcessingGrant`, and `BrainResultEnvelope` definitions retain S1
semantics. `result-pack.schema.json` is self-contained for independent consumers.

- PA source contract digest: `0332392777529977ded8d4bb7aa7726b1709cd3215f7c5a59933349b89109a35`.
- Brain result contract digest: `f787e385e81274eec7b6a89b99b1ee0a459196482bc06d608b63399adf4d8388`.
- JSON profile: S1 `pa-jcs/1.0`; payload JSON files use exact canonical UTF-8 bytes.
- File format: `brain-result-pack/1.0`; producer `brain`.

## Files and integrity

`manifest.json` lists exactly `result.json`, `references.json`,
`research-candidates.json`, `rights.json`, `grants.json`, and optionally
`display.txt`. Each entry binds a relative path, media type, byte size and SHA-256.
`payload_digest` hashes the sorted payload manifest using S1 JCS. The outer
`contract_digest` binds the Brain schema; `extensions.brain.source_contract_digest`
binds the unchanged S1 contract. Action UUID and generated timestamps do not affect
the payload digest unless they are themselves substantive payload fields.

Source cutoff and actual producer commit are supplied explicitly. Importers must
not infer identity or permission from hashes. The source directory must be a
trusted, operator-selected handoff, or authenticated by the receiving transport.
Directory verification rejects unlisted files, links, unsafe paths, malformed UTF-8,
duplicate JSON keys, unsupported versions and content/digest mismatches. Limits
remain 128 files, 2 MiB per file and 4 MiB per package. The writer reserves a new
destination and atomically replaces only its own empty reservation with the
completed staging directory. An existing destination is never overwritten.

## References and display rights

`references.json` carries source rights policy ID/version and grant ID, plus claims
bound to an exact source version, normalized-text hash and UTF-8 byte span.
Claim text and quote may be null. The independent verifier checks identity,
scope, span shape and quote byte length; validating that a quote occurs in the
actual source still requires the source snapshot. It does not infer semantic
support from mechanically matching bytes.

Local Brain processing permission alone produces a metadata-only package:
`display_payload_ref=null`, no `display.txt`, and null claim text/quote. Derived
research reasons and entity text also require display permission, so that package
uses an empty research candidate list. No grant is invented by the writer.
The result content hash still identifies the retained local WikiRevision.

Authorized display requires explicit source IDs in a `pa_reader_display` grant
whose recipient is `pa-reader`, matching source scope and rights policy version.
Domain-only grants cannot be checked from SourceRef and are refused at this file
boundary. Receiving PA configuration must match the attached rights/grants exactly;
self-issued permission in the package never authorizes display.

`requireDailyBaseline` additionally requires baseline mode, independent exposure,
accepted review by the bound scope owner, current validity, and a display body.
It rechecks payload hashes and current grant validity. Fixture, shadow, assisted,
unknown-coverage and expired-rights results cannot enter daily reading. A later
control event still requires the consumer to invalidate cached material; an old
valid package is not a perpetual permission grant.

## Offline shadow integration

`ShadowStore` owns a separate SQLite file and never changes ranking or generation.
Only disabled/fixture modes exist; budget is zero and an injected adapter is never
called. Exact request bytes, references, policy versions and input configuration
are frozen. Replay reads persisted input/output with no provider dispatch.

Coverage is explicitly opened before the period's first run. Missing or late
coverage is unknown. Every result display commits an ExposureEvent and receipt
first; write failure blocks output. `withExposureCheck` holds an immediate SQLite
transaction while a synchronous callback commits main-store acceptance. Another
connection cannot insert an exposure between the check and that acceptance.
Async callbacks are prohibited. Do not auto-open a missing historical period
after losing or replacing its exposure database.

The run's actor is bound to the frozen scope owner. Coverage registration, display,
replay and server-only raw snapshots reject a different actor; the HTTP request
cannot supply actor or scope. Async functions are rejected before invocation and
the callback type excludes Promise results. The callback is trusted synchronous
host code, not a sandbox for arbitrary plugin side effects. Its main-store commit
and the shadow lock are not a distributed two-phase transaction; acceptance does
not require a second shadow write when coverage is independent.

Exposed or unknown-coverage human acceptance can be retained in the shadow-only
quarantine, with append-only idempotent records. It must not create a normal
WikiRevision or a daily baseline. The result-free exposure export includes coverage,
events, display receipts and a digest for downstream descriptive evaluation.
The separate renderer is an offline helper, not an authenticated network server;
the caller binds actor/scope on its server and keeps it out of the daily console.
