> 2026-09-25：最新扩量状态见[千篇候选池与放行条件](../../deployment/SCALE-READINESS.md)。下方旧时点的“待开发／未部署”保留为历史记录，不能覆盖该入口。

# Brain reading policy W0/W1 — PA handoff

Source delivery only. No PA database/UI, model, cloud worker, or production flag is changed by this package. Brain owns policy; PA will own the single profile/presentation store and execute the pinned package.

## Build and consume

```sh
bun install --frozen-lockfile
bun run scripts/build-reading-policy.ts
# In a clean consumer:
npm install --ignore-scripts /path/to/dist/osborn-brain-reading-policy-1.0.0.tgz
node --disallow-code-generation-from-strings --input-type=module -e \
 'import {runGoldenFixtures} from "@osborn/brain-reading-policy"; console.log(runGoldenFixtures())'
```

`dist/reading-policy-artifact.json` records tarball SHA-256/SHA-512, bundle hash and actual Node bundle golden check. `manifest.json` pins schema, Unicode, taxonomy, golden digest and build toolchain. Do not use a development filesystem import in PA. Bundle current and last_good policy versions before exposing an activation control.

See [core documentation](../../../src/recommendation/README.md) and the [input schema](../../../src/recommendation/input.schema.json). The manifest's recent-available-100 retrieval version describes a required host window, not full-corpus retrieval. Schema is strict; the host must provide all fields. Input dates are UTC with milliseconds. Content hashes are SHA-256 of exact UTF-8. Never use title offsets for body text.

## Implement next in PA (not delivered here)

- Build only authenticated, currently authorized owner snapshots; source context and external check references must be verified by the host. Wrong-scope snapshots fail closed. Do not accept arbitrary `checks`, dates or owner from browser payloads.
- Execute synchronous policy computation in an isolated worker with timeout/memory limits. The 2 MiB/item and 64 MiB/all-input byte guards are ceilings, not a latency promise. A schema/limit failure is a recoverable input error, not an empty successful plan.
- Source registry supplies the latest available revision. The core rejects same-canonical/timestamp ambiguity and suppresses older versions. Completed/deferred exact-body state intentionally does not hide a materially changed revision.
- Persist Profile + preference events transactionally with epoch/revision; Presentation has its own revision. Plan commit CAS checks both revisions and policy generation. Core does not write events or implement these transactions.
- Feedback is explicit: useful does not change all topics; no action is not a negative; completion differs from opening. Old PA five-label feedback keeps `plan_id=null`; new recommendation IDs require a new contract/sidecar.
- Clear includes personal reasons/plans/context scores and caches; stale epoch cannot be auto-refreshed and resent. Independent deletion tombstone and restore-before-serving gate require actual testing. Do not claim cross-consumer deletion until each declared replica acknowledges.
- Keep existing `pa-brain-machine/1` unchanged. Its quality adapter deliberately returns unknown: no invented registered context or external verification. Raw eight dimensions still display through the existing PA renderer, not this core.
- Policy shadow never writes live choices. Viewing detailed shadow output is an exposure event; failed exposure recording blocks that view. Investment Decision/Observation remain Alpha's authority.

## Implementation correction

The previous design review incorrectly stated that external-check restrictions existed only in the prompt. `config/local-semantic-score.schema.json` already enforces integer verifiability/corroboration values as external_check, and the validator checks supplied ID/basis. New tests lock source/metadata rejection; no scoring schema or provider receipt version was changed.

## Verification boundary

Run `bun test tests/recommendation tests/local-console/scoring.test.ts`, `bun run verify`, and the clean consumer command. Unicode conformance accepts the public Unicode 15.1 NormalizationTest.txt as an explicit offline input: `bun run scripts/verify-recommendation-unicode.ts /path/to/NormalizationTest.txt`.

Tests and generated examples are synthetic. Real reading quality, PA production runtime, profile transactions, restore drills, Wiki acceptance, old-article retrieval, investment actions and deployment require their own next-stage evidence.

Final execution evidence: [verification and audit dispositions](VERIFICATION.md).

## W4a update

[Policy control and deployment procedure](W4-POLICY-CONTROL.md) supersedes the
"Implement next in PA" checklist for manual activation, fixed-baseline rollback,
pause, and aggregate shadow comparison. Personal production enablement and W4b
outcome learning remain gated. The independent deletion-ledger provider changes
from PR #14 are included in this main-targeted branch because that PR merged into
the earlier feature branch rather than main.
