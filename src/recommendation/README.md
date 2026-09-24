# Brain reading policy v1

Offline, deterministic server-side recommendation core. No database, HTTP, LLM, clock, environment or browser dependency. Node >=22 and Bun consume the same bundled artifact. Inputs must be authenticated, authorized server snapshots; this package is not an authorization service. In particular, external check snapshots and reliable dates are trusted inputs, not client fields.

Build: `bun run scripts/build-reading-policy.ts`. Install the resulting local `dist/osborn-brain-reading-policy-1.0.0.tgz` into a clean consumer. Import `recommend`, `manifest` and `runGoldenFixtures` from `@osborn/brain-reading-policy`; compare fixture digest and golden output before activation. `recommend` checks the strict bundled input schema, hashes and source scope, returning an immutable derived plan. The host must implement epoch/revision CAS, storage, current permission checks, event semantics and delivery receipts; the core performs no writes.

`adaptPaMachineV1Quality()` deliberately returns unknown: existing PA projection lacks registered context and external-check provenance. Do not convert metadata evidence to trusted external checks. Raw eight-dimensional display is unchanged. `deriveCStar` evaluates three whitelisted dimensions only; this is a model grade, never a truth probability.

The fixed starter taxonomy has three topics (AI engineering, investment research, knowledge systems); it does not pretend to infer a complete personal profile. Expand it with a new taxonomy/package version and fixtures. Candidate retrieval is the host's bounded recent-available-100 window, not full-corpus semantic search. Plan hashes use this package's versioned canonical serialization and are not a replacement for existing SourcePack JCS contracts.

Matching uses bundled Unicode 15.1 NFKC/full case folding and UTF-8 source spans. Evidence field and body/title hash must travel with a span. No private source is included in this package. Source data attribution: UNICODE-NOTICE.md and UNICODE-LICENSE.txt.

PA/cloud rollout remains disabled. This package alone does not implement PA feedback, Wiki publishing, Alpha investment actions, or reliable backup deletion.
