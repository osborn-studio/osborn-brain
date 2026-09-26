import { expect, test } from "bun:test";
import Ajv from "ajv";
import itemsSchema from "../../config/reading-triage-items.schema.json" with { type: "json" };
import type { ReadingCandidate, ReadingPlan } from "../../src/local-console/reading-types.ts";
import {
  buildTriageItems,
  exportAllowed,
  type TriageSource,
} from "../../src/reading/triage-export.ts";

const candidate = (over: Partial<ReadingCandidate>): ReadingCandidate => ({
  entry_id: "e1",
  canonical_id: null,
  version_id: "ver_1",
  title: "标题",
  source_url: "https://example.test/a",
  artifact_id: null,
  raw_sha256: "a".repeat(64),
  body_sha256: "b".repeat(64),
  source_completeness: "complete",
  estimated_minutes: 5,
  estimate_is_lower_bound: false,
  matched_keywords: [],
  relevance_score: 1,
  semantic: {
    state: "applicable",
    conclusion: "read",
    question: "q",
    processing_revision: null,
    reasons: [],
    reasons_truncated: false,
    verifiability: null,
    novelty: null,
    corroboration: null,
  },
  rule_diagnostic: null,
  rank: 1,
  selected: true,
  exploration: false,
  disposition: "selected",
  reason: "",
  error_class: null,
  ...over,
});
const plan = (items: ReadingCandidate[]): ReadingPlan => ({
  plan_id: "plan_1",
  author: "system",
  input: {
    idempotency_key: "k",
    question: "AI 在券商",
    domain: "finance",
    minutes: 60,
    keywords: [],
  },
  created_at: 0,
  generated_at: "2026-09-20T00:00:00.000Z",
  timezone: "UTC",
  policy_version: "local-reading-v2",
  time_formula: "",
  scope: {
    inbox_limit: 100,
    unique_versions: items.length,
    max_source_bytes: 1,
    source_bytes_read: 1,
    max_selected: 12,
  },
  items,
  selected_minutes: 5,
  selected_count: 1,
  limitations: [],
});
const source = (over: Partial<TriageSource> = {}): TriageSource => ({
  text: "正文 ".repeat(10),
  source_key: "ima:inbox/a.html",
  access_allowed: true,
  external_processing: "allowlisted",
  policy: { sensitivity: "public", provider_policy: "cloud_allowed" },
  ...over,
});

test("exportAllowed follows the store's cloud-processing rules", () => {
  expect(exportAllowed(source())).toBe(true);
  expect(exportAllowed(source({ source_key: "pa:owner/item" }))).toBe("policy_not_cloud_allowed");
  expect(exportAllowed(source({ source_key: "pa-machine:u:i:r" }))).toBe(
    "policy_not_cloud_allowed",
  );
  expect(exportAllowed(source({ access_allowed: false }))).toBe("policy_restricted");
  expect(exportAllowed(source({ external_processing: "deny" }))).toBe(
    "rights_external_processing_denied",
  );
  expect(exportAllowed(source({ external_processing: null }))).toBe(true);
  // No explicit content policy means no authorization: unknown sources never leave.
  expect(exportAllowed(source({ policy: null }))).toBe("policy_unknown");
  expect(
    exportAllowed(
      source({ policy: { sensitivity: "internal", provider_policy: "cloud_allowed" } }),
    ),
  ).toBe("policy_not_cloud_allowed");
  expect(
    exportAllowed(source({ policy: { sensitivity: "public", provider_policy: "local_only" } })),
  ).toBe("policy_not_cloud_allowed");
});

test("buildTriageItems exports allowed items with truncated text and lists the rest as excluded without titles", () => {
  const items = [
    candidate({ entry_id: "e1", version_id: "ver_1", canonical_id: "cnt_A" }),
    candidate({
      entry_id: "e2",
      version_id: "ver_2",
      title: "机密",
      selected: false,
      disposition: "outside_budget",
    }),
    candidate({
      entry_id: "e3",
      version_id: "ver_3",
      title: "受限",
      selected: false,
      disposition: "unrelated",
    }),
    candidate({ entry_id: "e4", version_id: null, selected: false, disposition: "unavailable" }),
  ];
  const sources = new Map<string, TriageSource>([
    ["ver_1", source({ text: "x".repeat(30_000) })],
    ["ver_2", source({ source_key: "pa:owner/item" })],
    ["ver_3", source({ access_allowed: false })],
  ]);
  const doc = buildTriageItems({
    plan: plan(items),
    sources,
    generatedAt: "2026-09-26T00:00:00.000Z",
  });
  expect(doc.items.map((i) => i.item_id)).toEqual(["cnt_A"]);
  expect(doc.items[0]?.text).toHaveLength(24_000);
  expect(doc.items[0]?.local).toEqual({
    selected: true,
    disposition: "selected",
    semantic_conclusion: "read",
  });
  expect(doc.excluded).toEqual([
    { item_id: "sha256:ver_2", reason: "policy_not_cloud_allowed" },
    { item_id: "sha256:ver_3", reason: "policy_restricted" },
    { item_id: "e4", reason: "no_version" },
  ]);
  expect(JSON.stringify(doc)).not.toContain("机密");
  expect(JSON.stringify(doc)).not.toContain("受限");
  expect(new Ajv({ strict: true }).validate(itemsSchema, doc)).toBe(true);
  expect(JSON.stringify(doc)).toBe(
    JSON.stringify(
      buildTriageItems({ plan: plan(items), sources, generatedAt: "2026-09-26T00:00:00.000Z" }),
    ),
  );
});

test("a candidate without a verified plan body hash is excluded instead of exported with an empty hash", () => {
  const doc = buildTriageItems({
    plan: plan([candidate({ entry_id: "e1", version_id: "ver_1", body_sha256: null })]),
    sources: new Map([["ver_1", source({})]]),
    generatedAt: "2026-09-26T00:00:00.000Z",
  });
  expect(doc.items).toEqual([]);
  expect(doc.excluded).toEqual([{ item_id: "sha256:ver_1", reason: "no_body_hash" }]);
  expect(new Ajv({ strict: true }).validate(itemsSchema, doc)).toBe(true);
});

test("compareInputsFor keeps versionless candidates in the comparison population", async () => {
  const { compareInputsFor } = await import("../../src/reading/triage-store.ts");
  const view = {
    plan: plan([
      candidate({ entry_id: "e1", version_id: "ver_1", canonical_id: "cnt_A" }),
      candidate({
        entry_id: "e2",
        version_id: null,
        canonical_id: null,
        selected: false,
        disposition: "unavailable",
      }),
      candidate({
        entry_id: "e3",
        version_id: null,
        canonical_id: "cnt_C",
        selected: false,
        disposition: "unavailable",
      }),
    ]),
    feedback: [],
  } as unknown as Parameters<typeof compareInputsFor>[0];
  // Same ids as the export's `excluded` entries, so totals and unjudged counts agree.
  expect(compareInputsFor(view).items.map((i) => i.item_id)).toEqual(["cnt_A", "e2", "cnt_C"]);
});

test("an over-long source URL is exported as null so the document stays schema-valid", () => {
  const doc = buildTriageItems({
    plan: plan([
      candidate({
        entry_id: "e1",
        version_id: "ver_1",
        source_url: `https://example.test/${"a".repeat(5000)}`,
      }),
    ]),
    sources: new Map([["ver_1", source({})]]),
    generatedAt: "2026-09-26T00:00:00.000Z",
  });
  expect(doc.items[0]?.source_url).toBeNull();
  expect(new Ajv({ strict: true }).validate(itemsSchema, doc)).toBe(true);
});
