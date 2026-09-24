import { expect, test } from "bun:test";
import { recommend, runGoldenFixtures } from "../../src/recommendation/candidate.ts";
import fixture from "../../src/recommendation/candidate-golden.json";
import { recommend as baseline, sha256 } from "../../src/recommendation/core.ts";
import type { RecommendationInput } from "../../src/recommendation/types.ts";

test("candidate changes exact tied ordering but not membership, budget or input", () => {
  const input = structuredClone(fixture.input) as RecommendationInput,
    before = JSON.stringify(input);
  const old = baseline(input),
    next = recommend(input);
  expect(next.selected.map((x) => x.canonical_id)).toEqual(["a", "c", "b", "d"]);
  expect(next.selected.map((x) => x.body_hash).sort()).toEqual(
    old.selected.map((x) => x.body_hash).sort(),
  );
  expect(next.estimated_minutes).toBe(old.estimated_minutes);
  expect(JSON.stringify(input)).toBe(before);
  expect(next.plan_hash).not.toBe(old.plan_hash);
  expect(runGoldenFixtures().manifest.policy_version).toBe("brain-recommendation/1.1.0");
  input.presentation.served = [
    { body_hash: input.candidates[2]?.body_hash ?? "", at: input.as_of },
  ];
  expect(recommend(input).selected.map((x) => x.canonical_id)).toEqual(["a", "d", "b", "c"]);
});

test("candidate preserves 100-item selection and fixed exploration positions", () => {
  const input = structuredClone(fixture.input) as RecommendationInput;
  const seed = input.candidates[0];
  if (!seed) throw new Error("missing fixture");
  input.candidates = Array.from({ length: 100 }, (_, i) => {
    const body = (i % 5 === 0 ? "知识系统" : "人工智能") + " 合成 " + i;
    return {
      ...seed,
      canonical_id: String(i),
      version_id: String(i),
      source_id: "source-" + (i % 4),
      body,
      body_hash: sha256(body),
    };
  });
  const a = baseline(input),
    b = recommend(input);
  expect(b.selected.map((x) => x.body_hash).sort()).toEqual(
    a.selected.map((x) => x.body_hash).sort(),
  );
  expect(b.estimated_minutes).toBe(a.estimated_minutes);
  for (const [i, item] of a.selected.entries())
    if (item.exploration) expect(b.selected[i]).toEqual(item);
  expect(recommend(input)).toEqual(b);
});
