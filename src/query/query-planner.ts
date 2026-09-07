const MAX_QUERY_TERMS = 16;

const stopwords = new Set([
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

export function planDeterministicKeywordQuery(question: string): string {
  if (typeof question !== "string") return "";
  const normalized = question.normalize("NFKC").toLocaleLowerCase("en-US");
  const tokens = normalized.match(/[\p{Letter}\p{Number}][\p{Letter}\p{Number}_-]{1,63}/gu) ?? [];
  const terms: string[] = [];
  for (const token of tokens) {
    if (stopwords.has(token) || terms.includes(token)) continue;
    terms.push(token);
    if (terms.length === MAX_QUERY_TERMS) break;
  }
  if (terms.length <= 1) return question;
  return terms.map((term) => `"${term}"`).join(" OR ");
}
