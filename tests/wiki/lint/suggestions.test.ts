import { expect, test } from "bun:test";
import Ajv from "ajv";
import queueSchema from "../../../config/wiki-revision-queue.schema.json" with { type: "json" };
import type { WlPair } from "../../../src/wiki/lint/pairs.ts";
import {
  buildSuggestions,
  loadWlAnswers,
  queueDocument,
  type WlAnswer,
} from "../../../src/wiki/lint/suggestions.ts";
import { WikiGeneratorError } from "../../../src/wiki/source-pack.ts";
import { companyId, sourceId } from "../../fixtures/wiki-source-pack.ts";

const pair = (n: number, over: Partial<WlPair> = {}): WlPair => ({
  pair_id: String(n).repeat(64).slice(0, 64),
  page: "wiki/entities/synthetic-company-1.md",
  entity_id: companyId(1),
  assertion_index: n,
  assertion_text: `断言 ${n}。`,
  cited_snippets: [
    {
      source_id: sourceId(1),
      source_version: "1",
      start: 22,
      end: 58,
      text: "launched an AI assistant for brokers",
    },
  ],
  candidate: {
    source_id: sourceId(9),
    source_version: "2",
    title: "Fresh filing",
    available_at: "2026-09-23T00:00:00.000Z",
    text: "Fresh filing text.",
  },
  ...over,
});
const answer = (n: number, over: Partial<WlAnswer> = {}): WlAnswer => ({
  pair_id: String(n).repeat(64).slice(0, 64),
  selected: "contradicts",
  confidence: 0.9,
  distribution: { contradicts: 0.9, superseded: 0.05, consistent: 0.03, unrelated: 0.02 },
  abstained: false,
  backend_model: "jev-1.13.0",
  cost_micros: 120,
  ...over,
});
const doc = (answers: WlAnswer[]) => ({
  schema_name: "alpha-wiki-wl-answers" as const,
  schema_version: "1.0" as const,
  generated_at: "2026-09-26T01:00:00.000Z",
  pairs_hash: "a".repeat(64),
  question_version: "wl/1.0",
  answers,
});

test("loadWlAnswers validates the answers document", () => {
  expect(loadWlAnswers(doc([answer(1)])).answers).toHaveLength(1);
  expect(() => loadWlAnswers({ ...doc([answer(1)]), extra: 1 })).toThrow(WikiGeneratorError);
  expect(() => loadWlAnswers(doc([{ ...answer(1), selected: "maybe" as never }]))).toThrow(
    /answers_schema/,
  );
  expect(() => loadWlAnswers("nope")).toThrow(/answers_schema/);
});

test("only confident contradicts/superseded answers become suggestions; everything is counted", () => {
  const pairs = [pair(1), pair(2), pair(3), pair(4), pair(5), pair(6)];
  const answers = doc([
    answer(1),
    answer(2, { selected: "superseded", confidence: 0.6 }),
    answer(3, { selected: "contradicts", confidence: 0.59 }),
    answer(4, { selected: "consistent", confidence: 0.95 }),
    answer(5, { selected: null, confidence: null, distribution: {}, abstained: true }),
    answer(7, { selected: "contradicts" }),
  ]);
  const { suggestions, stats } = buildSuggestions(pairs, answers, { minConfidence: 0.6 });
  expect(suggestions.map((s) => s.verdict)).toEqual(["contradicts", "superseded"]);
  expect(stats).toEqual({
    pairs: 6,
    answered: 5,
    unanswered: 1,
    abstained: 1,
    below_threshold: 1,
    contradicts: 1,
    superseded: 1,
    consistent: 1,
    unrelated: 0,
    unknown_pair: 1,
    suggestions: 2,
    // Every answer in the file was paid for, matched or not.
    cost_micros: 720,
    matched_cost_micros: 600,
  });
  const first = suggestions[0];
  expect(first).toMatchObject({
    idempotency_key: "1".repeat(64),
    question: "WL",
    dispute_scope: "wiki/entities/synthetic-company-1.md",
    status: "proposed",
    confidence: 0.9,
    verdict: "contradicts",
    source_version_ids: [`${sourceId(9)}@2`, `${sourceId(1)}@1`],
  });
  expect(first?.claim_references).toEqual([
    {
      kind: "source_span",
      source_id: sourceId(1),
      source_version: "1",
      start: 22,
      end: 58,
      quote: "launched an AI assistant for brokers",
    },
  ]);
  expect(first?.text).toContain("断言 1。");
  expect(first?.text).toContain("Fresh filing");
  expect(first?.text).toContain("矛盾");
  expect(suggestions[1]?.text).toContain("取代");
  const queue = queueDocument(suggestions, "2026-09-26T02:00:00.000Z");
  expect(new Ajv({ strict: true }).validate(queueSchema, queue)).toBe(true);
});

test("suggestion text stays within the queue schema limit for maximal inputs", () => {
  const huge = pair(9, {
    assertion_text: "断".repeat(2000),
    candidate: {
      source_id: sourceId(9),
      source_version: "2",
      title: "题".repeat(2000),
      available_at: "2026-09-23T00:00:00.000Z",
      text: "x",
    },
  });
  const { suggestions } = buildSuggestions([huge], doc([answer(9)]), { minConfidence: 0.6 });
  expect(suggestions).toHaveLength(1);
  expect(suggestions[0]?.text.length).toBeLessThanOrEqual(4000);
  expect(suggestions[0]?.text).toContain("…");
  expect(
    new Ajv({ strict: true }).validate(
      queueSchema,
      queueDocument(suggestions, "2026-09-26T02:00:00.000Z"),
    ),
  ).toBe(true);
});
