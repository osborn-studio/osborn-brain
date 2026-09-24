import fixture from "./candidate-golden.json";
import { recommend as baseline, canonicalJson, sha256 } from "./core.ts";
import { manifest as parent, runGoldenFixtures as parentGolden } from "./manifest.ts";
import type { RankedItem, RecommendationInput } from "./types.ts";
export const POLICY_VERSION = "brain-recommendation/1.1.0";
const tie = (x: RankedItem) =>
  canonicalJson([
    x.priority,
    x.deadline,
    x.time,
    x.deadline === null && x.time === null ? x.served : null,
  ]);
/** Experimental presentation ordering only: no membership, deadline, budget or quality changes. */
export function recommend(input: RecommendationInput) {
  const { plan_hash: _old, ...plan } = baseline(input);
  const source = (x: RankedItem) =>
    input.candidates.find((c) => c.canonical_id === x.canonical_id && c.version_id === x.version_id)
      ?.source_id ?? "";
  const selected = [...plan.selected];
  for (let start = 0; start < selected.length; ) {
    const first = selected[start];
    if (!first) break;
    if (first.exploration) {
      start++;
      continue;
    }
    let end = start + 1;
    while (end < selected.length) {
      const next = selected[end];
      if (!next || next.exploration || tie(next) !== tie(first)) break;
      end++;
    }
    const pending = selected.slice(start, end);
    let previous: string | null = null;
    for (let pos = start; pos < end; pos++) {
      const different = pending.findIndex((x) => source(x) !== previous);
      const [item] = pending.splice(different < 0 ? 0 : different, 1);
      if (!item) throw new Error("invalid_tie_segment");
      selected[pos] = item;
      previous = source(item);
    }
    start = end;
  }
  const result = { ...plan, policy_version: POLICY_VERSION, selected };
  return { ...result, plan_hash: sha256(canonicalJson(result)) };
}
export const manifest = Object.freeze({
  ...parent,
  policy_version: POLICY_VERSION,
  parent_version: parent.policy_version,
  variant: "alternate-sources-within-exact-selected-ties/1",
  golden_fixture_digest: sha256(canonicalJson(fixture)),
});
export function runGoldenFixtures() {
  parentGolden();
  const result = recommend(fixture.input as RecommendationInput);
  if (
    canonicalJson(result.selected.map((x) => x.canonical_id)) !==
    canonicalJson(fixture.expected_order)
  )
    throw new Error("candidate_golden_failed");
  return {
    manifest,
    plan_hash: result.plan_hash,
    selected: result.selected.map((x) => ({ id: x.canonical_id, p: x.p, c: x.c })),
  };
}
