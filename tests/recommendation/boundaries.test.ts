import { expect, test } from "bun:test";
import { SEMANTIC_DIMENSIONS, validateSemanticScore } from "../../src/local-console/scoring.ts";
import {
  CONTENT_CONTEXT,
  deriveCStar,
  matchText,
  normalizeText,
  priority,
  recommend,
} from "../../src/recommendation/index.ts";
import { hash, input } from "./core.test.ts";

test("existing schema already rejects forged external values in both source and metadata scope", () => {
  for (const id of ["verifiability", "corroboration"])
    for (const scope of ["source", "metadata"]) {
      const dimensions = SEMANTIC_DIMENSIONS.map((d) => ({
        id: d,
        value: d === id ? 3 : null,
        reason: "fixture",
        metadata_basis: "fixture",
        scope: { kind: scope },
        ...(scope === "source" ? { evidence_quote: "原文" } : {}),
      }));
      expect(
        validateSemanticScore(
          { dimensions, conclusion: "unknown" },
          {
            source_text: "原文",
            question: "q",
            version_id: "v",
            skill_version: "s",
            prompt_version: "p",
            source_completeness: "partial",
          },
        ).ok,
      ).toBe(false);
    }
});
test("all 125 C* combinations preserve unknown precedence and discrete grade boundaries", () => {
  const counts = { H: 0, L: 0, U: 0 };
  for (const a of [null, 0, 1, 2, 3])
    for (const b of [null, 0, 1, 2, 3])
      for (const c of [null, 0, 1, 2, 3]) {
        const q = {
          body_hash: "h",
          context_hash: CONTENT_CONTEXT,
          dimensions: [
            { id: "verifiability", value: a, scope: "external_check", check_id: "x" },
            { id: "explanatory_depth", value: b, scope: "source", check_id: null },
            { id: "corroboration", value: c, scope: "external_check", check_id: "x" },
          ],
          checks: [
            {
              id: "x",
              body_hash: "h",
              valid_at: "2026-01-01T00:00:00.000Z",
              expires_at: "2027-01-01T00:00:00.000Z",
            },
          ],
        };
        const grade = deriveCStar(q, "h", CONTENT_CONTEXT, "2026-09-24T00:00:00.000Z");
        counts[grade.level]++;
        const known = [a, b, c].filter((x): x is number => x !== null);
        expect(grade.known).toBe(known.length);
        if (known.length < 2) expect(grade.level).toBe("U");
        else if (known.includes(0)) expect(grade.level).toBe("L");
      }
  expect(counts).toEqual({ H: 35, L: 77, U: 13 });
  expect(
    ["H", "L", "U"].flatMap((c) =>
      ["H", "M", "L", "U"].map((p) => priority(c as "H" | "L" | "U", p as "H" | "M" | "L" | "U")),
    ),
  ).toEqual([1, 2, 6, 4, 3, 5, 9, 8, 3, 5, 9, 7]);
});
test("future dates are missing, expired goal cannot keep H or deadline priority", () => {
  const i = input();
  i.profile.questions = [
    {
      id: "q",
      keywords: ["人工智能"],
      topic_ids: [],
      created_at: "2026-09-23T00:00:00.000Z",
      expires_at: i.as_of,
      deadline: "2026-09-23T12:00:00.000Z",
      time_sensitive: true,
    },
  ];
  i.candidates[0]!.published_at = "2027-01-01T00:00:00.000Z";
  const x = recommend(i).selected[0]!;
  expect(x.p).toBe("U");
  expect(x.deadline).toBeNull();
  expect(x.time).toBeNull();
});
test("wrong tenant IDs do not appear in diagnostics, and input cannot sneak historical scores into ranking", () => {
  const i = input();
  i.candidates[0]!.scope = "other";
  expect(() => recommend(i)).toThrow("scope_mismatch");
  const j = input();
  expect(() =>
    recommend({
      ...j,
      candidates: [{ ...j.candidates[0]!, conclusion: "read" }],
    } as unknown as typeof j),
  ).toThrow();
});
test("packing skips oversized articles and continues, estimates mark partial content", () => {
  const i = input();
  i.candidates[0]!.body = "中".repeat(25000);
  i.candidates[0]!.body_hash = hash(i.candidates[0]!.body);
  i.candidates.push({
    ...i.candidates[0]!,
    canonical_id: "b",
    version_id: "v2",
    body: "短文",
    body_hash: hash("短文"),
    completeness: "partial",
  });
  const out = recommend(i);
  expect(out.selected.map((x) => x.canonical_id)).toEqual(["b"]);
  expect(out.selected[0]!.estimate_is_lower_bound).toBe(true);
  expect(out.remainder[0]!.reason).toBe("LONG_READ");
});
test("hash folding chooses best matching title after scoring, not input order", () => {
  const i = input();
  i.profile.questions = [
    {
      id: "q",
      keywords: ["恢复"],
      topic_ids: [],
      created_at: "2026-09-23T00:00:00.000Z",
      expires_at: "2026-10-01T00:00:00.000Z",
      deadline: null,
      time_sensitive: false,
    },
  ];
  i.candidates.push({
    ...i.candidates[0]!,
    canonical_id: "z",
    version_id: "v2",
    title: "恢复",
    title_hash: hash("恢复"),
  });
  expect(recommend(i).selected[0]?.canonical_id).toBe("z");
  expect(recommend({ ...i, candidates: [...i.candidates].reverse() }).selected).toEqual(
    recommend(i).selected,
  );
});
test("composition, case expansion and supplementary text keep byte evidence", () => {
  expect(normalizeText("가")).toBe("가");
  expect(normalizeText("ﬃ")).toBe("ffi");
  const text = "😀e\u0301中文";
  const m = matchText(text, "é")[0]!;
  expect(m.quote).toBe("e\u0301");
  expect(m.start).toBe(4);
  expect(m.end).toBe(7);
  expect(() => normalizeText("\ud800")).toThrow();
});
test("exploration replaces only slot ten within budget and never relaxes C*=H", () => {
  const i = input();
  const base = i.candidates[0]!;
  i.candidates = Array.from({ length: 13 }, (_, n) => ({
    ...base,
    canonical_id: `c${String(n).padStart(2, "0")}`,
    version_id: `v${n}`,
    body: `人工智能正文${n}`,
    body_hash: hash(`人工智能正文${n}`),
  }));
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
  const last = i.candidates[12]!;
  last.body = "量子星系";
  last.body_hash = hash(last.body);
  last.quality = {
    body_hash: last.body_hash,
    context_hash: CONTENT_CONTEXT,
    dimensions: [
      { id: "verifiability", value: 3, scope: "external_check", check_id: "x" },
      { id: "explanatory_depth", value: 3, scope: "source", check_id: null },
    ],
    checks: [
      {
        id: "x",
        body_hash: last.body_hash,
        valid_at: "2026-01-01T00:00:00.000Z",
        expires_at: "2027-01-01T00:00:00.000Z",
      },
    ],
  };
  const out = recommend(i);
  expect(out.selected[9]?.canonical_id).toBe("c12");
  expect(out.selected[9]?.exploration).toBe(true);
  expect(out.selected).toHaveLength(12);
  expect(out.estimated_minutes).toBeLessThanOrEqual(60);
  last.quality = null;
  expect(recommend(i).selected.some((c) => c.exploration)).toBe(false);
});

test("audit regressions: byte caps, canonical versions, and non-Latin estimates", () => {
  const tooBig = input();
  tooBig.candidates[0]!.body = "😀".repeat(600000);
  expect(() => recommend(tooBig)).toThrow("snapshot_byte_limit");
  const korean = input();
  korean.candidates[0]!.body = "가".repeat(60000);
  korean.candidates[0]!.body_hash = hash(korean.candidates[0]!.body);
  expect(recommend(korean).selected).toEqual([]);
  expect(recommend(korean).remainder[0]?.reason).toBe("LONG_READ");
  const versions = input();
  versions.candidates.push({
    ...versions.candidates[0]!,
    version_id: "v2",
    available_at: "2026-09-23T12:00:00.000Z",
    body: "修改正文",
    body_hash: hash("修改正文"),
  });
  expect(recommend(versions).selected.map((x) => x.version_id)).toEqual(["v2"]);
});

test("symbol payloads cannot masquerade as three minute reads and rejected matches are bounded", () => {
  const i = input();
  i.candidates[0]!.body = "1234567890,".repeat(20000);
  i.candidates[0]!.body_hash = hash(i.candidates[0]!.body);
  expect(recommend(i).selected).toEqual([]);
  const j = input();
  j.candidates[0]!.body = "aiai".repeat(3000) + " AI";
  j.candidates[0]!.body_hash = hash(j.candidates[0]!.body);
  const out = recommend(j);
  expect(out.selected[0]?.reasons).toContain("MATCH_SCAN_LIMIT");
  expect(out.selected[0]?.p).toBe("U");
});

test("identity tuples containing colons are not falsely treated as duplicates", () => {
  const i = input();
  i.candidates[0]!.canonical_id = "a:b";
  i.candidates[0]!.version_id = "c";
  i.candidates.push({
    ...i.candidates[0]!,
    canonical_id: "a",
    version_id: "b:c",
    body: "另一篇",
    body_hash: hash("另一篇"),
  });
  expect(recommend(i).selected).toHaveLength(2);
});
