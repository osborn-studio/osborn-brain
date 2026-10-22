import { expect, test } from "bun:test";
import { hashBytes } from "../../src/capture/local-source.ts";
import {
  machineDigest,
  type PaSource,
  projectMachineAnalysis,
  validatePaSource,
} from "../../src/cloud-machine/projection.ts";
import type { ProviderEnvelope } from "../../src/local-console/provider.ts";
import type { ArticleReader } from "../../src/local-console/reader.ts";
import { SEMANTIC_DIMENSIONS } from "../../src/local-console/scoring.ts";

const id = "11111111-1111-4111-8111-111111111111",
  owner = "22222222-2222-4222-8222-222222222222";
const body = "Synthetic 原文\r\n😀 exact evidence.";
function fixture() {
  const source: PaSource = {
    job_id: id,
    user_id: owner,
    attempt: 1,
    bound: null,
    pins: {
      saved_id: id,
      item_id: id,
      revision_id: id,
      body_hash: hashBytes(body),
      capture_epoch: 1,
      workspace_id: null,
    },
    body,
    model: "deepseek-flash",
    recipe: "pa-brain-machine/1",
    job: {
      id,
      user_id: owner,
      state: "claimed",
      expires_at: "2099-01-01T00:00:00Z",
      revoked_at: null,
    },
  };
  const receipt: ProviderEnvelope = {
    schema_version: 1,
    operation: "score",
    run_id: "run_test",
    trace_id: "trc_test",
    input_hash: "a".repeat(64),
    provider: "deepseek-api",
    requested_model: "deepseek-flash",
    actual_models: ["deepseek-flash"],
    started_at: "2020-01-01T00:00:00.000Z",
    finished_at: "2020-01-01T00:00:01.000Z",
    status: "succeeded",
    output: {},
    usage: null,
    cost_usd: null,
    cost_basis: "unknown",
    error_class: null,
    raw_receipt_hash: "b".repeat(64),
  };
  const receipts = {
    score: receipt,
    curate: { ...receipt, operation: "curate" as const, raw_receipt_hash: "c".repeat(64) },
  };
  const view = {
    source_text: body,
    semantic_support: "unchecked",
    source_completeness: "unknown",
    summary: "Synthetic summary",
    topics: ["test"],
    next_actions: [],
    claims: [
      { claim: "Synthetic claim", quote: "😀 exact evidence.", epistemic_type: "source_claim" },
    ],
    semantic_score: {
      conclusion: "read",
      dimensions: SEMANTIC_DIMENSIONS.map((id) => ({
        id,
        value: 1,
        reason: "Synthetic reason",
        scope: { kind: "source" },
        evidence_quote: "😀 exact evidence.",
      })),
    },
    provenance: {
      processing_revision: `pa_${id}`,
      provider: "deepseek-api",
      requested_model: "deepseek-flash",
      scoring: { provider: "deepseek-api", requested_model: "deepseek-flash" },
    },
  } as unknown as ReturnType<ArticleReader["read"]>;
  return { source, view, receipts };
}
test("projection carries exact PA body spans, two actual receipt identities, no fabricated review or cost", () => {
  const { source, view, receipts } = fixture();
  expect(validatePaSource(source, owner)).toEqual(source);
  const result = projectMachineAnalysis(source, view, receipts, "a".repeat(40));
  expect(result.review_status).toBe("unreviewed");
  expect(result.semantic_support).toBe("unchecked");
  expect(result.cost_usd).toBeNull();
  expect(result.cost_basis).toBe("unknown");
  expect(result.dimensions.map((x) => x.id)).toEqual([...SEMANTIC_DIMENSIONS]);
  expect(result.claims[0]?.byte_start).toBe(Buffer.byteLength("Synthetic 原文\r\n"));
  expect(
    Buffer.from(body).subarray(result.claims[0]?.byte_start, result.claims[0]?.byte_end).toString(),
  ).toBe("😀 exact evidence.");
  expect(result.generated_at).toBe(receipts.curate.finished_at);
  expect(result.receipt_hashes).toEqual({ score: "b".repeat(64), curate: "c".repeat(64) });
  expect(machineDigest(result)).toBe(
    machineDigest(Object.fromEntries(Object.entries(result).reverse())),
  );
});
test("source identity, ownership, revocation, expiry and original bytes fail closed", () => {
  const { source } = fixture();
  for (const change of [
    () => ({ ...source, body: `${body}changed` }),
    () => ({ ...source, pins: { ...source.pins, capture_epoch: -1 } }),
    () => ({ ...source, job: { ...source.job, user_id: id } }),
    () => ({ ...source, job: { ...source.job, revoked_at: "2020-01-01T00:00:00Z" } }),
    () => ({ ...source, job: { ...source.job, expires_at: "2020-01-01T00:00:00Z" } }),
  ])
    expect(() => validatePaSource(change(), owner)).toThrow("invalid_pa_source");
});
test("projection rejects a different pipeline revision or provider, absent receipts and invented quotations", () => {
  const { source, view, receipts } = fixture();
  expect(() =>
    projectMachineAnalysis(source, { ...view, source_text: `${body}x` }, receipts, "a".repeat(40)),
  ).toThrow("source_conflict");
  expect(() =>
    projectMachineAnalysis(
      source,
      { ...view, provenance: { ...view.provenance, processing_revision: "other" } },
      receipts,
      "a".repeat(40),
    ),
  ).toThrow("source_conflict");
  expect(() =>
    projectMachineAnalysis(
      source,
      view,
      { ...receipts, score: { ...receipts.score, provider: "claude-cli" } },
      "a".repeat(40),
    ),
  ).toThrow("provider_evidence_unavailable");
  expect(() =>
    projectMachineAnalysis(
      source,
      view,
      { ...receipts, score: { ...receipts.score, raw_receipt_hash: null } },
      "a".repeat(40),
    ),
  ).toThrow("provider_evidence_unavailable");
  const firstClaim = view.claims[0];
  if (!firstClaim) throw new Error("missing fixture claim");
  firstClaim.quote = "not in the source";
  expect(() => projectMachineAnalysis(source, view, receipts, "a".repeat(40))).toThrow(
    "citation_invalid",
  );
});

test("reading digest survives the existing summary wire field with exact citation bytes", () => {
  const { source, view, receipts } = fixture();
  const summary =
    "证据与结论之间需要保留来源边界。\n\n### 内容摘要\n合成材料包含一项可以定位的原文证据。\n\n### 核心观点\n- 证据只能支持原文的判断。\n\n### 文章脉络\n提出问题 → 展示证据\n\n### 阅读收获\n引用可定位不代表判断已经得到外部验证。";
  const result = projectMachineAnalysis(source, { ...view, summary }, receipts, "a".repeat(40));
  expect(result.summary).toBe(summary);
  expect(result.model).toBe("deepseek-flash");
  expect(
    Buffer.from(source.body)
      .subarray(result.claims[0]?.byte_start, result.claims[0]?.byte_end)
      .toString(),
  ).toBe("😀 exact evidence.");
  expect(result.semantic_support).toBe("unchecked");
});

test("protocol 2 source binding: echoed user, attempt and the job's pinned bound are validated", () => {
  const { source } = fixture();
  const other = "33333333-3333-4333-8333-333333333333";
  // The echo and the job must both name the tenant this tick asked for.
  expect(validatePaSource(source, owner).user_id).toBe(owner);
  expect(() => validatePaSource({ ...source, user_id: other }, owner)).toThrow("invalid_pa_source");
  expect(() => validatePaSource(source, other)).toThrow("invalid_pa_source");
  expect(() => validatePaSource({ ...source, user_id: undefined }, owner)).toThrow(
    "invalid_pa_source",
  );
  for (const attempt of [0, -1, 1.5, 1001, "1", undefined])
    expect(() => validatePaSource({ ...source, attempt }, owner)).toThrow("invalid_pa_source");
  expect(validatePaSource({ ...source, attempt: 2 }, owner).attempt).toBe(2);
  // The pinned bound may sit on the job or at the top level; it is all or nothing.
  const bound = { micro_cny: 4131088, version: "366b3185e9b6b621" };
  expect(
    validatePaSource(
      {
        ...source,
        job: { ...source.job, bound_micro_cny: bound.micro_cny, bound_version: bound.version },
      },
      owner,
    ).bound,
  ).toEqual(bound);
  expect(
    validatePaSource(
      { ...source, bound_micro_cny: bound.micro_cny, bound_version: bound.version },
      owner,
    ).bound,
  ).toEqual(bound);
  expect(validatePaSource(source, owner).bound).toBeNull();
  for (const bad of [
    { bound_micro_cny: 5 },
    { bound_version: "v" },
    { bound_micro_cny: 0, bound_version: "v" },
    { bound_micro_cny: 1.5, bound_version: "v" },
    { bound_micro_cny: 5, bound_version: "has space" },
  ])
    expect(() => validatePaSource({ ...source, ...bad }, owner)).toThrow("invalid_pa_source");
});
