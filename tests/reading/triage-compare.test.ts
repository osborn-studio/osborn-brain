import { expect, test } from "bun:test";
import { compareTriage, renderTriageMarkdown } from "../../src/reading/triage-compare.ts";

const answers = (items: Record<string, "read" | "skip" | "abstain">) => ({
  schema_name: "alpha-reading-triage-answers" as const,
  schema_version: "1.0" as const,
  generated_at: "2026-09-26T00:00:00.000Z",
  items_hash: "a".repeat(64),
  question_version: "triage/1.0",
  theses: [{ thesis_id: "t1", title: "T1" }],
  answers: Object.entries(items).map(([item_id, triage]) => ({
    item_id,
    triage,
    verdicts: [
      {
        thesis_id: "t1",
        relevant: triage === "read",
        counter: false,
        novel: triage === "read",
        p_relevant: triage === "read" ? 0.9 : 0.1,
        p_counter: 0.1,
        p_novel: 0.7,
      },
    ],
    backend_model: "jev-1.13.0",
    cost_micros: 10,
  })),
});
const label = (
  item_id: string,
  decision: "worth_reading" | "defer" | "not_relevant",
  stage: "before_reading" | "after_reading",
) => ({ item_id, decision, stage });

test("compares local selection, Jev triage and owner labels with denominators per stage", () => {
  const items = [
    { item_id: "a", selected: true },
    { item_id: "b", selected: true },
    { item_id: "c", selected: false },
    { item_id: "d", selected: false },
    { item_id: "e", selected: false },
  ];
  const excluded = [{ item_id: "x", reason: "policy_not_cloud_allowed" as const }];
  const report = compareTriage({
    items,
    excluded,
    answers: answers({ a: "read", b: "skip", c: "read", d: "abstain" }),
    labels: [
      label("a", "worth_reading", "before_reading"),
      label("c", "worth_reading", "before_reading"),
      label("b", "not_relevant", "before_reading"),
      label("d", "defer", "before_reading"),
      label("a", "worth_reading", "after_reading"),
      label("e", "worth_reading", "after_reading"),
    ],
  });
  expect(report.totals).toEqual({ items: 5, excluded: 1, judged: 4, unjudged: 1, abstained: 1 });
  const pre = report.stages.find((s) => s.stage === "pre_read");
  if (!pre) throw new Error("missing pre_read");
  expect(pre.labelled).toBe(4);
  expect(pre.sets).toEqual({ local_selected: 2, jev_read: 2, owner_worth: 2 });
  expect(pre.overlap).toEqual({ local_and_owner: 1, jev_and_owner: 2, local_and_jev: 1 });
  expect(pre.missed).toEqual({ local: { k: 1, n: 2, rate: 0.5 }, jev: { k: 0, n: 2, rate: 0 } });
  // False selection only counts labelled items (b is labelled not_relevant; a is worth).
  expect(pre.false_selection).toEqual({
    local: { k: 1, n: 2, rate: 0.5 },
    jev: { k: 0, n: 2, rate: 0 },
  });
  const post = report.stages.find((s) => s.stage === "post_read");
  if (!post) throw new Error("missing post_read");
  // e is worth reading after the fact but was neither selected nor judged (unjudged, not a Jev miss it could avoid).
  expect(post.missed.local).toEqual({ k: 1, n: 2, rate: 0.5 });
  expect(post.missed.jev).toEqual({ k: 1, n: 2, rate: 0.5 });
  expect(post.unjudged_worth).toBe(1);
  const md = renderTriageMarkdown(report);
  expect(md).toContain("## 读前");
  expect(md).toContain("## 读后");
  expect(md).toContain("1/2");
  expect(md).toContain("策略排除：1");
});

test("empty stages report zero denominators without dividing by zero", () => {
  const report = compareTriage({
    items: [{ item_id: "a", selected: true }],
    excluded: [],
    answers: answers({}),
    labels: [],
  });
  const pre = report.stages.find((s) => s.stage === "pre_read");
  if (!pre) throw new Error("missing");
  expect(pre.missed.local).toEqual({ k: 0, n: 0, rate: null });
  expect(report.totals.unjudged).toBe(1);
  expect(renderTriageMarkdown(report)).toContain("0/0");
});
