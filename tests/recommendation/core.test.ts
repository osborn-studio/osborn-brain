import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  deriveCStar,
  matchText,
  normalizeText,
  type RecommendationInput,
  recommend,
} from "../../src/recommendation/index.ts";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const asOf = "2026-09-24T00:00:00.000Z";
function input(): RecommendationInput {
  return {
    schema_version: "brain-recommendation-input/1",
    scope: "fixture-owner",
    as_of: asOf,
    budget_minutes: 60,
    include_completed: false,
    profile: {
      epoch: 1,
      revision: 1,
      personalization_enabled: true,
      questions: [],
      topics: [],
      blocked_sources: [],
    },
    presentation: {
      revision: 1,
      last_exploration_topic: null,
      completed_hashes: [],
      deferred: [],
      served: [],
    },
    candidates: [
      {
        canonical_id: "a",
        version_id: "v1",
        scope: "fixture-owner",
        source_id: "src",
        body: "人工智能工程",
        body_hash: hash("人工智能工程"),
        title: "资料",
        title_hash: hash("资料"),
        available_at: "2026-09-23T00:00:00.000Z",
        event_at: null,
        published_at: null,
        completeness: "complete",
        quality: null,
      },
    ],
  };
}
test("unknown content is not zero and external assertions cannot raise C*", () => {
  expect(deriveCStar(null, "x", "c")).toMatchObject({ level: "U" });
  const q = {
    body_hash: "x",
    context_hash: "c",
    dimensions: [
      { id: "explanatory_depth", value: 3, scope: "source", check_id: null },
      { id: "verifiability", value: 3, scope: "source", check_id: null },
      { id: "corroboration", value: 3, scope: "metadata", check_id: null },
    ],
    checks: [],
  };
  expect(deriveCStar(q, "x", "c")).toMatchObject({ level: "U", known: 1 });
});
test("frozen Unicode casefold and UTF8 evidence are source exact", () => {
  expect(normalizeText("Ｓｔｒａße e\u0301")).toBe("strasse é");
  const text = "😀 Ｓｔｒａße，人工智能";
  const hit = matchText(text, "STRASSE")[0];
  expect(hit).toBeDefined();
  expect(new TextDecoder().decode(new TextEncoder().encode(text).slice(hit!.start, hit!.end))).toBe(
    "Ｓｔｒａße",
  );
  expect(matchText("sail fair pair", "AI")).toEqual([]);
  expect(matchText("人工智能研究", "人工智能")).toHaveLength(1);
});
test("new core is deterministic, never uses silent behavior as negative", () => {
  const i = input();
  const first = recommend(i);
  expect(first.selected[0]?.p).toBe("U");
  expect(recommend(structuredClone(i))).toEqual(first);
  expect(i.profile.revision).toBe(1);
});
test("explicit goal outranks less, but blocked sources are excluded", () => {
  const i = input();
  i.profile.topics = [{ topic_id: "ai-engineering", value: "less" }];
  i.profile.questions = [
    {
      id: "q",
      keywords: ["人工智能"],
      topic_ids: [],
      created_at: "2026-09-23T00:00:00.000Z",
      expires_at: "2026-10-01T00:00:00.000Z",
      deadline: null,
      time_sensitive: false,
    },
  ];
  expect(recommend(i).selected[0]?.p).toBe("H");
  i.profile.blocked_sources = ["src"];
  expect(recommend(i).selected).toEqual([]);
});
test("all same-priority nonurgent buckets rotate without changing preference", () => {
  const i = input();
  i.candidates.push({
    ...i.candidates[0]!,
    canonical_id: "b",
    version_id: "v2",
    body: "人工智能新资料",
    body_hash: hash("人工智能新资料"),
  });
  i.profile.topics = [{ topic_id: "ai-engineering", value: "more" }];
  i.presentation.served = [
    { body_hash: i.candidates[0]!.body_hash, at: "2026-09-23T00:00:00.000Z" },
  ];
  const result = recommend(i);
  expect(result.selected.map((x) => x.canonical_id)).toEqual(["b", "a"]);
  expect(result.selected.map((x) => x.p)).toEqual(["M", "M"]);
});
test("completed duplicates do not return through another source and source blocks precede folding", () => {
  const i = input();
  i.candidates.push({ ...i.candidates[0]!, canonical_id: "b", source_id: "safe" });
  i.profile.blocked_sources = ["src"];
  expect(recommend(i).selected[0]?.canonical_id).toBe("b");
  i.presentation.completed_hashes = [i.candidates[0]!.body_hash];
  expect(recommend(i).selected).toEqual([]);
});
test("tampered body and future availability cannot enter a plan", () => {
  const i = input();
  i.candidates[0]!.body = "changed";
  expect(recommend(i).selected).toEqual([]);
  i.candidates[0]!.body_hash = hash("changed");
  i.candidates[0]!.available_at = "2027-01-01T00:00:00.000Z";
  expect(recommend(i).selected).toEqual([]);
});
test("rejects unknown profile fields and unsupported budgets", () => {
  const i = input();
  expect(() => recommend({ ...i, budget_minutes: 10 } as unknown as RecommendationInput)).toThrow();
  expect(() =>
    recommend({ ...i, profile: { ...i.profile, confidence: 1 } } as RecommendationInput),
  ).toThrow();
});

export { hash, input };
