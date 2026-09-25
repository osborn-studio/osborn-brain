/** Read-only keyword search over locally processed articles. No network, no model, no state change. */
import type { SourceSnapshot } from "../capture/local-source.ts";
import { sourceEvidence } from "./curation.ts";

// Same rules as src/query/query-planner.ts, duplicated on purpose: that file is pinned by the
// evaluation Gate B lock and must not change for a console feature.
const MAX_TERMS = 16;
const STOPWORDS = new Set([
  "about",
  "after",
  "and",
  "are",
  "before",
  "being",
  "been",
  "compare",
  "did",
  "does",
  "exactly",
  "for",
  "from",
  "how",
  "into",
  "its",
  "of",
  "on",
  "or",
  "quote",
  "the",
  "this",
  "to",
  "was",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "whom",
  "whose",
  "why",
  "with",
]);
export function tokenizeKeywords(question: string): string[] {
  if (typeof question !== "string") return [];
  const normalized = question.normalize("NFKC").toLocaleLowerCase("en-US");
  const tokens = normalized.match(/[\p{Letter}\p{Number}][\p{Letter}\p{Number}_-]{1,63}/gu) ?? [];
  const terms: string[] = [];
  for (const token of tokens) {
    if (STOPWORDS.has(token) || terms.includes(token)) continue;
    terms.push(token);
    if (terms.length === MAX_TERMS) break;
  }
  return terms;
}

export class ArticleSearchError extends Error {
  constructor(readonly code: "invalid_query" | "invalid_range" | "invalid_limit") {
    super(code);
  }
}
export interface ArticleQuery {
  readonly terms: readonly string[];
  readonly from: string | null;
  readonly to: string | null;
  readonly limit: number;
}
export interface ProcessedMark {
  readonly job_id: string;
  readonly stage: "semantic_score";
  readonly state: "succeeded";
  readonly output_hash: string;
  readonly receipt_id: string | null;
  readonly conclusion: string;
}
export interface SearchableArticle {
  readonly canonical_id: string;
  readonly version_id: string;
  readonly title: string;
  readonly text: string;
  readonly locators: readonly string[];
  readonly acquired_at: string;
  readonly processed: ProcessedMark;
}
export interface OmittedCounts {
  readonly source_access_blocked: number;
  readonly invalid_source: number;
}
export interface ArticleHit {
  readonly canonical_id: string;
  readonly version_id: string;
  readonly title: string;
  readonly locators: readonly string[];
  readonly acquired_at: string;
  readonly matched: { readonly title: readonly string[]; readonly text: readonly string[] };
  readonly snippet: string | null;
  readonly processed: ProcessedMark;
}
export interface ArticleSearchResponse {
  readonly schema_version: "brain-article-search/1.0";
  readonly query: ArticleQuery;
  readonly scanned: number;
  readonly omitted: OmittedCounts;
  readonly hits: readonly ArticleHit[];
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
function day(value: string | undefined): string | null {
  if (value === undefined || value === "") return null;
  const valid =
    DAY.test(value) &&
    Number.isFinite(Date.parse(`${value}T00:00:00.000Z`)) &&
    new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;
  if (!valid) throw new ArticleSearchError("invalid_range");
  return value;
}
export function parseArticleQuery(params: Record<string, string | undefined>): ArticleQuery {
  const terms = tokenizeKeywords(params.q ?? "");
  if (terms.length === 0) throw new ArticleSearchError("invalid_query");
  const from = day(params.from);
  const to = day(params.to);
  if (from && to && from > to) throw new ArticleSearchError("invalid_range");
  let limit = 20;
  if (params.limit !== undefined && params.limit !== "") {
    if (!/^\d{1,2}$/.test(params.limit)) throw new ArticleSearchError("invalid_limit");
    limit = Number(params.limit);
    if (limit < 1 || limit > 50) throw new ArticleSearchError("invalid_limit");
  }
  return { terms, from, to, limit };
}

const fold = (s: string) => s.normalize("NFKC").toLocaleLowerCase("en-US");
const SNIPPET_MAX = 200;
const SNIPPET_CONTEXT = 100;
function snippetAround(text: string, term: string): string {
  const at = fold(text).indexOf(term);
  // Folding can shift offsets for exotic scripts; fall back to the start of the text.
  const center = at >= 0 && at < text.length ? at : 0;
  const start = Math.max(0, center - SNIPPET_CONTEXT);
  const end = Math.min(text.length, center + term.length + SNIPPET_CONTEXT);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  const room = SNIPPET_MAX - prefix.length - suffix.length;
  return `${prefix}${text.slice(start, end).slice(0, room)}${suffix}`;
}
function byNewestThenId(a: ArticleHit, b: ArticleHit): number {
  if (a.acquired_at !== b.acquired_at) return a.acquired_at < b.acquired_at ? 1 : -1;
  if (a.canonical_id === b.canonical_id) return 0;
  return a.canonical_id < b.canonical_id ? -1 : 1;
}
export function searchArticles(
  rows: readonly SearchableArticle[],
  omitted: OmittedCounts,
  query: ArticleQuery,
): ArticleSearchResponse {
  const hits: ArticleHit[] = [];
  for (const row of rows) {
    const acquiredDay = row.acquired_at.slice(0, 10);
    if (query.from && acquiredDay < query.from) continue;
    if (query.to && acquiredDay > query.to) continue;
    const title = fold(row.title);
    const text = fold(row.text);
    const inTitle = query.terms.filter((t) => title.includes(t));
    const inText = query.terms.filter((t) => text.includes(t));
    if (!query.terms.every((t) => inTitle.includes(t) || inText.includes(t))) continue;
    const first = inText[0];
    hits.push({
      canonical_id: row.canonical_id,
      version_id: row.version_id,
      title: row.title,
      locators: [...row.locators],
      acquired_at: row.acquired_at,
      matched: { title: inTitle, text: inText },
      snippet: first === undefined ? null : snippetAround(row.text, first),
      processed: row.processed,
    });
  }
  hits.sort(byNewestThenId);
  return {
    schema_version: "brain-article-search/1.0",
    query,
    scanned: rows.length,
    omitted,
    hits: hits.slice(0, query.limit),
  };
}

/** The minimal store surface the collector needs; the real LocalConsoleStore satisfies it. */
export interface ArticleCorpusStore {
  versions(): readonly {
    canonical_id: string;
    version_id: string;
    snapshot_json: string;
    availability: "available" | "unavailable";
  }[];
  readingSemantic(
    versionId: string,
  ): { job: { job_id: string }; output: unknown; output_hash: string } | null;
  sourceAccessAllowed(versionId: string): boolean;
  readSource(versionId: string): Uint8Array | null;
  locators(canonicalId: string): string[];
  attempts(jobId: string): readonly { receipt_id: string | null }[];
}
export function collectSearchableArticles(store: ArticleCorpusStore): {
  rows: SearchableArticle[];
  omitted: OmittedCounts;
} {
  const rows: SearchableArticle[] = [];
  let sourceAccessBlocked = 0;
  let invalidSource = 0;
  for (const version of store.versions()) {
    if (version.availability !== "available") continue;
    const semantic = store.readingSemantic(version.version_id);
    if (!semantic) continue;
    if (!store.sourceAccessAllowed(version.version_id)) {
      sourceAccessBlocked++;
      continue;
    }
    const snapshot = JSON.parse(version.snapshot_json) as SourceSnapshot;
    const bytes = store.readSource(version.version_id);
    if (!bytes) continue;
    let evidence: { title: string; text: string };
    try {
      evidence = sourceEvidence(bytes, snapshot.source_key);
    } catch {
      invalidSource++;
      continue;
    }
    // The stored result is the provider envelope; the semantic score sits under its `output`.
    const envelope = semantic.output as { output?: { conclusion?: unknown } } | null;
    const output = envelope?.output ?? null;
    const receipt = [...store.attempts(semantic.job.job_id)]
      .reverse()
      .find((attempt) => attempt.receipt_id !== null);
    rows.push({
      canonical_id: version.canonical_id,
      version_id: version.version_id,
      title: evidence.title,
      text: evidence.text,
      locators: store.locators(version.canonical_id),
      acquired_at: snapshot.acquired_at,
      processed: {
        job_id: semantic.job.job_id,
        stage: "semantic_score",
        state: "succeeded",
        output_hash: semantic.output_hash,
        receipt_id: receipt?.receipt_id ?? null,
        conclusion: typeof output?.conclusion === "string" ? output.conclusion : "unknown",
      },
    });
  }
  return {
    rows,
    omitted: { source_access_blocked: sourceAccessBlocked, invalid_source: invalidSource },
  };
}
