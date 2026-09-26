/** Brain-owned Obsidian `wiki/` layer: layout constants, idempotent scaffold and
 * page frontmatter validation. Never overwrites, never touches paths outside `wiki/`.
 * Contract: wiki-templates/SCHEMA.md and docs/superpowers/specs/2026-09-25-wiki-layer-design.md.
 */
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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

/** Read-only check that `vaultRoot` is an absolute, real (non-symlinked) directory. */
export function validateVaultRoot(vaultRoot: string): string {
  return requireVaultRoot(vaultRoot);
}

export function initWikiLayer(options: { vaultRoot: string; now?: () => string }): WikiInitResult {
  const vaultRoot = requireVaultRoot(options.vaultRoot);
  const now = options.now ?? (() => new Date().toISOString());
  const wikiRoot = path.join(vaultRoot, "wiki");
  const created: string[] = [];
  const existing: string[] = [];
  const relative = (target: string) => path.relative(vaultRoot, target).split(path.sep).join("/");

  // lstat, never stat/existsSync: a symlink (dangling or not) inside wiki/ would let a
  // copy or mkdir land outside the owned area, so any symlink is a conflict.
  const entry = (target: string) => {
    try {
      return lstatSync(target);
    } catch {
      return null;
    }
  };
  const ensureDirectory = (target: string) => {
    const stat = entry(target);
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new WikiLayerError("wiki_root_conflict");
      existing.push(relative(target));
      return;
    }
    try {
      mkdirSync(target, { mode: 0o755 });
    } catch {
      throw new WikiLayerError("wiki_root_conflict");
    }
    created.push(relative(target));
  };
  ensureDirectory(wikiRoot);
  for (const dir of WIKI_DIRECTORIES) ensureDirectory(path.join(wikiRoot, dir));
  for (const file of WIKI_ROOT_FILES) {
    const target = path.join(wikiRoot, file);
    const stat = entry(target);
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isFile()) throw new WikiLayerError("wiki_root_conflict");
      existing.push(relative(target));
      continue;
    }
    let content = readFileSync(templatePath(file), "utf8");
    if (file === "log.md") content += `- ${now()} init wiki layer (${WIKI_LAYER_VERSION})\n`;
    try {
      // Exclusive create: refuses to follow anything that appeared since the lstat.
      writeFileSync(target, content, { flag: "wx", mode: 0o644 });
    } catch {
      throw new WikiLayerError("wiki_root_conflict");
    }
    created.push(relative(target));
  }
  created.sort();
  existing.sort();
  return { wiki_root: wikiRoot, created, existing };
}

const CONFIDENCE = new Set(["high", "medium", "low"]);
const SOURCE_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}@[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// Shape plus round-trip: 2026-02-30 parses but re-serializes differently, so it is rejected.
const isInstant = (value: unknown): value is string => {
  if (typeof value !== "string" || !ISO_MS.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
};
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
  // Windows or Obsidian edits may save CRLF; the YAML content is unchanged, so normalize.
  const text = markdown.replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) return { ok: false, errors: ["frontmatter: missing"] };
  const closing = text.indexOf("\n---\n", 4);
  if (closing === -1) return { ok: false, errors: ["frontmatter: missing closing delimiter"] };
  const parsed = parseDocument(text.slice(4, closing));
  if (parsed.errors.length > 0) return { ok: false, errors: ["frontmatter: invalid yaml"] };
  let value: unknown;
  try {
    // Unresolved aliases and expansion limits surface here, not in parse errors.
    value = parsed.toJS() as unknown;
  } catch {
    return { ok: false, errors: ["frontmatter: invalid yaml"] };
  }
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
  if (!isInstant(fm.generated_at))
    errors.push("generated_at: must be a millisecond UTC ISO timestamp");
  if (!(fm.last_lint_at === null || isInstant(fm.last_lint_at)))
    errors.push("last_lint_at: must be a millisecond UTC ISO timestamp or null");
  return errors.length ? { ok: false, errors } : { ok: true, frontmatter: fm };
}
