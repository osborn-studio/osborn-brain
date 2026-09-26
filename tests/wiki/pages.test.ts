import { expect, test } from "bun:test";
import { extractCitations } from "../../src/wiki/citations.ts";
import { validateWikiFrontmatter } from "../../src/wiki/layout.ts";
import {
  capConfidence,
  ENTITY_SECTIONS,
  GENERATOR_VERSION,
  inputHash,
  PROMPT_VERSION,
  readPageState,
  renderEntityPage,
  renderThemePage,
  slugFor,
  THEME_SECTIONS,
} from "../../src/wiki/pages.ts";
import { companyId, sourceId } from "../fixtures/wiki-source-pack.ts";

const company = {
  entity_id: companyId(1),
  names_en: ["Synthetic Company 1, Inc."],
  names_zh: ["合成公司1"],
  aliases: [],
  home_market: "US" as const,
  lei: "5493001KJTIIGC8Y1R12",
  tickers: ["SYN1"],
  cohort: "synthetic",
};
const cite = (n: number, start: number, end: number, version = "1") => ({
  source_id: sourceId(n),
  source_version: version,
  start,
  end,
});
const assertions = [
  { section: "概况", text: "公司推出了 AI 助手。", citations: [cite(2, 5, 20), cite(1, 0, 10)] },
  { section: "证据", text: "营收同比增长 12%。", citations: [cite(1, 30, 60)] },
];

test("slugFor folds names to ascii and disambiguates collisions", () => {
  expect(slugFor(company, new Set())).toBe("synthetic-company-1-inc");
  expect(slugFor(company, new Set(["synthetic-company-1-inc"]))).toBe(
    "synthetic-company-1-inc-aaaaaaaa",
  );
  expect(slugFor({ ...company, names_en: ["合成"] }, new Set())).toBe("aaaaaaaa");
  expect(slugFor({ ...company, names_en: [`${"x".repeat(80)} corp`] }, new Set())).toBe(
    "x".repeat(60),
  );
  // Companies sharing a name and the first UUID characters still get distinct slugs.
  const twin = { ...company, entity_id: "aaaaaaaa-0000-4000-8000-000000000002" };
  const taken = new Set(["synthetic-company-1-inc", "synthetic-company-1-inc-aaaaaaaa"]);
  const slug = slugFor(twin, taken);
  expect(taken.has(slug)).toBe(false);
  expect(slug.startsWith("synthetic-company-1-inc-aaaaaaaa")).toBe(true);
  expect(slugFor({ ...twin, names_en: ["合成"] }, new Set(["aaaaaaaa"]))).not.toBe("aaaaaaaa");
});

test("inputHash is order-independent for sources and changes with any input", () => {
  const base = {
    kind: "entities" as const,
    key: companyId(1),
    sources: ["b@1", "a@2"],
    model: "m",
  };
  const hash = inputHash(base);
  expect(hash).toMatch(/^[0-9a-f]{64}$/);
  expect(inputHash({ ...base, sources: ["a@2", "b@1"] })).toBe(hash);
  expect(inputHash({ ...base, sources: ["a@3", "b@1"] })).not.toBe(hash);
  expect(inputHash({ ...base, model: "n" })).not.toBe(hash);
  expect(inputHash({ ...base, kind: "themes" })).not.toBe(hash);
  // Company metadata is part of the input: a new ticker or LEI regenerates the page.
  const withCompany = { ...base, subject: { lei: null, tickers: ["A"] } };
  expect(inputHash(withCompany)).not.toBe(hash);
  expect(inputHash({ ...withCompany, subject: { tickers: ["A"], lei: null } })).toBe(
    inputHash(withCompany),
  );
  expect(inputHash({ ...withCompany, subject: { lei: "X", tickers: ["A"] } })).not.toBe(
    inputHash(withCompany),
  );
});

test("capConfidence bounds the model's confidence by assertion count", () => {
  expect(capConfidence("high", 2)).toBe("low");
  expect(capConfidence("high", 3)).toBe("medium");
  expect(capConfidence("high", 6)).toBe("high");
  expect(capConfidence("low", 10)).toBe("low");
  expect(capConfidence("medium", 6)).toBe("medium");
});

test("renderEntityPage writes valid frontmatter, fixed sections and sorted citations", () => {
  const markdown = renderEntityPage({
    company,
    assertions,
    confidence: "high",
    generated_at: "2026-09-26T12:00:00.000Z",
    input_hash: "f".repeat(64),
  });
  const fm = validateWikiFrontmatter("entities", markdown);
  expect(fm.ok).toBe(true);
  if (!fm.ok) return;
  expect(fm.frontmatter).toMatchObject({
    entity_id: companyId(1),
    lei: "5493001KJTIIGC8Y1R12",
    tickers: ["SYN1"],
    sources: [`${sourceId(1)}@1`, `${sourceId(2)}@1`],
    confidence: "low",
    generated_by: GENERATOR_VERSION,
    generator_prompt: PROMPT_VERSION,
    input_hash: "f".repeat(64),
    last_lint_at: null,
  });
  expect(markdown).toContain("# Synthetic Company 1, Inc.（合成公司1）");
  for (const section of ENTITY_SECTIONS) expect(markdown).toContain(`\n## ${section}\n`);
  // Citations sorted by source id then start, each assertion on one line.
  expect(markdown).toContain(
    `公司推出了 AI 助手。^[source:${sourceId(1)}@1#0-10]^[source:${sourceId(2)}@1#5-20]\n`,
  );
  expect(extractCitations(markdown)).toHaveLength(3);
  expect(readPageState("entities", markdown)).toEqual({ input_hash: "f".repeat(64) });
  expect(readPageState("entities", "# no frontmatter")).toBeNull();
});

test("renderThemePage writes a theme page without lei or tickers", () => {
  const markdown = renderThemePage({
    page_id: "theme_financial_securities_ai",
    title: "金融证券 AI 应用",
    assertions: [{ section: "判断", text: "行业正在部署 AI。", citations: [cite(1, 0, 10)] }],
    confidence: "medium",
    generated_at: "2026-09-26T12:00:00.000Z",
    input_hash: "e".repeat(64),
  });
  const fm = validateWikiFrontmatter("themes", markdown);
  expect(fm.ok).toBe(true);
  if (!fm.ok) return;
  expect(fm.frontmatter.page_id).toBe("theme_financial_securities_ai");
  expect(fm.frontmatter).not.toHaveProperty("lei");
  for (const section of THEME_SECTIONS) expect(markdown).toContain(`\n## ${section}\n`);
});

test("rendering escapes text that could break out of a line or frontmatter", () => {
  const markdown = renderEntityPage({
    company: { ...company, names_en: ['Quote "Co" ---'] },
    assertions: [
      {
        section: "概况",
        text: "line one\nline two ^[source:x] trailing",
        citations: [cite(1, 0, 10)],
      },
    ],
    confidence: "low",
    generated_at: "2026-09-26T12:00:00.000Z",
    input_hash: "a".repeat(64),
  });
  expect(validateWikiFrontmatter("entities", markdown).ok).toBe(true);
  expect(markdown).not.toContain("line one\nline two");
  expect(extractCitations(markdown)).toHaveLength(1);
});
