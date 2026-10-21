import { expect, test } from "bun:test";
import Ajv from "ajv";
import schema from "../../config/local-runtime.schema.json" with { type: "json" };

const validate = new Ajv({ strict: true, allErrors: true }).compile(schema);
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const budget = (id: string) => ({
  id,
  model: "deepseek-flash",
  limit_micro_cny: 300_000_000,
  input_micro_cny_per_million: 2_000_000,
  output_micro_cny_per_million: 8_000_000,
  input_token_ceiling: 1_000_000,
  tariff_version: "v",
  tariff_source: "https://example.test/t",
  per_article_bound_micro_cny: 4_131_088,
});
const base = (cloud_machine: object) => ({
  schema_version: 1,
  service: { label: "com.osborn.brain-local", uid: 999, port: 43127 },
  runtime_root: "/var/lib/osborn-brain/state",
  source_roots: ["/var/lib/osborn-brain/intake"],
  provider: { kind: "deepseek-api", model: "deepseek-flash", transport: "unix-egress" },
  cloud_machine,
  dependencies: {
    bun: { path: "/a", version: "1.3.13" },
    claude: { path: "/b", version: "1.2.3" },
    python: { path: "/c", version: "3.11.4" },
    curator: {
      package_root: "/d",
      release_manifest: "/e",
      version: "0.8.0-osborn.2",
      release_digest: "sha256:83374a75e917cb4635b273d42f2cb146437b311e58035e268828578aca0efbe4",
    },
  },
});
const commit = "a".repeat(40);

test("cloud_machine accepts the legacy scalar form or owners[], never both", () => {
  expect(validate(base({ owner: A, max_jobs: 22, producer_commit: commit }))).toBe(true);
  expect(
    validate(
      base({
        owners: [
          { user: A, max_jobs: 22, budget: budget("a") },
          { user: B, max_jobs: 8, budget: budget("b") },
        ],
        producer_commit: commit,
        pending_feedback: true,
      }),
    ),
  ).toBe(true);
  for (const mixed of [
    { owners: [{ user: A, max_jobs: 1, budget: budget("a") }], owner: A },
    { owners: [{ user: A, max_jobs: 1, budget: budget("a") }], max_jobs: 3 },
    { owners: [{ user: A, max_jobs: 1, budget: budget("a") }], budget: budget("x") },
  ])
    expect(validate(base({ ...mixed, producer_commit: commit }))).toBe(false);
});

test("owners entries are strict", () => {
  const owners = (entry: object) => base({ owners: [entry], producer_commit: commit });
  expect(validate(owners({ user: A, max_jobs: 1 }))).toBe(false); // budget required
  expect(validate(owners({ user: "nope", max_jobs: 1, budget: budget("a") }))).toBe(false);
  expect(validate(owners({ user: A, max_jobs: 2001, budget: budget("a") }))).toBe(false);
  expect(validate(owners({ user: A, max_jobs: 1, budget: budget("a"), extra: 1 }))).toBe(false);
  expect(validate(base({ owners: [], producer_commit: commit }))).toBe(false);
  expect(validate(base({ producer_commit: commit }))).toBe(false); // neither form
});
