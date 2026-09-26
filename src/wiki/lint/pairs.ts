/** WL candidate pairs: each cited assertion of a company page × the newest public Sources that
 * appeared after the page was generated and are not cited by it. Pure; zero model calls. The
 * document is handed to Alpha's judge-wl script (config/wiki-wl-pairs.schema.json). */
import { createHash } from "node:crypto";
import { resolveCitation } from "../citations.ts";
import {
  canonicalJson,
  instantOf,
  type LoadedSourcePack,
  type PackSource,
} from "../source-pack.ts";
import type { LoadedVault } from "./vault.ts";

export const WL_PAIRS_SCHEMA = "brain-wiki-wl-pairs" as const;
export const WL_PAIRS_VERSION = "1.0" as const;
const CANDIDATE_CHARS = 8000;
const SNIPPET_CHARS = 4000;
const ASSERTION_CHARS = 2000;

export interface WlSnippet {
  readonly source_id: string;
  readonly source_version: string;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}
export interface WlCandidate {
  readonly source_id: string;
  readonly source_version: string;
  readonly title: string;
  readonly available_at: string;
  readonly text: string;
}
export interface WlPair {
  readonly pair_id: string;
  readonly page: string;
  readonly entity_id: string;
  readonly assertion_index: number;
  readonly assertion_text: string;
  readonly cited_snippets: readonly WlSnippet[];
  readonly candidate: WlCandidate;
}
export interface WlPairsDocument {
  readonly schema_name: typeof WL_PAIRS_SCHEMA;
  readonly schema_version: typeof WL_PAIRS_VERSION;
  readonly generated_at: string;
  readonly pack_hash: string;
  readonly pairs: readonly WlPair[];
  /** Pairs beyond the schema limit, dropped deterministically from the end. */
  readonly truncated: number;
}
export const WL_PAIRS_MAX = 5000;

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
/** Truncate by characters without leaving a dangling high surrogate. */
function truncateChars(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

/** Newest version per source id among `sources`, newest `available_at` first, then id. */
function newestCandidates(sources: readonly PackSource[]): PackSource[] {
  const byId = new Map<string, PackSource>();
  for (const source of sources) {
    const current = byId.get(source.id);
    if (!current || Number(source.source_version) > Number(current.source_version))
      byId.set(source.id, source);
  }
  return [...byId.values()].sort(
    (a, b) => instantOf(b.available_at) - instantOf(a.available_at) || a.id.localeCompare(b.id),
  );
}

export function buildWlPairs(
  vault: LoadedVault,
  pack: LoadedSourcePack,
  options: { maxNewSources: number },
): WlPair[] {
  const pairs: WlPair[] = [];
  for (const page of vault.pages) {
    if (page.kind !== "entities" || !page.frontmatter.ok || page.id === null) continue;
    const generatedAt = page.frontmatter.frontmatter.generated_at;
    if (typeof generatedAt !== "string") continue;
    const since = instantOf(generatedAt);
    // Every citation on the page excludes a source, including standalone citation lines.
    const cited = new Set(page.citations.map((c) => `${c.source_id}@${c.source_version}`));
    // Newest version per source id first; then a candidate must be newer than the page and not
    // already cited. An older version never stands in for a cited newest version.
    const candidates = newestCandidates(pack.sourcesFor(page.id))
      .filter((s) => instantOf(s.available_at) > since && !cited.has(`${s.id}@${s.source_version}`))
      .slice(0, options.maxNewSources);
    if (candidates.length === 0) continue;
    for (const assertion of page.assertions) {
      const assertionText = assertion.text.slice(0, ASSERTION_CHARS);
      const snippets: WlSnippet[] = [];
      for (const citation of assertion.citations) {
        const text = resolveCitation(pack.text, citation);
        if (text === null) continue;
        // The exported span always describes exactly the exported bytes, even when truncated.
        const exported = truncateChars(text, SNIPPET_CHARS);
        snippets.push({
          source_id: citation.source_id,
          source_version: citation.source_version,
          start: citation.start,
          end: citation.start + Buffer.byteLength(exported, "utf8"),
          text: exported,
        });
      }
      const cited = snippets.slice(0, 12);
      const evidenceHash = sha256(canonicalJson(cited));
      for (const source of candidates) {
        const ref = `${source.id}@${source.source_version}`;
        const candidateText = truncateChars(source.raw_text, CANDIDATE_CHARS);
        // Identity covers everything the judge sees: a citation-only edit is a new pair.
        pairs.push({
          pair_id: sha256(
            `${page.path}|${assertion.index}|${assertionText}|${ref}|${sha256(candidateText)}|${sha256(canonicalJson({ title: source.title, available_at: source.available_at }))}|${evidenceHash}`,
          ),
          page: page.path,
          entity_id: page.id,
          assertion_index: assertion.index,
          assertion_text: assertionText,
          cited_snippets: cited,
          candidate: {
            source_id: source.id,
            source_version: source.source_version,
            title: source.title,
            available_at: source.available_at,
            text: candidateText,
          },
        });
      }
    }
  }
  return pairs;
}

export function pairsDocument(
  pairs: readonly WlPair[],
  pack: LoadedSourcePack,
  generatedAt: string,
  options: { maxPairs?: number } = {},
): WlPairsDocument {
  const max = options.maxPairs ?? WL_PAIRS_MAX;
  return {
    schema_name: WL_PAIRS_SCHEMA,
    schema_version: WL_PAIRS_VERSION,
    generated_at: generatedAt,
    pack_hash: pack.pack.pack_hash,
    pairs: pairs.slice(0, max),
    truncated: Math.max(0, pairs.length - max),
  };
}
