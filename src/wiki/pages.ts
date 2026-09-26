/** Page keys, input hashes and Markdown rendering for generated wiki pages. Pure: no I/O, no
 * model. Frontmatter follows wiki-templates/SCHEMA.md plus the additive `input_hash` and
 * `generator_prompt` fields used for idempotency.
 */
import { createHash } from "node:crypto";
import { parseDocument, stringify } from "yaml";
import { type Citation, formatCitation } from "./citations.ts";
import { validateWikiFrontmatter, type WikiPageKind } from "./layout.ts";
import { canonicalJson, type PackCompany, WikiGeneratorError } from "./source-pack.ts";

export const GENERATOR_VERSION = "brain-wiki-generator/1.0";
export const PROMPT_VERSION = "brain-wiki-page-prompt/1.0";
export const ENTITY_SECTIONS = ["概况", "证据", "变更"] as const;
export const THEME_SECTIONS = ["判断", "证据"] as const;
export type Confidence = "high" | "medium" | "low";
export const CONFIDENCES: readonly Confidence[] = ["high", "medium", "low"];

export interface RenderedAssertion {
  readonly section: string;
  readonly text: string;
  readonly citations: readonly Citation[];
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** ASCII slug from the first English name; collisions and empty results fall back to ever
 * longer prefixes of the entity id, so distinct companies always get distinct slugs. */
export function slugFor(company: PackCompany, taken: ReadonlySet<string>): string {
  const id = company.entity_id.replace(/-/g, "");
  const folded = (company.names_en[0] ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  const candidates = folded === "" ? [] : [folded];
  for (let length = 8; length <= id.length; length += 4)
    candidates.push(folded === "" ? id.slice(0, length) : `${folded}-${id.slice(0, length)}`);
  const free = candidates.find((candidate) => !taken.has(candidate));
  if (free === undefined) throw new WikiGeneratorError("wiki_write_conflict", "slug");
  return free;
}

export interface InputHashInput {
  readonly kind: WikiPageKind;
  readonly key: string;
  /** `source_id@version` (or upstream page hashes for theme pages); order-independent. */
  readonly sources: readonly string[];
  readonly model: string;
  /** Deterministic metadata that shapes the page (company names, keys, tickers). */
  readonly subject?: unknown;
}

export function inputHash(input: InputHashInput): string {
  return sha256(
    canonicalJson({
      generator: GENERATOR_VERSION,
      prompt: PROMPT_VERSION,
      kind: input.kind,
      key: input.key,
      sources: [...new Set(input.sources)].sort(),
      model: input.model,
      subject: input.subject ?? null,
    }),
  );
}

const RANK: Record<Confidence, number> = { low: 0, medium: 1, high: 2 };
/** Fewer than 3 assertions can be at most low, fewer than 6 at most medium. */
export function capConfidence(reported: Confidence, assertionCount: number): Confidence {
  const cap: Confidence = assertionCount < 3 ? "low" : assertionCount < 6 ? "medium" : "high";
  return RANK[reported] <= RANK[cap] ? reported : cap;
}

const FAKE_CITATION = /\^\[source:[^\]]*\]/g;
/** One line, no citation look-alikes: the only citations on a page are the ones we minted. */
export function sanitizeAssertionText(text: string): string {
  return text.replace(FAKE_CITATION, "").replace(/\s+/g, " ").trim();
}

function citationsOf(assertion: RenderedAssertion): string {
  return [...assertion.citations]
    .sort((a, b) =>
      a.source_id < b.source_id
        ? -1
        : a.source_id > b.source_id
          ? 1
          : a.start - b.start || a.end - b.end || a.source_version.localeCompare(b.source_version),
    )
    .map(formatCitation)
    .join("");
}

function sourcesOf(assertions: readonly RenderedAssertion[]): string[] {
  return [
    ...new Set(
      assertions.flatMap((a) => a.citations.map((c) => `${c.source_id}@${c.source_version}`)),
    ),
  ].sort();
}

function body(sections: readonly string[], assertions: readonly RenderedAssertion[]): string {
  return sections
    .map((section) => {
      const lines = assertions
        .filter((a) => a.section === section)
        .map((a) => `${sanitizeAssertionText(a.text)}${citationsOf(a)}`)
        .filter((line) => !line.startsWith("^["));
      return `## ${section}\n${lines.length ? `\n${lines.join("\n\n")}\n` : ""}`;
    })
    .join("\n");
}

function frontmatter(fields: Record<string, unknown>): string {
  return `---\n${stringify(fields, { defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "PLAIN", lineWidth: 0 })}---\n`;
}

interface RenderBase {
  readonly assertions: readonly RenderedAssertion[];
  readonly confidence: Confidence;
  readonly generated_at: string;
  readonly input_hash: string;
}

export function renderEntityPage(input: RenderBase & { company: PackCompany }): string {
  const { company } = input;
  const zh = company.names_zh[0];
  const title = sanitizeAssertionText(
    `${company.names_en[0] ?? company.entity_id}${zh ? `（${zh}）` : ""}`,
  );
  return `${frontmatter({
    entity_id: company.entity_id,
    lei: company.lei,
    tickers: [...company.tickers],
    sources: sourcesOf(input.assertions),
    confidence: capConfidence(input.confidence, input.assertions.length),
    generated_by: GENERATOR_VERSION,
    generated_at: input.generated_at,
    last_lint_at: null,
    input_hash: input.input_hash,
    generator_prompt: PROMPT_VERSION,
  })}\n# ${title}\n\n${body(ENTITY_SECTIONS, input.assertions)}`;
}

export function renderThemePage(input: RenderBase & { page_id: string; title: string }): string {
  return `${frontmatter({
    page_id: input.page_id,
    sources: sourcesOf(input.assertions),
    confidence: capConfidence(input.confidence, input.assertions.length),
    generated_by: GENERATOR_VERSION,
    generated_at: input.generated_at,
    last_lint_at: null,
    input_hash: input.input_hash,
    generator_prompt: PROMPT_VERSION,
  })}\n# ${sanitizeAssertionText(input.title)}\n\n${body(THEME_SECTIONS, input.assertions)}`;
}

/** The `entity_id` of an existing company page, read without requiring the rest of the
 * frontmatter to be valid, so a damaged page is regenerated in place rather than duplicated. */
export function readEntityId(markdown: string): string | null {
  const text = markdown.replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) return null;
  const closing = text.indexOf("\n---\n", 4);
  if (closing === -1) return null;
  try {
    const parsed = parseDocument(text.slice(4, closing));
    if (parsed.errors.length > 0) return null;
    const value = parsed.toJS() as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const id = (value as Record<string, unknown>).entity_id;
    return typeof id === "string" && id !== "" ? id : null;
  } catch {
    return null;
  }
}

/** The idempotency state of an existing page, or null when it must be (re)generated. */
export function readPageState(kind: WikiPageKind, markdown: string): { input_hash: string } | null {
  const result = validateWikiFrontmatter(kind, markdown);
  if (!result.ok) return null;
  const hash = result.frontmatter.input_hash;
  return typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash) ? { input_hash: hash } : null;
}
