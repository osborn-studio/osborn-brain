# D0 host probe development verification

Baseline: `bebcf03` (merged D0 inventory PR #6). The new probe observes only the
executing host. It does not install a runtime, contact a cloud provider, identify a
cloud instance, inspect private files, or authorize deployment.

Tests were written before implementation and failed with the missing module. The
CPU-unknown regression also failed before its implementation. Five probe tests
cover local counters, unknown CPUs, invalid input, no directory writes, symlink
resolution and CLI success/failure. Type checking and targeted tests pass.

The first full run failed the existing PGLite integration test while dependency
bootstrap had not yet been confirmed complete. After confirming bootstrap, the
integration file passed alone, and full `bun run verify` passed: 683 tests, zero
failures, plus lint/typecheck/docs checks. One additional positive CLI/symlink
test was added after that run started; all five probe tests subsequently passed.
This does not claim that the initial failure's exact cause was proven.

Finite Loop task `task_f7889e91` executed deployment tests plus typecheck using a
separate OSSTACK_HOME and the development CLI under Node 22. No live control-plane
state was opened. Claude CLI audit used actual `claude-opus-5-5`, no tools, disabled
slash commands and an empty MCP config. Inputs contained source/tests/docs only.
Raw model receipts and real infrastructure observations are kept outside Git.

Audit fixes: unknown CPU count is null; OS free-memory semantics are explicit;
filesystem counters require BigInt and consistent positive capacity; probe version
is emitted. Network-mount blocking, non-atomic path observations and statfs block
unit limitations are documented. This is operator evidence, not signed attestation.

Opus 5.5 follow-up confirmed all three prior code findings resolved and found no
blocking defect. A documented filesystem block-unit caveat remains: when this
probe is eventually run on the target, compare it with `df -B1 <directory>` before
using byte totals as evidence. Bun BigInt support was exercised on the local test
runtime, not on the cloud host. The added CLI success test postdates review input.
The real Tencent inspection used existing system utilities; this TS probe was not
uploaded to or run on production machines.

## Provenance

- brain-host-probe-review: model `claude-opus-5-5`, cost USD `0.1682022`, prompt SHA-256 `e4d9dcbe8687a86d23fde62ccedc17d6308f65e383eb4b81c2e96520e987a957`.

- brain-host-probe-followup: model `claude-opus-5-5`, cost USD `0.14440519999999998`, prompt SHA-256 `76ddb6d199f9173a9cfef885213a3beaa8cc50eff6b5d163e0a548dee1d1f652`.

- `src/deployment/host-probe.ts` SHA-256: `bf6a4cb9d9d34beeaa69b901cbad37e912053fddf86acef9fc66068c94c1b6e0`.

- `scripts/probe-deployment-host.ts` SHA-256: `149eb4b7ad7e3d8c7cc55686f3a363d076181e4efaf30052f564651cfab56fbe`.

- `tests/deployment/host-probe.test.ts` SHA-256: `e8054db727034802da59c3c41c96a706ed55fcc3cfbff2c5211cb9b46467c951`.
