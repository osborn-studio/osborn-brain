/** Assertion-level citations: `^[source:<id>@<version>#<start>-<end>]` where the span is a
 * half-open UTF-8 byte range in the cited Source's frozen raw text. Spans are always computed
 * here from a verbatim quote, never by a model. Contract: wiki-templates/SCHEMA.md.
 */

export interface ByteSpan {
  readonly start: number;
  readonly end: number;
}

export interface Citation extends ByteSpan {
  readonly source_id: string;
  readonly source_version: string;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CITATION = new RegExp(
  `\\^\\[source:(${UUID})@([1-9][0-9]{0,8})#(0|[1-9][0-9]*)-(0|[1-9][0-9]*)\\]`,
  "g",
);
const CITATION_EXACT = new RegExp(`^${CITATION.source}$`);

/** First byte-exact occurrence of `quote` in `text`; no Unicode normalization, no trimming. */
export function byteSpan(text: string, quote: string): ByteSpan | null {
  if (quote.length === 0) return null;
  const haystack = Buffer.from(text, "utf8");
  const needle = Buffer.from(quote, "utf8");
  const start = haystack.indexOf(needle);
  if (start === -1) return null;
  return { start, end: start + needle.length };
}

function toCitation(match: RegExpMatchArray): Citation | null {
  const [, source_id, source_version, startText, endText] = match;
  if (!source_id || !source_version || startText === undefined || endText === undefined)
    return null;
  const start = Number(startText);
  const end = Number(endText);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) return null;
  return { source_id, source_version, start, end };
}

export function formatCitation(citation: Citation): string {
  return `^[source:${citation.source_id}@${citation.source_version}#${citation.start}-${citation.end}]`;
}

export function parseCitation(text: string): Citation | null {
  const match = CITATION_EXACT.exec(text);
  return match ? toCitation(match) : null;
}

/** Every well-formed citation in document order (malformed ones are simply not matched). */
export function extractCitations(markdown: string): Citation[] {
  const out: Citation[] = [];
  for (const match of markdown.matchAll(CITATION)) {
    const citation = toCitation(match);
    if (citation) out.push(citation);
  }
  return out;
}

export type SourceTextLookup = (sourceId: string, sourceVersion: string) => string | null;

/** The cited bytes as text, or null when the source is unknown, the span is out of range or
 * the span cuts a multi-byte character (round-trip through UTF-8 must be lossless). */
export function resolveCitation(lookup: SourceTextLookup, citation: Citation): string | null {
  const text = lookup(citation.source_id, citation.source_version);
  if (text === null) return null;
  const bytes = Buffer.from(text, "utf8");
  if (citation.start < 0 || citation.end > bytes.length || citation.end <= citation.start)
    return null;
  const slice = bytes.subarray(citation.start, citation.end);
  const decoded = slice.toString("utf8");
  if (!Buffer.from(decoded, "utf8").equals(slice)) return null;
  return decoded;
}
