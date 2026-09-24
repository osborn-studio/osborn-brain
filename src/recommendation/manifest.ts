import { canonicalJson, POLICY_VERSION, recommend, sha256 } from "./core.ts";
import golden from "./golden.json";
import schema from "./input.schema.json";
import taxonomy from "./taxonomy-v1.json";
import type { RecommendationInput } from "./types.ts";
import unicode from "./unicode-data.json";
export const manifest = Object.freeze({
  format: "brain-reading-policy/1",
  policy_version: POLICY_VERSION,
  schema_version: "brain-recommendation-input/1",
  retrieval_version: "pa-recent-available-100/1",
  unicode_version: unicode.unicode_version,
  taxonomy_version: taxonomy.version,
  input_schema_sha256: sha256(canonicalJson(schema)),
  taxonomy_sha256: sha256(canonicalJson(taxonomy)),
  unicode_sha256: sha256(canonicalJson(unicode)),
  golden_fixture_digest: sha256(canonicalJson(golden)),
});
export function runGoldenFixtures() {
  const result = recommend(golden.input as RecommendationInput);
  for (const [actual, expected] of [
    [result.selected.map((x) => x.canonical_id), golden.expected_order],
    [result.selected.map((x) => x.p), golden.expected_p],
    [result.selected.map((x) => x.c), golden.expected_c],
  ])
    if (canonicalJson(actual) !== canonicalJson(expected)) throw new Error("golden_fixture_failed");
  return {
    manifest,
    plan_hash: result.plan_hash,
    selected: result.selected.map((x) => ({ id: x.canonical_id, p: x.p, c: x.c })),
  };
}
