import { expect, test } from "bun:test";
import {
  buildSemanticPrompt,
  SEMANTIC_DIMENSIONS,
  validateSemanticScore,
} from "../../src/local-console/scoring.ts";
import {
  articleBody,
  SOURCE_QUALITY_PROMPT_VERSION,
} from "../../src/local-console/source-quality.ts";

const template =
  "<!-- ↓ 以下为 OSBORN literature note 模板。由 Phase 11 自动追加。\n注释 -->\n## TL;DR\n(待蒸馏)\n<!-- ↑ literature note 模板结束 -->";
const entities =
  "<!-- BATCH-20-ENTITIES-START -->\n## 相关实体\n自动附录\n<!-- BATCH-20-ENTITIES-END -->";
test("excludes only recognized appended blocks while preserving Unicode and CRLF source prefix", () => {
  const prefix = "😀 正文。\r\n\r\n";
  const full = `${prefix + template.replaceAll("\n", "\r\n")}\r\n${entities}\n`;
  expect(articleBody(full)).toBe(prefix);
  expect(full).toContain("待蒸馏");
  expect(articleBody(prefix + entities)).toBe(prefix);
  expect(articleBody(prefix + template)).toBe(prefix);
});
test("ordinary headings, fenced examples, malformed and non-tail blocks cannot silently truncate body", () => {
  const normal = "正文\n## TL;DR\n作者总结\n";
  expect(articleBody(normal)).toBe(normal);
  for (const fence of ["```", "~~~~"]) {
    const example = `${normal}${fence}\n${template}\n${fence}\n`;
    expect(articleBody(example)).toBe(example);
  }
  expect(() => articleBody(`${normal + template}\n后续真实正文`)).toThrow("invalid_source");
  expect(() => articleBody(`${normal}<!-- BATCH-20-ENTITIES-START -->\n未闭合`)).toThrow(
    "invalid_source",
  );
  expect(() => articleBody(template)).toThrow("invalid_source");
});
test("new recipe rejects numeric freshness without trusted date; historical results remain readable", () => {
  const input = {
    source_text: "![image-20260411144840220](x.png)\n",
    question: "test",
    version_id: "v",
    skill_version: "s",
    prompt_version: SOURCE_QUALITY_PROMPT_VERSION,
    source_completeness: "unknown" as const,
  };
  const result = {
    dimensions: SEMANTIC_DIMENSIONS.map((id) => ({
      id,
      value: null as number | null,
      reason: "Unknown",
      metadata_basis: "No trusted date",
      scope: { kind: "metadata" },
    })),
    conclusion: "unknown",
  };
  expect(validateSemanticScore(result, input).ok).toBe(true);
  const freshness = result.dimensions[3];
  if (!freshness) throw new Error("fixture");
  freshness.value = 2;
  expect(validateSemanticScore(result, input).ok).toBe(false);
  expect(
    validateSemanticScore(result, { ...input, prompt_version: "t04b-v6-score-source-refs" }).ok,
  ).toBe(true);
  expect(buildSemanticPrompt(input)).toContain("freshness must be null");
});

test("whitespace around generated markers cannot bypass projection", () => {
  expect(articleBody(`正文\n  ${entities.replaceAll("-->", "-->  ")}`)).toBe("正文\n");
});

test("a null freshness score cannot smuggle an image date as source evidence", () => {
  const output = {
    dimensions: SEMANTIC_DIMENSIONS.map((id) => ({
      id,
      value: null,
      reason: "Unknown",
      metadata_basis: "No trusted date",
      scope: { kind: "metadata" },
    })),
    conclusion: "unknown",
  };
  const freshness = output.dimensions[3];
  if (!freshness) throw new Error("fixture");
  Object.assign(freshness, { scope: { kind: "source" }, evidence_quote: "image-20260411" });
  expect(
    validateSemanticScore(output, {
      source_text: "image-20260411",
      question: "x",
      version_id: "v",
      skill_version: "s",
      prompt_version: SOURCE_QUALITY_PROMPT_VERSION,
      source_completeness: "unknown",
    }).ok,
  ).toBe(false);
});
