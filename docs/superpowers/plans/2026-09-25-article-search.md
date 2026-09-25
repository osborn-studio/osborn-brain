# Local Article Search Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Read-only keyword search over Brain's locally processed articles, exposed as `POST /api/articles/search` on the local console and as a CLI, returning the same JSON.

**Architecture:** A pure matching module (`article-search.ts`) works on plain rows; a corpus collector builds those rows from public `LocalConsoleStore` methods (versions, semantic result, source-access gate, snapshot bytes) and never touches private store internals; the console control, the API route and the CLI are thin adapters over the same two functions. No schema change, no index, no network.

**Tech Stack:** Bun 1.3 + TypeScript, `bun:test`, existing `LocalConsoleStore`, `sourceEvidence` from `curation.ts`, tokenizer rules from `query-planner.ts`, Biome lint.

Spec: `docs/superpowers/specs/2026-09-25-article-search-design.md`.

---

## File structure

- Modify `src/query/query-planner.ts` — export `tokenizeKeywords()`; `planDeterministicKeywordQuery()` uses it (behavior unchanged).
- Create `src/local-console/article-search.ts` — `ArticleSearchError`, `parseArticleQuery()`, `searchArticles()`, `collectSearchableArticles()`, response types.
- Modify `src/local-console/control.ts` — `searchArticles(params)`.
- Modify `src/local-console/api.ts` — route + dispatch + error mapping.
- Create `src/cli/brain-article-search.ts` — `runArticleSearchCli(args)`.
- Create `scripts/search-articles.ts` — thin wrapper printing output and setting the exit code.
- Create `tests/local-console/article-search.test.ts`, `tests/local-console/article-search-corpus.test.ts`, `tests/cli/article-search-cli.test.ts`; modify `tests/local-console/api.test.ts`.
- Modify `docs/local-console/README.md` — one paragraph linking the spec.

---

### Task 1: Shared keyword tokenizer

**Files:**
- Modify: `src/query/query-planner.ts`
- Test: `tests/query/query-planner.test.ts` (create if absent)

- [ ] **Step 1: Write the failing test**

```ts
import { expect, test } from "bun:test";
import { planDeterministicKeywordQuery, tokenizeKeywords } from "../../src/query/query-planner.ts";

test("tokenizeKeywords normalizes, drops stopwords and duplicates, keeps CJK runs whole, caps at 16", () => {
  expect(tokenizeKeywords("The 人工智能 投资 AI ai")).toEqual(["人工智能", "投资", "ai"]);
  expect(tokenizeKeywords("x")).toEqual([]);
  expect(tokenizeKeywords(Array.from({ length: 20 }, (_, i) => `term${i}`).join(" "))).toHaveLength(16);
  expect(tokenizeKeywords(42 as unknown as string)).toEqual([]);
});
test("planDeterministicKeywordQuery is unchanged", () => {
  expect(planDeterministicKeywordQuery("compare AI and 投资")).toBe('"ai" OR "投资"');
  expect(planDeterministicKeywordQuery("single")).toBe("single");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/query/query-planner.test.ts`
Expected: FAIL, `tokenizeKeywords` is not exported.

- [ ] **Step 3: Write minimal implementation**

Replace the body of `planDeterministicKeywordQuery` in `src/query/query-planner.ts` with:

```ts
export function tokenizeKeywords(question: string): string[] {
  if (typeof question !== "string") return [];
  const normalized = question.normalize("NFKC").toLocaleLowerCase("en-US");
  const tokens = normalized.match(/[\p{Letter}\p{Number}][\p{Letter}\p{Number}_-]{1,63}/gu) ?? [];
  const terms: string[] = [];
  for (const token of tokens) {
    if (stopwords.has(token) || terms.includes(token)) continue;
    terms.push(token);
    if (terms.length === MAX_QUERY_TERMS) break;
  }
  return terms;
}

export function planDeterministicKeywordQuery(question: string): string {
  if (typeof question !== "string") return "";
  const terms = tokenizeKeywords(question);
  if (terms.length <= 1) return question;
  return terms.map((term) => `"${term}"`).join(" OR ");
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test tests/query/`
Expected: PASS (all).

- [ ] **Step 5: Commit**

```bash
git add src/query/query-planner.ts tests/query/query-planner.test.ts
git commit -m "refactor: export shared keyword tokenizer from query planner"
```

---

### Task 2: Pure query parsing and matching

**Files:**
- Create: `src/local-console/article-search.ts`
- Test: `tests/local-console/article-search.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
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
    terms: ["人工智能", "投资"], from: null, to: null, limit: 20,
  });
  expect(parseArticleQuery({ q: "ai", from: "2026-09-01", to: "2026-09-03", limit: "5" })).toMatchObject({ from: "2026-09-01", to: "2026-09-03", limit: 5 });
  for (const bad of [{ q: "" }, { q: "x" }, {}]) expect(() => parseArticleQuery(bad)).toThrow(new ArticleSearchError("invalid_query"));
  for (const bad of [{ q: "ai", from: "2026/09/01" }, { q: "ai", from: "2026-09-03", to: "2026-09-01" }, { q: "ai", to: "2026-13-01" }])
    expect(() => parseArticleQuery(bad)).toThrow(new ArticleSearchError("invalid_range"));
  for (const bad of ["0", "51", "abc", "1.5"]) expect(() => parseArticleQuery({ q: "ai", limit: bad })).toThrow(new ArticleSearchError("invalid_limit"));
});

test("terms are ANDed, matched case-insensitively in title and text, newest first", () => {
  const out = searchArticles(rows, omitted, parseArticleQuery({ q: "投资 人工智能" }));
  expect(out.hits.map((h) => h.canonical_id)).toEqual(["doc-3", "doc-1"]);
  expect(out.hits[0].matched).toEqual({ title: ["投资"], text: ["投资", "人工智能"] });
  expect(searchArticles(rows, omitted, parseArticleQuery({ q: "ai" })).hits.map((h) => h.canonical_id)).toEqual(["doc-1"]);
  expect(searchArticles(rows, omitted, parseArticleQuery({ q: "nothing missing-term" })).hits).toEqual([]);
});

test("date range is a closed interval on the acquired day and limit truncates after sorting", () => {
  expect(searchArticles(rows, omitted, parseArticleQuery({ q: "投资", from: "2026-09-02", to: "2026-09-03" })).hits.map((h) => h.canonical_id)).toEqual(["doc-3"]);
  expect(searchArticles(rows, omitted, parseArticleQuery({ q: "投资", limit: "1" })).hits.map((h) => h.canonical_id)).toEqual(["doc-3"]);
});

test("snippet is bounded, only for text hits, and the body never leaks", () => {
  const long = row(9, "no hit in title", `${"前".repeat(500)}关键词${"后".repeat(500)}`, "2026-09-04");
  const [hit] = searchArticles([long], omitted, parseArticleQuery({ q: "关键词" })).hits;
  expect(hit.snippet!.length).toBeLessThanOrEqual(200);
  expect(hit.snippet!.startsWith("…") && hit.snippet!.endsWith("…")).toBe(true);
  expect(hit.snippet).toContain("关键词");
  const titleOnly = row(10, "关键词 in title", "plain body", "2026-09-04");
  expect(searchArticles([titleOnly], omitted, parseArticleQuery({ q: "关键词" })).hits[0].snippet).toBeNull();
  expect(Object.keys(hit).sort()).toEqual(["acquired_at", "canonical_id", "locators", "matched", "processed", "snippet", "title", "version_id"]);
});

test("response carries schema, echoed query, scanned and omitted counts", () => {
  const out = searchArticles(rows, { source_access_blocked: 2, invalid_source: 1 }, parseArticleQuery({ q: "投资" }));
  expect(Object.keys(out).sort()).toEqual(["hits", "omitted", "query", "scanned", "schema_version"]);
  expect(out).toMatchObject({ schema_version: "brain-article-search/1.0", scanned: 3, omitted: { source_access_blocked: 2, invalid_source: 1 }, query: { terms: ["投资"], from: null, to: null, limit: 20 } });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test tests/local-console/article-search.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Write minimal implementation**

```ts
// src/local-console/article-search.ts
/** Read-only keyword search over locally processed articles. No network, no model, no state change. */
import { tokenizeKeywords } from "../query/query-planner.ts";
import { sourceEvidence } from "./curation.ts";
import type { SourceSnapshot } from "../capture/local-source.ts";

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
function day(value: string | undefined, code: "invalid_range"): string | null {
  if (value === undefined || value === "") return null;
  if (!DAY.test(value) || new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) !== value)
    throw new ArticleSearchError(code);
  return value;
}
export function parseArticleQuery(params: Record<string, string | undefined>): ArticleQuery {
  const terms = tokenizeKeywords(params.q ?? "");
  if (terms.length === 0) throw new ArticleSearchError("invalid_query");
  const from = day(params.from, "invalid_range");
  const to = day(params.to, "invalid_range");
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
function snippetAround(text: string, term: string): string {
  const folded = fold(text);
  const at = folded.indexOf(term);
  // Folding can change offsets for exotic scripts; fall back to the start of the text.
  const center = at >= 0 && at < text.length ? at : 0;
  const start = Math.max(0, center - 100);
  const end = Math.min(text.length, center + term.length + 100);
  let out = text.slice(start, end);
  if (out.length > 198) out = out.slice(0, 198);
  return `${start > 0 ? "…" : ""}${out}${end < text.length ? "…" : ""}`.slice(0, 200);
}
export function searchArticles(rows: readonly SearchableArticle[], omitted: OmittedCounts, query: ArticleQuery): ArticleSearchResponse {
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
    hits.push({
      canonical_id: row.canonical_id,
      version_id: row.version_id,
      title: row.title,
      locators: [...row.locators],
      acquired_at: row.acquired_at,
      matched: { title: inTitle, text: inText },
      snippet: inText.length ? snippetAround(row.text, inText[0]!) : null,
      processed: row.processed,
    });
  }
  hits.sort((a, b) => (a.acquired_at < b.acquired_at ? 1 : a.acquired_at > b.acquired_at ? -1 : a.canonical_id < b.canonical_id ? -1 : a.canonical_id > b.canonical_id ? 1 : 0));
  return { schema_version: "brain-article-search/1.0", query, scanned: rows.length, omitted, hits: hits.slice(0, query.limit) };
}

/** The minimal store surface the collector needs; real LocalConsoleStore satisfies it. */
export interface ArticleCorpusStore {
  versions(): readonly { canonical_id: string; version_id: string; snapshot_json: string; availability: "available" | "unavailable" }[];
  readingSemantic(versionId: string): { job: { job_id: string }; output: unknown } | null;
  sourceAccessAllowed(versionId: string): boolean;
  readSource(versionId: string): Uint8Array | null;
  locators(canonicalId: string): string[];
  attempts(jobId: string): readonly { receipt_id: string | null }[];
}
export function collectSearchableArticles(store: ArticleCorpusStore): { rows: SearchableArticle[]; omitted: OmittedCounts } {
  const rows: SearchableArticle[] = [];
  let source_access_blocked = 0;
  let invalid_source = 0;
  for (const version of store.versions()) {
    if (version.availability !== "available") continue;
    const semantic = store.readingSemantic(version.version_id);
    if (!semantic) continue;
    if (!store.sourceAccessAllowed(version.version_id)) {
      source_access_blocked++;
      continue;
    }
    const snapshot = JSON.parse(version.snapshot_json) as SourceSnapshot;
    const bytes = store.readSource(version.version_id);
    if (!bytes) continue;
    let evidence: { title: string; text: string };
    try {
      evidence = sourceEvidence(bytes, snapshot.source_key);
    } catch {
      invalid_source++;
      continue;
    }
    const output = semantic.output as { conclusion?: unknown };
    const receipt = [...store.attempts(semantic.job.job_id)].reverse().find((a) => a.receipt_id !== null);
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
        output_hash: hashOf(semantic),
        receipt_id: receipt?.receipt_id ?? null,
        conclusion: typeof output?.conclusion === "string" ? output.conclusion : "unknown",
      },
    });
  }
  return { rows, omitted: { source_access_blocked, invalid_source } };
}
function hashOf(semantic: { output: unknown }): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(semantic.output)).digest("hex");
}
```

Note on `output_hash`: `readingSemantic` returns the parsed output, not the stored bytes, so the collector hashes the re-serialized output. Task 3 pins this to the stored `results.output_hash` by extending `readingSemantic`'s return; see Task 3 step 3.

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test tests/local-console/article-search.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/local-console/article-search.ts tests/local-console/article-search.test.ts
git commit -m "feat: add pure article search query parsing and matching"
```

---

### Task 3: Corpus collection from the real store

**Files:**
- Modify: `src/local-console/store.ts` (`readingSemantic` return gains `output_hash`)
- Modify: `src/local-console/article-search.ts` (use `semantic.output_hash`)
- Test: `tests/local-console/article-search-corpus.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { hashBytes } from "../../src/capture/local-source.ts";
import { collectSearchableArticles, type ArticleCorpusStore } from "../../src/local-console/article-search.ts";
import { imaSourceKey, parseImaMarkdown } from "../../src/local-console/ima-source.ts";
import { SEMANTIC_DIMENSIONS } from "../../src/local-console/scoring.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0).reverse()) c(); });

function fixture() {
  const root = temporaryDirectory("brain-article-corpus-");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(`${root}/input`); mkdirSync(`${root}/snapshots`);
  let now = Date.parse("2026-09-09T00:00:00.000Z");
  const store = new LocalConsoleStore({ path: `${root}/brain.sqlite`, snapshots: `${root}/snapshots`, now: () => now });
  cleanup.push(() => store.close());
  const add = async (id: string, body: string, title: string) => {
    now++;
    const locator = `${root}/input/${id}.md`;
    const raw = `---\nsource: ima\nmedia_id: ${id}\nkb_id: corpus-fixture\nmedia_type: wechat\ntitle: ${title}\nsynced_at: "2026-09-09T00:00:00.000Z"\ncontent_format: markdown\n---\n${body}\n`;
    writeFileSync(locator, raw);
    const parsed = parseImaMarkdown(Buffer.from(raw));
    const ids = await store.ingest({ locator, allowlist: [`${root}/input`], sourceKey: imaSourceKey(parsed) });
    return ids;
  };
  const succeedSemantic = (versionId: string, conclusion = "read") => {
    const jobs = store.registerProcessingBatch([{ version_id: versionId, input: { version_id: versionId, question: "q" }, spec: { revision: `fixture-${versionId}`, skill_version: "synthetic", prompt_version: "synthetic", config: { question: "q" } } }]);
    const job = jobs.find((j) => j.stage === "semantic_score")!;
    const envelope = { schema_version: 1, operation: "score", run_id: "run_fixture", trace_id: "trc_fixture", input_hash: "a".repeat(64), provider: "claude-cli", requested_model: "synthetic", actual_models: ["synthetic"], started_at: "2026-09-09T00:00:00.000Z", finished_at: "2026-09-09T00:00:01.000Z", status: "succeeded", output: { dimensions: SEMANTIC_DIMENSIONS.map((id) => ({ id, value: null, reason: "合成", metadata_basis: "合成", scope: { kind: "metadata" } })), conclusion }, usage: null, cost_usd: null, cost_basis: "unknown", error_class: null, raw_receipt_hash: "b".repeat(64) };
    const db = new Database(`${root}/brain.sqlite`);
    const encoded = JSON.stringify(envelope);
    db.run("INSERT INTO results VALUES (?,?,?)", [job.job_id, encoded, hashBytes(encoded)]);
    db.run("UPDATE jobs SET state='succeeded' WHERE job_id=?", [job.job_id]);
    db.close();
    return { job, output_hash: hashBytes(encoded) };
  };
  return { store, add, succeedSemantic };
}

test("only versions with a succeeded semantic score are searchable; title and body come from the frozen snapshot", async () => {
  const f = fixture();
  const done = await f.add("a1", "人工智能 正文 " + "x".repeat(300), "第一篇");
  const pending = await f.add("a2", "未处理 正文 " + "y".repeat(300), "第二篇");
  const mark = f.succeedSemantic(done.version_id, "defer");
  const { rows, omitted } = collectSearchableArticles(f.store);
  expect(rows.map((r) => r.version_id)).toEqual([done.version_id]);
  expect(rows[0]).toMatchObject({ canonical_id: done.canonical_id, title: "第一篇", processed: { job_id: mark.job.job_id, stage: "semantic_score", state: "succeeded", output_hash: mark.output_hash, receipt_id: null, conclusion: "defer" } });
  expect(rows[0].text).toContain("人工智能 正文");
  expect(rows[0].text).not.toContain("title: 第一篇");
  expect(rows[0].locators).toHaveLength(1);
  expect(rows[0].acquired_at).toMatch(/Z$/);
  expect(omitted).toEqual({ source_access_blocked: 0, invalid_source: 0 });
  expect(pending.version_id).not.toBe(done.version_id);
});

test("blocked source access and unparsable snapshots are counted, never read into rows", () => {
  const base = { canonical_id: "c", availability: "available" as const };
  const fake: ArticleCorpusStore = {
    versions: () => [
      { ...base, version_id: "ver_blocked", snapshot_json: JSON.stringify({ source_key: "pa:1", acquired_at: "2026-09-01T00:00:00.000Z" }) },
      { ...base, version_id: "ver_invalid", snapshot_json: JSON.stringify({ source_key: "ima:1", acquired_at: "2026-09-01T00:00:00.000Z" }) },
      { ...base, version_id: "ver_unavailable", availability: "unavailable", snapshot_json: "{}" },
    ],
    readingSemantic: () => ({ job: { job_id: `job_${"a".repeat(64)}` }, output: { conclusion: "read" }, output_hash: "c".repeat(64) }),
    sourceAccessAllowed: (id) => id !== "ver_blocked",
    readSource: (id) => (id === "ver_blocked" ? (() => { throw new Error("must not read blocked source"); })() : Buffer.from("not ima frontmatter")),
    locators: () => [],
    attempts: () => [],
  };
  expect(collectSearchableArticles(fake)).toEqual({ rows: [], omitted: { source_access_blocked: 1, invalid_source: 1 } });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test tests/local-console/article-search-corpus.test.ts`
Expected: FAIL: `output_hash` mismatch in the first test (collector hashes re-serialized output, store hashes stored bytes) and a type error on `readingSemantic` in the fake.

- [ ] **Step 3: Write minimal implementation**

In `src/local-console/store.ts`, `readingSemantic` (around line 646): change the return type and returned object to include the stored hash.

```ts
  readingSemantic(versionId: string): { job: Job; input: JsonObject; output: unknown; output_hash: string } | null {
    // ...existing body unchanged until the return...
    return {
      job,
      input: this.processingInput(job.job_id),
      output: JSON.parse(result.output) as unknown,
      output_hash: result.output_hash,
    };
  }
```

In `src/local-console/article-search.ts`: change the `ArticleCorpusStore.readingSemantic` signature to `{ job: { job_id: string }; output: unknown; output_hash: string } | null`, replace `output_hash: hashOf(semantic)` with `output_hash: semantic.output_hash`, and delete `hashOf`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test tests/local-console/article-search-corpus.test.ts tests/local-console/article-search.test.ts tests/local-console/reading-plan.test.ts`
Expected: PASS. (`reading-plan.test.ts` guards that the extra field breaks no caller.)

- [ ] **Step 5: Commit**

```bash
git add src/local-console/store.ts src/local-console/article-search.ts tests/local-console/article-search-corpus.test.ts
git commit -m "feat: collect searchable article corpus from processed local versions"
```

---

### Task 4: Console control and HTTP route

**Files:**
- Modify: `src/local-console/control.ts` (add method next to `jobs()` around line 161)
- Modify: `src/local-console/api.ts` (routes table around line 148; read dispatch around line 218)
- Test: `tests/local-console/api.test.ts`

- [ ] **Step 1: Write the failing tests** (append to `tests/local-console/api.test.ts`; the `fixture()` there builds `control` and `headers`; add a `searchArticles` stub to its control object)

Inside `fixture()`'s `control` object add:

```ts
    searchArticles(params: Record<string, string | undefined>) {
      const { parseArticleQuery, searchArticles } = require("../../src/local-console/article-search.ts");
      return searchArticles([], { source_access_blocked: 0, invalid_source: 0 }, parseArticleQuery(params));
    },
```

Then add tests:

```ts
test("article search is a read route: session required, params validated, no-store, no POST", async () => {
  const f = await fixture();
  expect((await f.call("/api/articles/search?q=ai")).status).toBe(401);
  const ok = await f.call("/api/articles/search?q=ai&limit=5", { headers: f.headers });
  expect(ok.status).toBe(200);
  expect(ok.headers.get("cache-control")).toBe("no-store");
  expect(await ok.json()).toMatchObject({ schema_version: "brain-article-search/1.0", query: { terms: ["ai"], limit: 5 }, hits: [] });
  for (const [qs, code] of [["q=", "invalid_query"], ["q=ai&from=bad", "invalid_range"], ["q=ai&limit=99", "invalid_limit"]] as const) {
    const bad = await f.call(`/api/articles/search?${qs}`, { headers: f.headers });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: { code } });
  }
  expect((await f.call("/api/articles/search?q=ai", { method: "POST", headers: f.headers })).status).toBe(405);
});
```

If `fixture()` does not already expose `call` and `headers` on its return value, extend its return object with them (they are defined inside the function).

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/local-console/api.test.ts`
Expected: FAIL with 404 `not_found` for the route.

- [ ] **Step 3: Write minimal implementation**

`src/local-console/control.ts`, next to `jobs()`:

```ts
  searchArticles(params: Record<string, string | undefined>) {
    const query = parseArticleQuery(params);
    const { rows, omitted } = collectSearchableArticles(this.#options.store);
    return searchArticles(rows, omitted, query);
  }
```

with the import at the top of the file:

```ts
import { collectSearchableArticles, parseArticleQuery, searchArticles } from "./article-search.ts";
```

`src/local-console/api.ts`: add to `routes` after the `/api/jobs` entries:

```ts
  ["GET", /^\/api\/articles\/search$/],
```

and in the read dispatch, immediately after the `/api/jobs` line:

```ts
      if (url.pathname === "/api/articles/search") {
        try {
          return apiJson(
            control.searchArticles({
              q: url.searchParams.get("q") ?? undefined,
              from: url.searchParams.get("from") ?? undefined,
              to: url.searchParams.get("to") ?? undefined,
              limit: url.searchParams.get("limit") ?? undefined,
            }),
          );
        } catch (error) {
          if (error instanceof ArticleSearchError) throw new ApiError(400, error.code);
          throw error;
        }
      }
```

with `import { ArticleSearchError } from "./article-search.ts";` at the top. Confirm `apiJson` already sets `Cache-Control: no-store` (it does for every response; do not add headers in the route).

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test tests/local-console/api.test.ts tests/local-console/control.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/local-console/control.ts src/local-console/api.ts tests/local-console/api.test.ts
git commit -m "feat: expose read-only article search on the local console API"
```

---

### Task 5: CLI

**Files:**
- Create: `src/cli/brain-article-search.ts`
- Create: `scripts/search-articles.ts`
- Test: `tests/cli/article-search-cli.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { runArticleSearchCli } from "../../src/cli/brain-article-search.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("CLI validates arguments, opens the store read-only and prints the same JSON as the API", () => {
  const root = temporaryDirectory("article-search-cli-");
  roots.push(root);
  mkdirSync(path.join(root, "sources"), { mode: 0o700 });
  new LocalConsoleStore({ path: path.join(root, "brain.sqlite"), snapshots: path.join(root, "sources") }).close();
  const base = ["--runtime-root", root];
  const ok = runArticleSearchCli([...base, "--q", "人工智能 投资", "--limit", "3"]);
  expect(ok.exitCode).toBe(0);
  expect(JSON.parse(ok.output)).toMatchObject({ schema_version: "brain-article-search/1.0", query: { terms: ["人工智能", "投资"], limit: 3 }, scanned: 0, hits: [] });
  expect(runArticleSearchCli([...base, "--q", ""])).toEqual({ exitCode: 2, output: '{"error":{"code":"invalid_query"}}' });
  expect(runArticleSearchCli([...base, "--q", "ai", "--from", "nope"])).toEqual({ exitCode: 2, output: '{"error":{"code":"invalid_range"}}' });
  expect(runArticleSearchCli(["--q", "ai"])).toEqual({ exitCode: 2, output: '{"error":{"code":"invalid_arguments"}}' });
  expect(runArticleSearchCli([...base, "--q", "ai", "--bogus", "1"])).toEqual({ exitCode: 2, output: '{"error":{"code":"invalid_arguments"}}' });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/cli/article-search-cli.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Write minimal implementation**

```ts
// src/cli/brain-article-search.ts
import path from "node:path";
import { ArticleSearchError, collectSearchableArticles, parseArticleQuery, searchArticles } from "../local-console/article-search.ts";
import { LocalConsoleStore } from "../local-console/store.ts";

const FLAGS = new Set(["--runtime-root", "--q", "--from", "--to", "--limit"]);
export function runArticleSearchCli(args: readonly string[]): { exitCode: number; output: string } {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (flag === undefined || value === undefined || !FLAGS.has(flag) || values.has(flag))
      return { exitCode: 2, output: JSON.stringify({ error: { code: "invalid_arguments" } }) };
    values.set(flag, value);
  }
  const root = values.get("--runtime-root");
  if (!root || !path.isAbsolute(root) || !values.has("--q"))
    return { exitCode: 2, output: JSON.stringify({ error: { code: "invalid_arguments" } }) };
  let store: LocalConsoleStore | undefined;
  try {
    const query = parseArticleQuery({ q: values.get("--q"), from: values.get("--from"), to: values.get("--to"), limit: values.get("--limit") });
    store = new LocalConsoleStore({ path: path.join(root, "brain.sqlite"), snapshots: path.join(root, "sources") });
    const { rows, omitted } = collectSearchableArticles(store);
    return { exitCode: 0, output: JSON.stringify(searchArticles(rows, omitted, query)) };
  } catch (error) {
    if (error instanceof ArticleSearchError) return { exitCode: 2, output: JSON.stringify({ error: { code: error.code } }) };
    return { exitCode: 1, output: JSON.stringify({ error: { code: "search_unavailable" } }) };
  } finally {
    store?.close();
  }
}
```

```ts
// scripts/search-articles.ts
// bun run scripts/search-articles.ts --runtime-root <dir> --q "<keywords>" [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--limit N]
import { runArticleSearchCli } from "../src/cli/brain-article-search.ts";
const result = runArticleSearchCli(process.argv.slice(2));
console.log(result.output);
process.exitCode = result.exitCode;
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test tests/cli/article-search-cli.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/cli/brain-article-search.ts scripts/search-articles.ts tests/cli/article-search-cli.test.ts
git commit -m "feat: add article search CLI sharing the console query path"
```

---

### Task 6: Docs, mutation checks, full verify

**Files:**
- Modify: `docs/local-console/README.md`

- [ ] **Step 1: Add one paragraph to `docs/local-console/README.md`** (under the section that lists console capabilities; if none fits, append at the end):

```markdown
## 旧文检索（只读）

`POST /api/articles/search?q=&from=&to=&limit=` 与 `bun run scripts/search-articles.ts --runtime-root <dir> --q "<关键词>"` 返回同一 JSON：按关键词 AND 子串匹配已成功 semantic_score 且来源访问授权有效的版本的标题与正文，片段不超过 200 字，不返回全文，不联网，不调模型。设计见 [规格](../superpowers/specs/2026-09-25-article-search-design.md)。
```

- [ ] **Step 2: Mutation checks** (each must make at least one test fail; restore the file after each)

1. In `collectSearchableArticles`, delete the `sourceAccessAllowed` check → `article-search-corpus.test.ts` second test fails (blocked source read).
2. In `searchArticles`, change `every` to `some` → "terms are ANDed" test fails.
3. In `snippetAround`, remove the `.slice(0, 200)` and the `198` cap → snippet-bound test fails.

Run after each: `bun test tests/local-console/article-search.test.ts tests/local-console/article-search-corpus.test.ts`

- [ ] **Step 3: Full verify**

Run: `bun run verify`
Expected: lint, typecheck, all tests and docs lint pass. If Biome reports formatting, run `bunx biome check --write <file>` on the new files and re-run.

- [ ] **Step 4: Commit**

```bash
git add docs/local-console/README.md
git commit -m "docs: describe read-only article search entry points"
```
