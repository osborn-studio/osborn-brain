import { expect, test } from "bun:test";
import Ajv from "ajv";
import artifactSchema from "../../config/local-curation-artifact.schema.json" with { type: "json" };
import { hashBytes } from "../../src/capture/local-source.ts";
import {
  locateQuotes,
  stableJson,
  validateCuratorResult,
} from "../../src/local-console/curation.ts";
import { imaSourceKey } from "../../src/local-console/ima-source.ts";
import {
  ClaudeCliProvider,
  normalizeProviderOutput,
  strictOutputValidator,
  validateProviderEnvelope,
} from "../../src/local-console/provider.ts";
import {
  buildQuoteCatalog,
  CURATOR_WIRE_SCHEMA,
  type CuratorReferenceResult,
  isReferenceResult,
  QUOTE_REFERENCE_LIMITS,
  type QuoteCatalog,
  resolveQuoteReferences,
  validateResolvedReferences,
} from "../../src/local-console/quote-references.ts";

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing_fixture");
  return value;
}
function wire(catalog: QuoteCatalog, refs = ["e000001"]): CuratorReferenceResult {
  return {
    schema_version: 2,
    skill_version: "0.8.0-osborn.2",
    source: {
      source_id: "1".repeat(64),
      content_hash: catalog.source_sha256,
      filename: `${catalog.source_sha256}.md`,
    },
    provider: "unknown",
    model: "unknown",
    kind: "article",
    summary: "Synthetic summary",
    relevance: "A synthetic test",
    claims: refs.map((quote_ref) => ({
      claim: "The source makes this assertion.",
      quote_ref,
      epistemic_type: "source_claim",
    })),
    topics: [],
    projects: [],
    entities: [],
    concept_candidates: [],
    next_actions: [],
    related_notes: [],
    review_queue: refs.length ? [] : ["No supporting evidence was selected."],
  };
}
function ima(body: string) {
  const text = `---\nsource: ima\nkb_id: synthetic-kb\nmedia_id: synthetic-article\nmedia_type: wechat\ntitle: Synthetic metadata\nsynced_at: "2026-09-08T01:00:00.000Z"\ncontent_format: markdown-from-html\nlead_paragraph: Never source evidence\n---\n${body}`;
  return {
    bytes: Buffer.from(text),
    sourceKey: imaSourceKey({ kbId: "synthetic-kb", mediaId: "synthetic-article" }),
  };
}

test("IMA references resolve exact NBSP, Markdown, Unicode and line endings without changing receipts", () => {
  const source = ima("\n把 **全网 AI\u00a0热点** 接进工作流。\r\n😀 下一行。\n");
  const before = Buffer.from(source.bytes);
  const catalog = buildQuoteCatalog(source.bytes, source.sourceKey);
  expect(catalog).toEqual(buildQuoteCatalog(source.bytes, source.sourceKey));
  expect(catalog.spans.map((span) => span.ref)).toEqual(["e000001", "e000002"]);
  expect(catalog.spans.map((span) => span.quote)).toEqual([
    "把 **全网 AI\u00a0热点** 接进工作流。\r\n",
    "😀 下一行。",
  ]);
  expect(stableJson(catalog)).not.toContain("Never source evidence");
  expect(catalog.source_sha256).toBe(hashBytes(source.bytes));
  for (const span of catalog.spans)
    expect(source.bytes.subarray(span.byte_start, span.byte_end).toString()).toBe(span.quote);
  const modelResult = wire(catalog, ["e000002", "e000001"]);
  const modelBytes = stableJson(modelResult);
  const resolved = resolveQuoteReferences(modelResult, catalog);
  expect(stableJson(modelResult)).toBe(modelBytes);
  expect(source.bytes).toEqual(before);
  expect(validateCuratorResult(resolved.result)).toBe(resolved.result);
  expect(resolved.result.claims.map((claim) => claim.quote)).toEqual([
    "😀 下一行。",
    "把 **全网 AI\u00a0热点** 接进工作流。\r\n",
  ]);
  const mappings = locateQuotes(
    source.bytes,
    resolved.result.claims.map((claim) => claim.quote),
    "fixture",
    source.sourceKey,
  );
  expect(mappings.every((mapping) => mapping.quote_status === "located")).toBe(true);
  for (const [index, mapping] of mappings.entries()) {
    const selected = required(resolved.resolution.claims[index]);
    expect(
      mapping.locations.some(
        (location) =>
          location.byte_start === selected.byte_start && location.byte_end === selected.byte_end,
      ),
    ).toBe(true);
  }
  expect(() =>
    validateResolvedReferences(modelResult, resolved.result, resolved.resolution),
  ).not.toThrow();
});

test("long source lines split only at Unicode code-point boundaries and preserve all bytes", () => {
  const text = `${"a".repeat(QUOTE_REFERENCE_LIMITS.spanCodePoints - 1)}😀尾\r\nNext\n`;
  const bytes = Buffer.from(text);
  const catalog = buildQuoteCatalog(bytes);
  expect(catalog.spans).toHaveLength(3);
  expect(required(catalog.spans[0]).quote.endsWith("😀")).toBe(true);
  expect(catalog.spans.map((span) => span.quote).join("")).toBe(text);
  expect(catalog.spans.every((span) => span.quote.isWellFormed())).toBe(true);
  for (const span of catalog.spans)
    expect(bytes.subarray(span.byte_start, span.byte_end).toString()).toBe(span.quote);
});

test("identical lines retain distinct references and exact selected locations", () => {
  const catalog = buildQuoteCatalog(Buffer.from("Same\nSame\n"));
  const resolved = resolveQuoteReferences(
    wire(catalog, ["e000002", "e000001", "e000002"]),
    catalog,
  );
  expect(resolved.result.claims.map((claim) => claim.quote)).toEqual([
    "Same\n",
    "Same\n",
    "Same\n",
  ]);
  expect(resolved.resolution.claims.map((claim) => claim.byte_start)).toEqual([5, 0, 5]);
});

test("unknown references and cross-source identity fail without partial claim acceptance", () => {
  const catalog = buildQuoteCatalog(Buffer.from("Known\n"));
  expect(() => resolveQuoteReferences(wire(catalog, ["e000001", "e000002"]), catalog)).toThrow(
    "evidence_mismatch",
  );
  const wrongSource = wire(catalog);
  wrongSource.source.content_hash = "a".repeat(64);
  expect(() => resolveQuoteReferences(wrongSource, catalog)).toThrow("source_changed");
  const noRefs = wire(catalog, []);
  expect(resolveQuoteReferences(noRefs, catalog).result.claims).toEqual([]);
  noRefs.review_queue = [];
  expect(() => resolveQuoteReferences(noRefs, catalog)).toThrow("invalid_schema");
});

test("literal quotations cannot masquerade as reference results or mix with reference fields", () => {
  const catalog = buildQuoteCatalog(Buffer.from("Known\n"));
  const ref = wire(catalog);
  const literal = resolveQuoteReferences(ref, catalog).result;
  expect(isReferenceResult(ref)).toBe(true);
  expect(isReferenceResult(literal)).toBe(false);
  for (const invalid of [
    { ...ref, schema_version: 1 },
    { ...literal, schema_version: 2 },
    { ...ref, claims: [{ ...required(ref.claims[0]), quote: "Known\n" }] },
    { ...ref, claims: [{ ...required(ref.claims[0]), quote_ref: "Known" }] },
  ])
    expect(() => resolveQuoteReferences(invalid, catalog)).toThrow("invalid_schema");
});

test("catalog hash and ordered source spans reject mutation before resolving", () => {
  const original = buildQuoteCatalog(Buffer.from("One\nTwo\n"));
  for (const change of ["quote", "offset", "ref", "order"] as const) {
    const changed = structuredClone(original) as {
      -readonly [K in keyof QuoteCatalog]: QuoteCatalog[K];
    };
    const spans = changed.spans.map((span) => ({ ...span }));
    if (change === "quote") required(spans[0]).quote = "Bad\n";
    if (change === "offset") required(spans[0]).byte_start++;
    if (change === "ref") required(spans[0]).ref = "e000002";
    if (change === "order") spans.reverse();
    changed.spans = spans;
    expect(() => resolveQuoteReferences(wire(original), changed)).toThrow("evidence_mismatch");
  }
});

test("resolution provenance rejects rewritten content, omitted claims and inconsistent repeated refs", () => {
  const catalog = buildQuoteCatalog(Buffer.from("Exact **AI\u00a0text**\n"));
  const ref = wire(catalog, ["e000001", "e000001"]);
  const original = resolveQuoteReferences(ref, catalog);
  for (const change of [
    "quote",
    "summary",
    "source",
    "missing_claim",
    "offset",
    "hash",
    "unknown_field",
  ] as const) {
    const { result, resolution } = structuredClone(original);
    const mutableClaims = resolution.claims.map((claim) => ({ ...claim }));
    if (change === "quote") required(result.claims[0]).quote = "Exact AI text\n";
    if (change === "summary") result.summary = "Different assertion";
    if (change === "source") result.source.content_hash = "a".repeat(64);
    if (change === "missing_claim") result.claims.pop();
    if (change === "offset") {
      required(mutableClaims[1]).byte_start++;
      required(mutableClaims[1]).byte_end++;
    }
    if (change === "hash") required(mutableClaims[0]).quote_sha256 = "a".repeat(64);
    const modified = {
      ...resolution,
      claims: mutableClaims,
      ...(change === "unknown_field" ? { extra: true } : {}),
    };
    expect(() => validateResolvedReferences(ref, result, modified)).toThrow();
  }
});

test("catalog limits fail explicitly instead of publishing a truncated evidence catalog", () => {
  expect(() => buildQuoteCatalog(Buffer.alloc(QUOTE_REFERENCE_LIMITS.sourceBytes + 1, 65))).toThrow(
    "input_too_large",
  );
  expect(() =>
    buildQuoteCatalog(Buffer.from("a\n".repeat(QUOTE_REFERENCE_LIMITS.spans + 1))),
  ).toThrow("input_too_large");
  expect(() => buildQuoteCatalog(Buffer.from([0xff]))).toThrow();
  const whitespace = buildQuoteCatalog(Buffer.from(" \r\n\t\n"));
  expect(whitespace.spans).toEqual([]);
});

test("provider closed-schema validation accepts both wire versions and rejects mixed versions", () => {
  const catalog = buildQuoteCatalog(Buffer.from("Known\n"));
  const ref = wire(catalog);
  const literal = resolveQuoteReferences(ref, catalog).result;
  const envelope = (output: unknown) => ({
    schema_version: 1,
    operation: "curate",
    run_id: "run_fixture",
    trace_id: "trc_fixture",
    input_hash: "a".repeat(64),
    provider: "claude-cli",
    requested_model: "fixture-model",
    actual_models: ["fixture-model"],
    started_at: "2026-09-08T01:00:00.000Z",
    finished_at: "2026-09-08T01:00:00.001Z",
    status: "succeeded",
    output,
    usage: null,
    cost_usd: 0,
    cost_basis: "reported",
    error_class: null,
    raw_receipt_hash: "b".repeat(64),
  });
  expect(validateProviderEnvelope(envelope(ref), CURATOR_WIRE_SCHEMA).output).toEqual(ref);
  expect(validateProviderEnvelope(envelope(literal), CURATOR_WIRE_SCHEMA).output).toEqual({
    ...literal,
  });
  expect(() =>
    validateProviderEnvelope(envelope({ ...ref, schema_version: 1 }), CURATOR_WIRE_SCHEMA),
  ).toThrow();
  expect(() =>
    validateProviderEnvelope(envelope({ ...literal, schema_version: 2 }), CURATOR_WIRE_SCHEMA),
  ).toThrow();
  expect(() => new Ajv({ strict: true, allErrors: true }).compile(artifactSchema)).not.toThrow();
  expect(
    () =>
      new ClaudeCliProvider({
        cwd: "/fixture/controlled",
        sourceRoots: ["/fixture/sources"],
        vaultRoots: [],
        outputSchemas: {
          score: CURATOR_WIRE_SCHEMA,
          curate: CURATOR_WIRE_SCHEMA,
          synthesize: CURATOR_WIRE_SCHEMA,
        },
      }),
  ).not.toThrow();
});

test("production regression: model notes and a mistyped filename hash are normalized; evidence stays strict", () => {
  const catalog = buildQuoteCatalog(
    new TextEncoder().encode("First evidence line.\nSecond evidence line.\n"),
  );
  const validate = strictOutputValidator(CURATOR_WIRE_SCHEMA);
  // 2026-09-28: DeepSeek added top-level notes and re-typed the 64-hex hash as 80 hex characters.
  const noisy = {
    ...wire(catalog),
    evidence_gaps: ["note"],
    provider_note: "note",
    source: { ...wire(catalog).source, filename: `${"f".repeat(80)}.md` },
  };
  expect(validate(noisy)).toBe(false);
  const normalized = normalizeProviderOutput(CURATOR_WIRE_SCHEMA, noisy);
  expect(validate(normalized)).toBe(true);
  expect(stableJson(normalized)).toBe(stableJson(wire(catalog)));
  expect(resolveQuoteReferences(normalized, catalog).result.claims[0]?.quote).toBe(
    "First evidence line.\n",
  );
  // Claims are a composite subschema: an unexpected key there is still rejected.
  const claimNote = { ...wire(catalog), claims: [{ ...wire(catalog).claims[0], quote_note: "x" }] };
  expect(validate(normalizeProviderOutput(CURATOR_WIRE_SCHEMA, claimNote))).toBe(false);
  // The content hash is never repaired: a wrong one still fails source binding.
  const otherHash = {
    ...wire(catalog),
    source: { ...wire(catalog).source, content_hash: "0".repeat(64) },
  };
  expect(() =>
    resolveQuoteReferences(normalizeProviderOutput(CURATOR_WIRE_SCHEMA, otherHash), catalog),
  ).toThrow("source_changed");
});
