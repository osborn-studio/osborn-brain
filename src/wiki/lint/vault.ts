/** Read-only model of a vault's `wiki/` layer for lint: every page with its frontmatter
 * result, cited assertions and wikilinks. Never writes; refuses symlinks inside `wiki/`. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { type Citation, extractCitations } from "../citations.ts";
import { lstatOrNull } from "../fs.ts";
import {
  validateVaultRoot,
  validateWikiFrontmatter,
  WIKI_DIRECTORIES,
  WIKI_ROOT_FILES,
  type WikiFrontmatterResult,
  type WikiPageKind,
} from "../layout.ts";
import { readEntityId } from "../pages.ts";
import { WikiGeneratorError } from "../source-pack.ts";

export interface LintAssertion {
  readonly index: number;
  readonly section: string | null;
  readonly line: number;
  readonly text: string;
  readonly citations: readonly Citation[];
}

export interface WikiPage {
  readonly path: string;
  readonly absPath: string;
  readonly kind: WikiPageKind;
  readonly markdown: string;
  readonly frontmatter: WikiFrontmatterResult;
  /** Best-effort identity even when the rest of the frontmatter is invalid. */
  readonly id: string | null;
  readonly assertions: readonly LintAssertion[];
  /** Every citation in the body, including ones on lines without assertion text. */
  readonly citations: readonly Citation[];
  /** Citation-shaped tokens that do not parse (reversed or empty spans, bad ids). */
  readonly malformedCitations: readonly string[];
  readonly wikilinks: readonly string[];
}

export interface LoadedVault {
  readonly vaultRoot: string;
  readonly wikiRoot: string;
  readonly pages: readonly WikiPage[];
  readonly rootFiles: readonly string[];
  /** Wikilinks found in the root files (index.md etc.): navigation counts as inbound links. */
  readonly rootLinks: readonly string[];
}

const WIKILINK = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g;
const CITATION_TEXT = /\^\[source:[^\]]*\]/g;

/** Citation-looking tokens that `extractCitations` rejects: reported rather than dropped. */
export function malformedCitations(body: string): string[] {
  const valid = new Set(
    extractCitations(body).map(
      (c) => `^[source:${c.source_id}@${c.source_version}#${c.start}-${c.end}]`,
    ),
  );
  const out: string[] = [];
  for (const match of body.matchAll(CITATION_TEXT)) if (!valid.has(match[0])) out.push(match[0]);
  return out;
}

function bodyOf(markdown: string): { body: string; offset: number } {
  const text = markdown.replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) return { body: text, offset: 0 };
  const closing = text.indexOf("\n---\n", 4);
  if (closing === -1) return { body: text, offset: 0 };
  const head = text.slice(0, closing + 5);
  return { body: text.slice(closing + 5), offset: head.split("\n").length - 1 };
}

export function parseAssertions(markdown: string): LintAssertion[] {
  const { body, offset } = bodyOf(markdown);
  const out: LintAssertion[] = [];
  let section: string | null = null;
  body.split("\n").forEach((line, i) => {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      section = heading[1] ?? null;
      return;
    }
    const citations = extractCitations(line);
    if (citations.length === 0) return;
    const text = line.replace(CITATION_TEXT, "").trim();
    if (text === "") return;
    out.push({ index: out.length, section, line: offset + i + 1, text, citations });
  });
  return out;
}

export function parseWikilinks(markdown: string): string[] {
  const out: string[] = [];
  for (const match of markdown.matchAll(WIKILINK)) {
    const target = match[1]?.trim();
    if (target) out.push(target);
  }
  return out;
}

function pageIdOf(kind: WikiPageKind, fm: WikiFrontmatterResult, markdown: string): string | null {
  if (fm.ok) {
    const id = fm.frontmatter[kind === "entities" ? "entity_id" : "page_id"];
    return typeof id === "string" ? id : null;
  }
  return kind === "entities" ? readEntityId(markdown) : null;
}

export function loadVault(vaultRootInput: string): LoadedVault {
  const vaultRoot = validateVaultRoot(vaultRootInput);
  const wikiRoot = path.join(vaultRoot, "wiki");
  const wikiStat = lstatOrNull(wikiRoot);
  if (wikiStat === null) throw new WikiGeneratorError("wiki_missing");
  if (wikiStat.isSymbolicLink() || !wikiStat.isDirectory())
    throw new WikiGeneratorError("wiki_root_conflict");
  const pages: WikiPage[] = [];
  for (const kind of WIKI_DIRECTORIES) {
    const dir = path.join(wikiRoot, kind);
    const dirStat = lstatOrNull(dir);
    if (dirStat === null) continue;
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory())
      throw new WikiGeneratorError("wiki_write_conflict", `wiki/${kind}`);
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith(".md")) continue;
      const absPath = path.join(dir, name);
      const relPath = `wiki/${kind}/${name}`;
      const stat = lstatOrNull(absPath);
      if (stat === null || stat.isSymbolicLink() || !stat.isFile())
        throw new WikiGeneratorError("wiki_write_conflict", relPath);
      const markdown = readFileSync(absPath, "utf8");
      const frontmatter = validateWikiFrontmatter(kind, markdown);
      pages.push({
        path: relPath,
        absPath,
        kind,
        markdown,
        frontmatter,
        id: pageIdOf(kind, frontmatter, markdown),
        assertions: parseAssertions(markdown),
        citations: extractCitations(bodyOf(markdown).body),
        malformedCitations: malformedCitations(bodyOf(markdown).body),
        wikilinks: parseWikilinks(markdown),
      });
    }
  }
  const rootFiles = WIKI_ROOT_FILES.filter((file) => {
    const stat = lstatOrNull(path.join(wikiRoot, file));
    return stat !== null && stat.isFile() && !stat.isSymbolicLink();
  });
  const rootLinks = rootFiles.flatMap((file) =>
    parseWikilinks(readFileSync(path.join(wikiRoot, file), "utf8")),
  );
  return { vaultRoot, wikiRoot, pages, rootFiles, rootLinks };
}
