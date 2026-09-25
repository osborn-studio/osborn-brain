import { expect, test } from "bun:test";
import {
  ArticleSearchError,
  parseArticleQuery,
  type SearchableArticle,
  searchArticles,
} from "../../src/local-console/article-search.ts";

const row = (n: number, title: string, text: string, day: string): SearchableArticle => ({
  canonical_id: `doc-${n}`,
  version_id: `ver_${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`,
  title,
  text,
  locators: [`/synthetic/${n}.md`],
  acquired_at: `${day}T12:00:00.000Z`,
  processed: {
    job_id: `job_${"a".repeat(64)}`,
    stage: "semantic_score",
    state: "succeeded",
    output_hash: "b".repeat(64),
    receipt_id: null,
    conclusion: "read",
  },
});
const rows = [
  row(1, "人工智能与投资", "本文讨论 AI 在投资研究中的应用。".repeat(20), "2026-09-01"),
  row(2, "Weekly notes", "Nothing about the topic here.", "2026-09-02"),
  row(3, "投资笔记", "只谈投资，不谈人工智能。", "2026-09-03"),
];
const omitted = { source_access_blocked: 0, invalid_source: 0 };

test("parseArticleQuery validates and normalizes", () => {
  expect(parseArticleQuery({ q: "The 人工智能 投资" })).toEqual({
    terms: ["人工智能", "投资"],
    from: null,
    to: null,
    limit: 20,
  });
  expect(
    parseArticleQuery({ q: "ai", from: "2026-09-01", to: "2026-09-03", limit: "5" }),
  ).toMatchObject({ from: "2026-09-01", to: "2026-09-03", limit: 5 });
  for (const bad of [{ q: "" }, { q: "x" }, {}])
    expect(() => parseArticleQuery(bad)).toThrow(new ArticleSearchError("invalid_query"));
  for (const bad of [
    { q: "ai", from: "2026/09/01" },
    { q: "ai", from: "2026-09-03", to: "2026-09-01" },
    { q: "ai", to: "2026-13-01" },
  ])
    expect(() => parseArticleQuery(bad)).toThrow(new ArticleSearchError("invalid_range"));
  for (const bad of ["0", "51", "abc", "1.5"])
    expect(() => parseArticleQuery({ q: "ai", limit: bad })).toThrow(
      new ArticleSearchError("invalid_limit"),
    );
});

test("terms are ANDed, matched case-insensitively in title and text, newest first", () => {
  const out = searchArticles(rows, omitted, parseArticleQuery({ q: "投资 人工智能" }));
  expect(out.hits.map((h) => h.canonical_id)).toEqual(["doc-3", "doc-1"]);
  expect(out.hits[0]?.matched).toEqual({ title: ["投资"], text: ["投资", "人工智能"] });
  expect(
    searchArticles(rows, omitted, parseArticleQuery({ q: "ai" })).hits.map((h) => h.canonical_id),
  ).toEqual(["doc-1"]);
  expect(
    searchArticles(rows, omitted, parseArticleQuery({ q: "nothing missing-term" })).hits,
  ).toEqual([]);
});

test("date range is a closed interval on the acquired day and limit truncates after sorting", () => {
  expect(
    searchArticles(
      rows,
      omitted,
      parseArticleQuery({ q: "投资", from: "2026-09-02", to: "2026-09-03" }),
    ).hits.map((h) => h.canonical_id),
  ).toEqual(["doc-3"]);
  expect(
    searchArticles(rows, omitted, parseArticleQuery({ q: "投资", limit: "1" })).hits.map(
      (h) => h.canonical_id,
    ),
  ).toEqual(["doc-3"]);
});

test("snippet is bounded, only for text hits, and the body never leaks", () => {
  const long = row(
    9,
    "no hit in title",
    `${"前".repeat(500)}关键词${"后".repeat(500)}`,
    "2026-09-04",
  );
  const [hit] = searchArticles([long], omitted, parseArticleQuery({ q: "关键词" })).hits;
  expect(hit?.snippet?.length).toBeLessThanOrEqual(200);
  expect(hit?.snippet?.startsWith("…") && hit.snippet.endsWith("…")).toBe(true);
  expect(hit?.snippet).toContain("关键词");
  const titleOnly = row(10, "关键词 in title", "plain body", "2026-09-04");
  expect(
    searchArticles([titleOnly], omitted, parseArticleQuery({ q: "关键词" })).hits[0]?.snippet,
  ).toBeNull();
  expect(Object.keys(hit ?? {}).sort()).toEqual([
    "acquired_at",
    "canonical_id",
    "locators",
    "matched",
    "processed",
    "snippet",
    "title",
    "version_id",
  ]);
});

test("response carries schema, echoed query, scanned and omitted counts", () => {
  const out = searchArticles(
    rows,
    { source_access_blocked: 2, invalid_source: 1 },
    parseArticleQuery({ q: "投资" }),
  );
  expect(Object.keys(out).sort()).toEqual([
    "hits",
    "omitted",
    "query",
    "scanned",
    "schema_version",
  ]);
  expect(out).toMatchObject({
    schema_version: "brain-article-search/1.0",
    scanned: 3,
    omitted: { source_access_blocked: 2, invalid_source: 1 },
    query: { terms: ["投资"], from: null, to: null, limit: 20 },
  });
});
