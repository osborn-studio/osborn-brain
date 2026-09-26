import { expect, test } from "bun:test";
import { validateWikiFrontmatter } from "../../../src/wiki/layout.ts";
import {
  acceptanceStats,
  parseReviewMarks,
  renderLintReport,
} from "../../../src/wiki/lint/report.ts";
import { sourceId } from "../../fixtures/wiki-source-pack.ts";

const suggestion = (n: number) => ({
  idempotency_key: String(n).repeat(64).slice(0, 64),
  question: "WL" as const,
  text: `建议 ${n}`,
  source_version_ids: [`${sourceId(9)}@2`, `${sourceId(1)}@1`],
  claim_references: [],
  change_reason: "WL:contradicts@0.90",
  dispute_scope: "wiki/entities/synthetic-company-1.md",
  status: "proposed" as const,
  confidence: 0.9,
  verdict: "contradicts" as const,
});

test("renders a queries page with findings, suggestions with review boxes, and stats", () => {
  const markdown = renderLintReport({
    date: "2026-09-26",
    generated_at: "2026-09-26T03:00:00.000Z",
    pack_hash: "b".repeat(64),
    findings: [
      {
        code: "broken_link",
        page: "wiki/entities/a.md",
        location: "nowhere",
        detail: "target not found in wiki/",
      },
      {
        code: "stale_page",
        page: "wiki/entities/a.md",
        location: null,
        detail: "2 newer source(s)",
      },
    ],
    pairs: 12,
    suggestions: [suggestion(1), suggestion(2)],
    stats: {
      pairs: 12,
      answered: 10,
      unanswered: 2,
      abstained: 1,
      below_threshold: 3,
      contradicts: 1,
      superseded: 1,
      consistent: 4,
      unrelated: 0,
      unknown_pair: 0,
      suggestions: 2,
      cost_micros: 1200,
      matched_cost_micros: 1200,
    },
    previous: { accepted: 3, false_positive: 1, pending: 2, conflicting: 0 },
  });
  const fm = validateWikiFrontmatter("queries", markdown);
  expect(fm.ok).toBe(true);
  if (!fm.ok) return;
  expect(fm.frontmatter).toMatchObject({
    page_id: "lint_2026-09-26",
    generated_by: "brain-wiki-lint/1.0",
    confidence: "low",
    sources: [`${sourceId(1)}@1`, `${sourceId(9)}@2`],
  });
  for (const section of ["检查结果", "修订建议", "统计"])
    expect(markdown).toContain(`\n## ${section}\n`);
  expect(markdown).toContain("`broken_link`");
  expect(markdown).toContain("wiki/entities/a.md");
  expect(markdown).toContain("- [ ] 接受 `111111111111`");
  expect(markdown).toContain("- [ ] 误报 `111111111111`");
  expect(markdown).toContain("建议 2");
  expect(markdown).toContain("75%");
  expect(markdown).toContain("25%");
  expect(markdown).not.toMatch(/\^\[source:/);
});

test("parses owner review marks and aggregates acceptance across previous reports", () => {
  const report = [
    "## 修订建议",
    "- [x] 接受 `aaaaaaaaaaaa`",
    "- [ ] 误报 `aaaaaaaaaaaa`",
    "- [ ] 接受 `bbbbbbbbbbbb`",
    "- [X] 误报 `bbbbbbbbbbbb`",
    "- [ ] 接受 `cccccccccccc`",
    "- [ ] 误报 `cccccccccccc`",
    "- [x] 接受 `dddddddddddd`",
    "- [x] 误报 `dddddddddddd`",
  ].join("\n");
  expect(parseReviewMarks(report)).toEqual({
    accepted: 1,
    false_positive: 1,
    pending: 1,
    conflicting: 1,
  });
  const stats = acceptanceStats([report, "- [x] 接受 `eeeeeeeeeeee`\n- [ ] 误报 `eeeeeeeeeeee`"]);
  expect(stats).toEqual({
    accepted: 2,
    false_positive: 1,
    pending: 1,
    conflicting: 1,
    acceptance_rate: 2 / 3,
    false_positive_rate: 1 / 3,
  });
  expect(acceptanceStats([])).toEqual({
    accepted: 0,
    false_positive: 0,
    pending: 0,
    conflicting: 0,
    acceptance_rate: null,
    false_positive_rate: null,
  });
});

test("review marks are counted per suggestion version, not per key", () => {
  const report = [
    "## 修订建议",
    "### 1. wiki/entities/a.md",
    "新版本（被取代）。",
    "- [ ] 接受 `aaaaaaaaaaaa`",
    "- [x] 误报 `aaaaaaaaaaaa`",
    "### 既往已复核（本期未再出现）",
    "### 已复核 · wiki/entities/a.md",
    "旧版本（相矛盾）。",
    "- [x] 接受 `aaaaaaaaaaaa`",
    "- [ ] 误报 `aaaaaaaaaaaa`",
  ].join("\n");
  expect(parseReviewMarks(report)).toEqual({
    accepted: 1,
    false_positive: 1,
    pending: 0,
    conflicting: 0,
  });
  const unreviewed = report.replace("- [x] 误报 `aaaaaaaaaaaa`", "- [ ] 误报 `aaaaaaaaaaaa`");
  expect(parseReviewMarks(unreviewed)).toEqual({
    accepted: 1,
    false_positive: 0,
    pending: 1,
    conflicting: 0,
  });
});
