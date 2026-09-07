import { createHash } from "node:crypto";

import type { CanonicalFixtureNote } from "../fixtures/canonical-fixtures.ts";

export const OSBORN_CANONICAL_TYPES = [
  "company",
  "daily",
  "decision",
  "evidence",
  "person",
  "source",
  "thesis",
  "verbatim",
] as const;

export type OsbornCanonicalType = (typeof OSBORN_CANONICAL_TYPES)[number];
export type GbrainPackPrimitive = "annotation" | "concept" | "entity" | "media" | "temporal";

export interface OsbornTypeMapping {
  readonly extractable: boolean;
  readonly expertRouting: boolean;
  readonly prefix: string;
  readonly primitive: GbrainPackPrimitive;
  readonly type: OsbornCanonicalType;
}

export const OSBORN_TYPE_MAPPINGS: readonly OsbornTypeMapping[] = [
  {
    extractable: true,
    expertRouting: false,
    prefix: "sources/",
    primitive: "media",
    type: "source",
  },
  {
    extractable: false,
    expertRouting: true,
    prefix: "people/",
    primitive: "entity",
    type: "person",
  },
  {
    extractable: false,
    expertRouting: true,
    prefix: "companies/",
    primitive: "entity",
    type: "company",
  },
  {
    extractable: true,
    expertRouting: false,
    prefix: "theses/",
    primitive: "concept",
    type: "thesis",
  },
  {
    extractable: false,
    expertRouting: false,
    prefix: "evidence/",
    primitive: "annotation",
    type: "evidence",
  },
  {
    extractable: false,
    expertRouting: false,
    prefix: "decisions/",
    primitive: "temporal",
    type: "decision",
  },
  {
    extractable: false,
    expertRouting: false,
    prefix: "verbatim/",
    primitive: "media",
    type: "verbatim",
  },
  {
    extractable: false,
    expertRouting: false,
    prefix: "daily/",
    primitive: "temporal",
    type: "daily",
  },
] as const;

export interface OsbornCorePackContract {
  readonly aliasCount: number;
  readonly canonicalTypes: readonly OsbornCanonicalType[];
  readonly extends: null;
  readonly frontmatterLinkCount: number;
  readonly gbrainMinVersion: "0.42.62.0";
  readonly linkTypeCount: number;
  readonly name: "osborn-core-v1";
  readonly pathPrefixes: readonly string[];
  readonly sha256: `sha256:${string}`;
  readonly version: "1.0.0";
  readonly warnings: readonly string[];
}

export interface GeneratedFixtureBackfillItem {
  readonly baselineContent: string;
  readonly expectedType: OsbornCanonicalType;
  readonly fixturePath: string;
  readonly generatedOnly: true;
  readonly sourcePath: string;
}

export class OsbornCorePackError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid osborn-core-v1 pack contract: ${issues.join("; ")}`);
    this.name = "OsbornCorePackError";
  }
}

interface PackPageType {
  aliases?: unknown;
  expert_routing?: unknown;
  extractable?: unknown;
  name?: unknown;
  path_prefixes?: unknown;
  primitive?: unknown;
}

interface PackLike {
  api_version?: unknown;
  borrow_from?: unknown;
  extends?: unknown;
  frontmatter_links?: unknown;
  gbrain_min_version?: unknown;
  link_types?: unknown;
  name?: unknown;
  page_types?: unknown;
  takes_kinds?: unknown;
  version?: unknown;
}

interface CanonicalSchemaLike {
  properties?: {
    type?: {
      enum?: unknown;
    };
  };
}

export function assertOsbornCorePackContract(
  candidate: unknown,
  canonicalSchema: unknown,
): OsbornCorePackContract {
  const issues: string[] = [];
  const pack = asRecord(candidate) as PackLike | null;
  const schema = asRecord(canonicalSchema) as CanonicalSchemaLike | null;
  if (!pack) throw new OsbornCorePackError(["pack must be an object"]);

  checkExact(pack.api_version, "gbrain-schema-pack-v1", "api_version", issues);
  checkExact(pack.name, "osborn-core-v1", "name", issues);
  checkExact(pack.version, "1.0.0", "version", issues);
  checkExact(pack.gbrain_min_version, "0.42.62.0", "gbrain_min_version", issues);
  if (pack.extends !== null) issues.push("extends must be null for the standalone taxonomy");
  if (!isEmptyArray(pack.borrow_from)) issues.push("borrow_from must be empty");
  if (!isEmptyArray(pack.link_types))
    issues.push("link_types must be empty until semantics are proven");
  if (!isEmptyArray(pack.frontmatter_links)) {
    issues.push("frontmatter_links must be empty until canonical IDs are mapped to slugs");
  }
  if (!sameStrings(pack.takes_kinds, ["fact", "take", "bet", "hunch"])) {
    issues.push("takes_kinds must retain the frozen gbrain four-kind contract");
  }

  const pageTypes = Array.isArray(pack.page_types) ? (pack.page_types as PackPageType[]) : [];
  if (pageTypes.length !== OSBORN_TYPE_MAPPINGS.length) {
    issues.push(`page_types must contain exactly ${OSBORN_TYPE_MAPPINGS.length} entries`);
  }
  for (const [index, mapping] of OSBORN_TYPE_MAPPINGS.entries()) {
    const pageType = pageTypes[index];
    if (!pageType) continue;
    checkExact(pageType.name, mapping.type, `page_types[${index}].name`, issues);
    checkExact(pageType.primitive, mapping.primitive, `page_types[${index}].primitive`, issues);
    checkExact(
      pageType.extractable,
      mapping.extractable,
      `page_types[${index}].extractable`,
      issues,
    );
    checkExact(
      pageType.expert_routing,
      mapping.expertRouting,
      `page_types[${index}].expert_routing`,
      issues,
    );
    if (!sameStrings(pageType.path_prefixes, [mapping.prefix])) {
      issues.push(`page_types[${index}].path_prefixes must equal ${mapping.prefix}`);
    }
    if (!isEmptyArray(pageType.aliases)) {
      issues.push(`page_types[${index}].aliases must be empty`);
    }
  }

  const canonicalTypes = pageTypes
    .map(({ name }) => name)
    .filter((name): name is OsbornCanonicalType =>
      OSBORN_CANONICAL_TYPES.includes(name as OsbornCanonicalType),
    )
    .toSorted();
  if (!sameStrings(canonicalTypes, OSBORN_CANONICAL_TYPES)) {
    issues.push("page_types must equal the eight OSBORN canonical types");
  }
  const schemaTypes = schema?.properties?.type?.enum;
  if (
    !sameStrings(
      Array.isArray(schemaTypes) ? [...schemaTypes].toSorted() : schemaTypes,
      OSBORN_CANONICAL_TYPES,
    )
  ) {
    issues.push("canonical-note schema type enum has drifted from the pack");
  }

  const prefixes = pageTypes.flatMap(({ path_prefixes }) =>
    Array.isArray(path_prefixes)
      ? path_prefixes.filter((value): value is string => typeof value === "string")
      : [],
  );
  for (const [index, prefix] of prefixes.entries()) {
    if (!prefix.endsWith("/") || prefix.startsWith("/") || prefix.includes("..")) {
      issues.push(`unsafe path prefix: ${prefix}`);
    }
    for (const other of prefixes.slice(index + 1)) {
      if (prefix === other || prefix.startsWith(other) || other.startsWith(prefix)) {
        issues.push(`overlapping path prefixes: ${prefix} and ${other}`);
      }
    }
  }

  if (issues.length > 0) throw new OsbornCorePackError(issues);
  const aliasCount = pageTypes.reduce(
    (count, pageType) => count + (Array.isArray(pageType.aliases) ? pageType.aliases.length : 0),
    0,
  );
  return {
    aliasCount,
    canonicalTypes,
    extends: null,
    frontmatterLinkCount: (pack.frontmatter_links as unknown[]).length,
    gbrainMinVersion: "0.42.62.0",
    linkTypeCount: (pack.link_types as unknown[]).length,
    name: "osborn-core-v1",
    pathPrefixes: prefixes,
    sha256: `sha256:${createHash("sha256").update(stableStringify(candidate)).digest("hex")}`,
    version: "1.0.0",
    warnings: [],
  };
}

export function planGeneratedFixtureBackfill(
  notes: readonly CanonicalFixtureNote[],
): GeneratedFixtureBackfillItem[] {
  const issues: string[] = [];
  const output = notes.map((note) => {
    if (
      note.path.startsWith("/") ||
      note.path.includes("\\") ||
      note.path.split("/").includes("..")
    ) {
      issues.push(`${note.path}: unsafe generated fixture path`);
    }
    const mapping = OSBORN_TYPE_MAPPINGS.find(({ type }) => type === note.frontmatter.type);
    if (!mapping) {
      issues.push(`${note.path}: unsupported canonical type ${note.frontmatter.type}`);
    }
    if (
      !note.body.includes("SYNTHETIC FIXTURE") ||
      note.frontmatter.provenance.some(({ source_url }) => !source_url.startsWith("fixture://"))
    ) {
      issues.push(`${note.path}: backfill input is not generated-only`);
    }

    return {
      baselineContent: removeFrontmatterType(note.path, note.content),
      expectedType: note.frontmatter.type,
      fixturePath: note.path,
      generatedOnly: true as const,
      sourcePath: `${mapping?.prefix ?? "invalid/"}${note.path}`,
    };
  });

  const paths = new Set<string>();
  for (const { sourcePath } of output) {
    if (paths.has(sourcePath)) issues.push(`duplicate backfill source path: ${sourcePath}`);
    paths.add(sourcePath);
  }
  if (issues.length > 0) throw new OsbornCorePackError(issues);
  return output.toSorted((left, right) => left.sourcePath.localeCompare(right.sourcePath));
}

function removeFrontmatterType(notePath: string, content: string): string {
  const closingIndex = content.indexOf("\n---\n", 4);
  if (!content.startsWith("---\n") || closingIndex === -1) {
    throw new OsbornCorePackError([`${notePath}: invalid fixture frontmatter`]);
  }
  const header = content.slice(4, closingIndex);
  const typeLines = header.split("\n").filter((line) => /^type\s*:/.test(line));
  if (typeLines.length !== 1) {
    throw new OsbornCorePackError([`${notePath}: expected exactly one top-level type field`]);
  }
  const baselineHeader = header
    .split("\n")
    .filter((line) => !/^type\s*:/.test(line))
    .join("\n");
  return `---\n${baselineHeader}${content.slice(closingIndex)}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function checkExact(actual: unknown, expected: unknown, field: string, issues: string[]): void {
  if (actual !== expected) issues.push(`${field} must equal ${String(expected)}`);
}

function isEmptyArray(value: unknown): value is [] {
  return Array.isArray(value) && value.length === 0;
}

function sameStrings(actual: unknown, expected: readonly string[]): boolean {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    actual.every((value, index) => value === expected[index])
  );
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .toSorted()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}
