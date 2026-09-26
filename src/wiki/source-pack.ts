/** Alpha wiki source pack: the only input the generator reads besides the vault. Validated
 * fail-closed (schema, content hashes, pack hash, public-only) before any page is planned.
 * Contract: config/alpha-wiki-source-pack.schema.json and the WP-B2 spec.
 */
import { createHash } from "node:crypto";
import Ajv from "ajv";
import packSchema from "../../config/alpha-wiki-source-pack.schema.json" with { type: "json" };

export type WikiGeneratorErrorCode =
  | "pack_schema"
  | "pack_integrity"
  | "pack_not_public"
  | "invalid_vault_root"
  | "wiki_root_conflict"
  | "wiki_write_conflict"
  | "wiki_missing"
  | "answers_schema"
  | "invalid_output_path";

export class WikiGeneratorError extends Error {
  constructor(
    readonly code: WikiGeneratorErrorCode,
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "WikiGeneratorError";
  }
}

export interface PackCompany {
  readonly entity_id: string;
  readonly names_en: readonly string[];
  readonly names_zh: readonly string[];
  readonly aliases: readonly string[];
  readonly home_market: "A" | "HK" | "US" | "other";
  readonly lei: string | null;
  readonly tickers: readonly string[];
  readonly cohort: string | null;
}

export interface PackSource {
  readonly id: string;
  readonly source_version: string;
  readonly source_type: string;
  readonly origin_type: string | null;
  readonly title: string;
  readonly url: string | null;
  readonly author: string | null;
  readonly published_at: string | null;
  readonly event_time: string | null;
  readonly available_at: string;
  readonly market: "A" | "HK" | "US" | "other" | null;
  readonly trust_level: "LOW" | "MEDIUM" | "HIGH";
  readonly entity_ids: readonly string[];
  readonly cluster_id: string | null;
  readonly cluster_first: boolean | null;
  readonly content_hash: string;
  readonly raw_text: string;
}

export interface SourcePack {
  readonly schema_name: "alpha-wiki-source-pack";
  readonly schema_version: "1.0";
  readonly generated_at: string;
  readonly producer_commit: string;
  readonly entity_table_version: string;
  readonly pack_hash: string;
  readonly companies: PackCompany[];
  readonly sources: PackSource[];
}

/** Source types whose content is the owner's own material, never wiki raw evidence. */
const NON_PUBLIC_SOURCE_TYPES = new Set(["NOTE", "MANUAL"]);
const NON_PUBLIC_ORIGINS = new Set(["s4_controlled_copy", "private_observation"]);

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Deterministic JSON: keys sorted recursively, no whitespace, strings as JSON.stringify emits them. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

/** sha256 of the canonical JSON of the pack without its own `pack_hash`. Alpha computes the same. */
export function computePackHash(pack: object): string {
  const { pack_hash: _omitted, ...rest } = pack as Record<string, unknown>;
  return sha256(canonicalJson(rest));
}

/** Epoch milliseconds of an ISO instant; fractions beyond milliseconds are truncated so every
 * precision the schema accepts parses the same way. NaN never occurs for schema-valid input. */
export function instantOf(text: string): number {
  return Date.parse(text.replace(/(\.\d{3})\d+/, "$1"));
}
/** Chronological order with the id as a deterministic tie-breaker. */
export function bySourceTime(a: PackSource, b: PackSource): number {
  return instantOf(a.available_at) - instantOf(b.available_at) || a.id.localeCompare(b.id);
}

const ajv = new Ajv({ strict: true, allErrors: false });
const validatePack = ajv.compile<SourcePack>(packSchema);

export interface LoadedSourcePack {
  readonly pack: SourcePack;
  company(entityId: string): PackCompany | null;
  source(id: string, version: string): PackSource | null;
  /** Sources bound to a company, sorted by `available_at` then `id`. */
  sourcesFor(entityId: string): PackSource[];
  text(id: string, version: string): string | null;
}

export function loadSourcePack(value: unknown): LoadedSourcePack {
  if (!validatePack(value)) {
    const first = validatePack.errors?.[0];
    throw new WikiGeneratorError(
      "pack_schema",
      first ? `${first.instancePath} ${first.message}` : undefined,
    );
  }
  const pack = value;
  if (computePackHash(pack) !== pack.pack_hash)
    throw new WikiGeneratorError("pack_integrity", "pack_hash mismatch");
  const companies = new Map<string, PackCompany>();
  for (const company of pack.companies) {
    if (companies.has(company.entity_id))
      throw new WikiGeneratorError("pack_integrity", "duplicate company");
    companies.set(company.entity_id, company);
  }
  const sources = new Map<string, PackSource>();
  const byCompany = new Map<string, PackSource[]>();
  for (const source of pack.sources) {
    if (NON_PUBLIC_SOURCE_TYPES.has(source.source_type))
      throw new WikiGeneratorError("pack_not_public", source.id);
    if (source.origin_type !== null && NON_PUBLIC_ORIGINS.has(source.origin_type))
      throw new WikiGeneratorError("pack_not_public", source.id);
    if (sha256(source.raw_text) !== source.content_hash)
      throw new WikiGeneratorError("pack_integrity", `content_hash ${source.id}`);
    const key = `${source.id}@${source.source_version}`;
    if (sources.has(key)) throw new WikiGeneratorError("pack_integrity", `duplicate ${key}`);
    sources.set(key, source);
    for (const entityId of source.entity_ids) {
      if (!companies.has(entityId))
        throw new WikiGeneratorError("pack_integrity", `unknown company ${entityId}`);
      const list = byCompany.get(entityId) ?? [];
      list.push(source);
      byCompany.set(entityId, list);
    }
  }
  for (const list of byCompany.values()) list.sort(bySourceTime);
  return {
    pack,
    company: (entityId) => companies.get(entityId) ?? null,
    source: (id, version) => sources.get(`${id}@${version}`) ?? null,
    sourcesFor: (entityId) => [...(byCompany.get(entityId) ?? [])],
    text: (id, version) => sources.get(`${id}@${version}`)?.raw_text ?? null,
  };
}
