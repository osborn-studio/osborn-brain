import Ajv from "ajv";
import schema from "../../config/local-curation-artifact.schema.json" with { type: "json" };
import { hashBytes } from "../capture/local-source.ts";
import {
  CURATOR_RESULT_SCHEMA,
  type CuratorResult,
  sourceEvidence,
  stableJson,
  validateCuratorResult,
} from "./curation.ts";

export const CURATOR_REFERENCE_SCHEMA = schema.definitions.curator_reference;
/** Closed transport union: old literal quotes stay readable; v2 exclusively carries source refs. */
export const CURATOR_WIRE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: CURATOR_RESULT_SCHEMA.required,
  properties: {
    ...CURATOR_RESULT_SCHEMA.properties,
    schema_version: { enum: [1, 2] },
    claims: {
      anyOf: [CURATOR_RESULT_SCHEMA.properties.claims, CURATOR_REFERENCE_SCHEMA.properties.claims],
    },
  },
  oneOf: [CURATOR_RESULT_SCHEMA, CURATOR_REFERENCE_SCHEMA],
};

export const QUOTE_REFERENCE_LIMITS = Object.freeze({
  sourceBytes: 2 * 1024 * 1024,
  spanCodePoints: 2048,
  spans: 8192,
  claims: 512,
});
export interface QuoteSpan {
  readonly ref: string;
  readonly quote: string;
  readonly byte_start: number;
  readonly byte_end: number;
}
export interface QuoteCatalog {
  readonly algorithm: "source-lines-v1";
  readonly source_sha256: string;
  readonly catalog_sha256: string;
  readonly spans: readonly QuoteSpan[];
}
export interface QuoteResolution {
  readonly algorithm: "source-lines-v1";
  readonly source_sha256: string;
  readonly catalog_sha256: string;
  readonly claims: readonly {
    readonly claim_index: number;
    readonly quote_ref: string;
    readonly byte_start: number;
    readonly byte_end: number;
    readonly quote_sha256: string;
  }[];
}
export type CuratorReferenceResult = Omit<CuratorResult, "schema_version" | "claims"> & {
  schema_version: 2;
  claims: {
    claim: string;
    quote_ref: string;
    epistemic_type: CuratorResult["claims"][number]["epistemic_type"];
  }[];
};

const ajv = new Ajv({ strict: true, allErrors: true });
const checkReference = ajv.compile<CuratorReferenceResult>(CURATOR_REFERENCE_SCHEMA);
const checkResolution = ajv.compile<QuoteResolution>(schema.definitions.quote_resolution);
const hashPattern = /^[a-f0-9]{64}$/;

/** This is only a discriminator; every acceptance boundary validates the full closed schema. */
export function isReferenceResult(value: unknown): value is CuratorReferenceResult {
  return (
    value !== null &&
    typeof value === "object" &&
    "schema_version" in value &&
    value.schema_version === 2
  );
}
function catalogHash(value: Omit<QuoteCatalog, "catalog_sha256">): string {
  return hashBytes(stableJson(value));
}

/** Exact source slices, never a normalized rendering. Whitespace-only slices carry no evidence. */
export function buildQuoteCatalog(bytes: Uint8Array, sourceKey?: string): QuoteCatalog {
  if (bytes.byteLength > QUOTE_REFERENCE_LIMITS.sourceBytes) throw new Error("input_too_large");
  const evidence = sourceEvidence(bytes, sourceKey);
  const fullText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  let byteStart = Buffer.byteLength(fullText.slice(0, evidence.start));
  const spans: QuoteSpan[] = [];
  let chunk = "";
  let points = 0;
  const flush = () => {
    const byteEnd = byteStart + Buffer.byteLength(chunk);
    if (chunk.trim()) {
      if (spans.length >= QUOTE_REFERENCE_LIMITS.spans) throw new Error("input_too_large");
      spans.push({
        ref: `e${String(spans.length + 1).padStart(6, "0")}`,
        quote: chunk,
        byte_start: byteStart,
        byte_end: byteEnd,
      });
    }
    byteStart = byteEnd;
    chunk = "";
    points = 0;
  };
  for (const point of evidence.text) {
    chunk += point;
    points++;
    if (point === "\n" || points === QUOTE_REFERENCE_LIMITS.spanCodePoints) flush();
  }
  if (chunk) flush();
  const data = {
    algorithm: "source-lines-v1" as const,
    source_sha256: hashBytes(bytes),
    spans,
  };
  return { ...data, catalog_sha256: catalogHash(data) };
}

function validateCatalog(catalog: QuoteCatalog): void {
  if (
    stableJson(Object.keys(catalog).sort()) !==
      stableJson(["algorithm", "source_sha256", "catalog_sha256", "spans"].sort()) ||
    catalog.algorithm !== "source-lines-v1" ||
    !hashPattern.test(catalog.source_sha256) ||
    !hashPattern.test(catalog.catalog_sha256) ||
    !Array.isArray(catalog.spans) ||
    catalog.spans.length > QUOTE_REFERENCE_LIMITS.spans ||
    catalog.catalog_sha256 !==
      catalogHash({
        algorithm: catalog.algorithm,
        source_sha256: catalog.source_sha256,
        spans: catalog.spans,
      })
  )
    throw new Error("evidence_mismatch");
  let end = 0;
  for (const [index, span] of catalog.spans.entries()) {
    if (
      stableJson(Object.keys(span).sort()) !==
        stableJson(["ref", "quote", "byte_start", "byte_end"].sort()) ||
      span.ref !== `e${String(index + 1).padStart(6, "0")}` ||
      typeof span.quote !== "string" ||
      !span.quote.trim() ||
      !span.quote.isWellFormed() ||
      [...span.quote].length > QUOTE_REFERENCE_LIMITS.spanCodePoints ||
      !Number.isSafeInteger(span.byte_start) ||
      !Number.isSafeInteger(span.byte_end) ||
      span.byte_start < end ||
      span.byte_end > QUOTE_REFERENCE_LIMITS.sourceBytes ||
      span.byte_end - span.byte_start !== Buffer.byteLength(span.quote)
    )
      throw new Error("evidence_mismatch");
    end = span.byte_end;
  }
}

/** Resolve a model's selection; never fix a model-written quotation or mutate its receipt. */
export function resolveQuoteReferences(
  value: unknown,
  catalog: QuoteCatalog,
): { result: CuratorResult; resolution: QuoteResolution } {
  if (!checkReference(value)) throw new Error("invalid_schema");
  validateCatalog(catalog);
  if (value.source.content_hash !== catalog.source_sha256) throw new Error("source_changed");
  const byRef = new Map(catalog.spans.map((span) => [span.ref, span]));
  const claims: CuratorResult["claims"] = [];
  const resolutions: QuoteResolution["claims"][number][] = [];
  for (const [claim_index, claim] of value.claims.entries()) {
    const span = byRef.get(claim.quote_ref);
    if (!span) throw new Error("evidence_mismatch");
    claims.push({ claim: claim.claim, quote: span.quote, epistemic_type: claim.epistemic_type });
    resolutions.push({
      claim_index,
      quote_ref: claim.quote_ref,
      byte_start: span.byte_start,
      byte_end: span.byte_end,
      quote_sha256: hashBytes(span.quote),
    });
  }
  const result = validateCuratorResult({ ...structuredClone(value), schema_version: 1, claims });
  const resolution: QuoteResolution = {
    algorithm: catalog.algorithm,
    source_sha256: catalog.source_sha256,
    catalog_sha256: catalog.catalog_sha256,
    claims: resolutions,
  };
  validateResolvedReferences(value, result, resolution);
  return { result, resolution };
}

/** Structural binding only; artifact build/read must independently rebuild from frozen bytes. */
export function validateResolvedReferences(
  wire: unknown,
  result: unknown,
  resolution: unknown,
): void {
  if (!checkReference(wire) || !checkResolution(resolution)) throw new Error("invalid_schema");
  const canonical = validateCuratorResult(result);
  if (
    wire.source.content_hash !== resolution.source_sha256 ||
    canonical.source.content_hash !== resolution.source_sha256 ||
    wire.claims.length !== canonical.claims.length ||
    wire.claims.length !== resolution.claims.length
  )
    throw new Error("evidence_mismatch");
  const expectedClaims: CuratorReferenceResult["claims"] = [];
  const seen = new Map<string, string>();
  for (const [index, claim] of canonical.claims.entries()) {
    const selected = wire.claims[index];
    const mapped = resolution.claims[index];
    if (
      !selected ||
      !mapped ||
      mapped.claim_index !== index ||
      mapped.quote_ref !== selected.quote_ref ||
      mapped.quote_sha256 !== hashBytes(claim.quote) ||
      mapped.byte_end - mapped.byte_start !== Buffer.byteLength(claim.quote)
    )
      throw new Error("evidence_mismatch");
    const binding = stableJson({
      byte_start: mapped.byte_start,
      byte_end: mapped.byte_end,
      quote: claim.quote,
    });
    if (seen.has(mapped.quote_ref) && seen.get(mapped.quote_ref) !== binding)
      throw new Error("evidence_mismatch");
    seen.set(mapped.quote_ref, binding);
    expectedClaims.push({
      claim: claim.claim,
      quote_ref: mapped.quote_ref,
      epistemic_type: claim.epistemic_type,
    });
  }
  if (stableJson({ ...canonical, schema_version: 2, claims: expectedClaims }) !== stableJson(wire))
    throw new Error("evidence_mismatch");
}
