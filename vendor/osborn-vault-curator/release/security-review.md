# Security review

Scope: local packet/validation/commit helpers and provider-neutral instructions.

Input Markdown and generated JSON are untrusted data. Helpers do not invoke shells, imports from input, networks, credentials or model APIs. Exact quote membership and source-hash checks precede writes; semantic entailment remains a separate review. Model-provided output paths and extra fields are refused.

Commit writes only to the operator-selected directory, with an exclusive lock, same-directory temporary artifact, fsync and atomic create-only link. Existing artifacts and source files are never overwritten. Conflicting results and symlink artifacts are refused. Tests cover stale source, identity mismatch, empty/invented evidence, malformed data, size limits, lock contention and repeat writes.

Residual limits: cooperative local locking is not distributed locking; a crashed process may leave a lock requiring operator verification. Source may change after the validation snapshot; consumers must compare content_hash before indexing. LLM semantic fidelity/provider permissions are not enforced by substring checking, and generated values must be treated as untrusted by downstream renderers. User-directed provider reasoning may transmit content according to that host's policy even though bundled Python is offline.

## Completed review

2026-09-06: correctness, readability, architecture, security and performance reviewed against the source-preservation contract. All 21 deterministic tests pass. No added third-party dependency, network call or model-executed command exists in the helper. Full Hub check (964 tests), source contract and clean-room gate pass under osstack. Remaining limitations are explicitly documented above and in references/providers.md.
