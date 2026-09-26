/** Brain-owned Obsidian `wiki/` layer: layout constants, idempotent scaffold and
 * page frontmatter validation. Never overwrites, never touches paths outside `wiki/`.
 * Contract: wiki-templates/SCHEMA.md and docs/superpowers/specs/2026-09-25-wiki-layer-design.md.
 */
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import { parseDocument } from "yaml";

export const WIKI_LAYER_VERSION = "brain-wiki-layer/1.0";
export const WIKI_DIRECTORIES = [
  "entities",
  "themes",
  "concepts",
  "comparisons",
  "queries",
] as const;
export const WIKI_ROOT_FILES = ["SCHEMA.md", "index.md", "log.md"] as const;
export type WikiPageKind = (typeof WIKI_DIRECTORIES)[number];

const TEMPLATE_ROOT = path.resolve(import.meta.dir, "../../wiki-templates");
export function templatePath(name: string): string {
  return path.join(TEMPLATE_ROOT, name);
}

export class WikiLayerError extends Error {
  constructor(readonly code: "invalid_vault_root" | "wiki_root_conflict") {
    super(code);
  }
}

export interface WikiInitResult {
  readonly wiki_root: string;
  readonly created: string[];
  readonly existing: string[];
}

function requireVaultRoot(vaultRoot: string): string {
  if (!path.isAbsolute(vaultRoot)) throw new WikiLayerError("invalid_vault_root");
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(vaultRoot);
  } catch {
    throw new WikiLayerError("invalid_vault_root");
  }
  // Symlinked roots are refused: the owned area must be exactly the path given.
  if (!stat.isDirectory() || realpathSync(vaultRoot) !== path.resolve(vaultRoot))
    throw new WikiLayerError("invalid_vault_root");
  return path.resolve(vaultRoot);
}

export function initWikiLayer(options: { vaultRoot: string; now?: () => string }): WikiInitResult {
  const vaultRoot = requireVaultRoot(options.vaultRoot);
  const now = options.now ?? (() => new Date().toISOString());
  const wikiRoot = path.join(vaultRoot, "wiki");
  const created: string[] = [];
  const existing: string[] = [];
  const relative = (target: string) => path.relative(vaultRoot, target).split(path.sep).join("/");

  if (existsSync(wikiRoot)) {
    const stat = lstatSync(wikiRoot);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new WikiLayerError("wiki_root_conflict");
    existing.push(relative(wikiRoot));
  } else {
    mkdirSync(wikiRoot, { mode: 0o755 });
    created.push(relative(wikiRoot));
  }
  for (const dir of WIKI_DIRECTORIES) {
    const target = path.join(wikiRoot, dir);
    if (existsSync(target)) {
      if (!lstatSync(target).isDirectory()) throw new WikiLayerError("wiki_root_conflict");
      existing.push(relative(target));
    } else {
      mkdirSync(target, { mode: 0o755 });
      created.push(relative(target));
    }
  }
  for (const file of WIKI_ROOT_FILES) {
    const target = path.join(wikiRoot, file);
    if (existsSync(target)) {
      existing.push(relative(target));
      continue;
    }
    copyFileSync(templatePath(file), target);
    if (file === "log.md")
      appendFileSync(target, `- ${now()} init wiki layer (${WIKI_LAYER_VERSION})\n`);
    created.push(relative(target));
  }
  created.sort();
  existing.sort();
  return { wiki_root: wikiRoot, created, existing };
}

const CONFIDENCE = new Set(["high", "medium", "low"]);
const SOURCE_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}@[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

export type WikiFrontmatterResult =
  | { ok: true; frontmatter: Record<string, unknown> }
  | { ok: false; errors: string[] };

/** Validates only the YAML block; the body is never inspected or echoed. */
export function validateWikiFrontmatter(
  kind: WikiPageKind,
  markdown: string,
): WikiFrontmatterResult {
  if (!markdown.startsWith("---\n")) return { ok: false, errors: ["frontmatter: missing"] };
  const closing = markdown.indexOf("\n---\n", 4);
  if (closing === -1) return { ok: false, errors: ["frontmatter: missing closing delimiter"] };
  const parsed = parseDocument(markdown.slice(4, closing));
  if (parsed.errors.length > 0) return { ok: false, errors: ["frontmatter: invalid yaml"] };
  const value = parsed.toJS() as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value))
    return { ok: false, errors: ["frontmatter: must be a mapping"] };
  const fm = value as Record<string, unknown>;
  const errors: string[] = [];
  const idField = kind === "entities" ? "entity_id" : "page_id";
  if (typeof fm[idField] !== "string" || fm[idField] === "") errors.push(`${idField}: required`);
  if (kind === "entities") {
    if (!(fm.lei === null || typeof fm.lei === "string"))
      errors.push("lei: must be a string or null");
    if (!isStringArray(fm.tickers)) errors.push("tickers: must be an array of strings");
  }
  if (!isStringArray(fm.sources)) errors.push("sources: must be an array of strings");
  else if (!fm.sources.every((source) => SOURCE_REF.test(source)))
    errors.push("sources: entries must look like source_id@version");
  if (typeof fm.confidence !== "string" || !CONFIDENCE.has(fm.confidence))
    errors.push("confidence: must be high, medium or low");
  if (typeof fm.generated_by !== "string" || fm.generated_by === "")
    errors.push("generated_by: required");
  if (typeof fm.generated_at !== "string" || !ISO_MS.test(fm.generated_at))
    errors.push("generated_at: must be a millisecond UTC ISO timestamp");
  if (
    !(
      fm.last_lint_at === null ||
      (typeof fm.last_lint_at === "string" && ISO_MS.test(fm.last_lint_at))
    )
  )
    errors.push("last_lint_at: must be a millisecond UTC ISO timestamp or null");
  return errors.length ? { ok: false, errors } : { ok: true, frontmatter: fm };
}
