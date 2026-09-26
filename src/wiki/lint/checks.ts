/** Deterministic wiki lint checks. Pure: vault model + source pack in, findings out. */
import path from "node:path";
import { type Citation, formatCitation, resolveCitation } from "../citations.ts";
import { instantOf, type LoadedSourcePack, type PackSource } from "../source-pack.ts";
import type { LoadedVault, WikiPage } from "./vault.ts";

export type LintCode =
  | "frontmatter_invalid"
  | "no_sources"
  | "citation_unresolved"
  | "citation_source_changed"
  | "sources_mismatch"
  | "broken_link"
  | "orphan_page"
  | "theme_citation_unbacked"
  | "stale_page";

export interface LintFinding {
  readonly code: LintCode;
  readonly page: string;
  /** Citation text, link target or null when the finding concerns the whole page. */
  readonly location: string | null;
  readonly detail: string;
}

const GENERATED_PREFIX = "brain-wiki-";
const refOf = (c: Citation) => `${c.source_id}@${c.source_version}`;

function isGenerated(page: WikiPage): boolean {
  return (
    page.frontmatter.ok &&
    typeof page.frontmatter.frontmatter.generated_by === "string" &&
    page.frontmatter.frontmatter.generated_by.startsWith(GENERATED_PREFIX)
  );
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** Newest version of a source id present in the pack, by numeric version. */
function newestVersion(pack: LoadedSourcePack, id: string): string | null {
  let newest: string | null = null;
  for (const source of pack.pack.sources)
    if (source.id === id && (newest === null || Number(source.source_version) > Number(newest)))
      newest = source.source_version;
  return newest;
}

function linkTargets(vault: LoadedVault): { paths: Set<string>; basenames: Set<string> } {
  const paths = new Set<string>();
  const basenames = new Set<string>();
  for (const page of vault.pages) {
    const rel = page.path.replace(/^wiki\//, "").replace(/\.md$/, "");
    paths.add(rel);
    basenames.add(rel.split("/").pop() ?? rel);
  }
  for (const file of vault.rootFiles) {
    paths.add(file.replace(/\.md$/, ""));
    basenames.add(file.replace(/\.md$/, ""));
  }
  return { paths, basenames };
}

/** A path-qualified link must match that path; only a bare name may match any page's basename. */
/** Normalize a wikilink target: strip `wiki/` and `.md`; resolve `./` and `../` against the
 * referring page's directory (wiki-root-relative), as Obsidian does for relative links. */
function normalizeLink(
  link: string,
  fromRel: string | null,
): { target: string; qualified: boolean } {
  const stripped = link.replace(/^wiki\//, "").replace(/\.md$/, "");
  // Any explicit path (a directory, `./` or `../`) must match exactly; only a bare name may
  // fall back to matching a page basename.
  const qualified = stripped.includes("/");
  if (stripped.startsWith("./") || stripped.startsWith("../")) {
    // Root files (index.md) live at the wiki root, so their relative links resolve from "".
    const base = fromRel === null ? "" : path.posix.dirname(fromRel);
    const resolved = path.posix.normalize(path.posix.join(base, stripped));
    return { target: resolved.startsWith("../") ? stripped : resolved, qualified };
  }
  return { target: stripped, qualified };
}

function linkResolves(
  link: string,
  fromRel: string | null,
  targets: { paths: Set<string>; basenames: Set<string> },
): boolean {
  const { target, qualified } = normalizeLink(link, fromRel);
  if (qualified) return targets.paths.has(target);
  return targets.paths.has(target) || targets.basenames.has(target);
}

export function lintChecks(
  vault: LoadedVault,
  pack: LoadedSourcePack,
  options: { linkTargetsFrom?: LoadedVault } = {},
): LintFinding[] {
  const findings: LintFinding[] = [];
  const push = (code: LintCode, page: string, location: string | null, detail: string) =>
    findings.push({ code, page, location, detail });
  // Link resolution may see more pages than are checked (e.g. lint reports).
  const targets = linkTargets(options.linkTargetsFrom ?? vault);
  // Inbound references are resolved with the same rules as link targets: a qualified link
  // names one path, a bare name reaches every page with that basename.
  const inbound = new Set<string>();
  const inventory = options.linkTargetsFrom ?? vault;
  const relOf = (pagePath: string) => pagePath.replace(/^wiki\//, "").replace(/\.md$/, "");
  const addInbound = (link: string, from: string | null) => {
    const { target: normalized, qualified } = normalizeLink(link, from);
    if (qualified) {
      if (normalized !== from) inbound.add(normalized);
      return;
    }
    for (const candidate of inventory.pages) {
      const rel = relOf(candidate.path);
      // A page linking to itself is not an incoming reference.
      if (rel !== from && (rel.split("/").pop() ?? rel) === normalized) inbound.add(rel);
    }
  };
  for (const link of inventory.rootLinks) addInbound(link, null);
  for (const page of inventory.pages)
    for (const link of page.wikilinks) addInbound(link, relOf(page.path));
  const entityCited = new Set<string>();
  for (const page of vault.pages)
    if (page.kind === "entities") for (const c of page.citations) entityCited.add(refOf(c));
  const companies = new Set(pack.pack.companies.map((c) => c.entity_id));

  for (const page of vault.pages) {
    const fm = page.frontmatter;
    if (!fm.ok) push("frontmatter_invalid", page.path, null, fm.errors.join("; "));
    const generated = isGenerated(page);
    const cited = new Set<string>();
    for (const token of page.malformedCitations)
      push("citation_unresolved", page.path, token, "malformed citation token");
    for (const citation of page.citations) {
      const text = formatCitation(citation);
      cited.add(refOf(citation));
      const source = pack.source(citation.source_id, citation.source_version);
      if (!source) {
        push("citation_unresolved", page.path, text, "source or version not in pack");
        continue;
      }
      if (resolveCitation(pack.text, citation) === null) {
        push("citation_unresolved", page.path, text, "span out of range or splits a character");
        continue;
      }
      const newest = newestVersion(pack, citation.source_id);
      if (newest !== null && Number(newest) > Number(citation.source_version))
        push("citation_source_changed", page.path, text, `newer version ${newest} available`);
    }
    if (fm.ok) {
      const declared = stringArray(fm.frontmatter.sources);
      if (generated && declared.length === 0)
        push("no_sources", page.path, null, "generated page lists no sources");
      const declaredSet = new Set(declared);
      const missing = [...cited].filter((ref) => !declaredSet.has(ref)).sort();
      const extra = declared.filter((ref) => !cited.has(ref)).sort();
      if (missing.length > 0 || extra.length > 0)
        push(
          "sources_mismatch",
          page.path,
          null,
          `cited but undeclared: ${missing.length}; declared but uncited: ${extra.length}`,
        );
    }
    for (const link of page.wikilinks)
      if (!linkResolves(link, relOf(page.path), targets))
        push("broken_link", page.path, link, "target not found in wiki/");
    if (page.kind === "entities") {
      if (page.id !== null && !companies.has(page.id))
        push("orphan_page", page.path, null, "entity_id not in the source pack companies");
      if (fm.ok && page.id !== null && typeof fm.frontmatter.generated_at === "string") {
        const generatedAt = instantOf(fm.frontmatter.generated_at);
        // Newest version per source id first: an older version of a cited newest one is not
        // new material (same rule as the WL candidate selection).
        const latest = new Map<string, PackSource>();
        for (const s of pack.sourcesFor(page.id)) {
          const current = latest.get(s.id);
          if (!current || Number(s.source_version) > Number(current.source_version))
            latest.set(s.id, s);
        }
        const newer = [...latest.values()].filter(
          (s) =>
            instantOf(s.available_at) > generatedAt && !cited.has(`${s.id}@${s.source_version}`),
        );
        if (newer.length > 0)
          push("stale_page", page.path, null, `${newer.length} newer source(s) since generated_at`);
      }
    } else {
      const rel = page.path.replace(/^wiki\//, "").replace(/\.md$/, "");
      // Every synthesis page needs an inbound link, generated or not (reports are not checked).
      if (!inbound.has(rel)) push("orphan_page", page.path, null, "no inbound wikilink");
      if (page.kind === "themes") {
        const unbacked = [...cited].filter((ref) => !entityCited.has(ref)).sort();
        if (unbacked.length > 0)
          push(
            "theme_citation_unbacked",
            page.path,
            unbacked.join(", "),
            "cited by no company page",
          );
      }
    }
  }
  return findings;
}
