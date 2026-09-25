import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { hashBytes } from "../../src/capture/local-source.ts";
import {
  type ArticleCorpusStore,
  collectSearchableArticles,
} from "../../src/local-console/article-search.ts";
import { imaSourceKey, parseImaMarkdown } from "../../src/local-console/ima-source.ts";
import { SEMANTIC_DIMENSIONS } from "../../src/local-console/scoring.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0).reverse()) c();
});

function fixture() {
  const root = temporaryDirectory("brain-article-corpus-");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(`${root}/input`);
  mkdirSync(`${root}/snapshots`);
  let now = Date.parse("2026-09-09T00:00:00.000Z");
  const store = new LocalConsoleStore({
    path: `${root}/brain.sqlite`,
    snapshots: `${root}/snapshots`,
    now: () => now,
  });
  cleanup.push(() => store.close());
  const add = async (id: string, body: string, title: string) => {
    now++;
    const locator = `${root}/input/${id}.md`;
    const raw = `---\nsource: ima\nmedia_id: ${id}\nkb_id: corpus-fixture\nmedia_type: wechat\ntitle: ${title}\nsynced_at: "2026-09-09T00:00:00.000Z"\ncontent_format: markdown\n---\n${body}\n`;
    writeFileSync(locator, raw);
    const parsed = parseImaMarkdown(Buffer.from(raw));
    return store.ingest({ locator, allowlist: [`${root}/input`], sourceKey: imaSourceKey(parsed) });
  };
  const succeedSemantic = (versionId: string, conclusion = "read") => {
    const jobs = store.registerProcessingBatch([
      {
        version_id: versionId,
        input: { version_id: versionId, question: "q" },
        spec: {
          revision: `fixture-${versionId}`,
          skill_version: "synthetic",
          prompt_version: "synthetic",
          config: { question: "q" },
        },
      },
    ]);
    const job = jobs.find((j) => j.stage === "semantic_score");
    if (!job) throw new Error("fixture_missing_job");
    const envelope = {
      schema_version: 1,
      operation: "score",
      run_id: "run_fixture",
      trace_id: "trc_fixture",
      input_hash: "a".repeat(64),
      provider: "claude-cli",
      requested_model: "synthetic",
      actual_models: ["synthetic"],
      started_at: "2026-09-09T00:00:00.000Z",
      finished_at: "2026-09-09T00:00:01.000Z",
      status: "succeeded",
      output: {
        dimensions: SEMANTIC_DIMENSIONS.map((id) => ({
          id,
          value: null,
          reason: "合成",
          metadata_basis: "合成",
          scope: { kind: "metadata" },
        })),
        conclusion,
      },
      usage: null,
      cost_usd: null,
      cost_basis: "unknown",
      error_class: null,
      raw_receipt_hash: "b".repeat(64),
    };
    // Synthetic storage fixture only; no provider transport is represented as live evidence.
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
  const done = await f.add("a1", `人工智能 正文 ${"x".repeat(300)}`, "第一篇");
  const pending = await f.add("a2", `未处理 正文 ${"y".repeat(300)}`, "第二篇");
  const mark = f.succeedSemantic(done.version_id, "defer");
  const { rows, omitted } = collectSearchableArticles(f.store);
  expect(rows.map((r) => r.version_id)).toEqual([done.version_id]);
  expect(rows[0]).toMatchObject({
    canonical_id: done.canonical_id,
    title: "第一篇",
    processed: {
      job_id: mark.job.job_id,
      stage: "semantic_score",
      state: "succeeded",
      output_hash: mark.output_hash,
      receipt_id: null,
      conclusion: "defer",
    },
  });
  expect(rows[0]?.text).toContain("人工智能 正文");
  expect(rows[0]?.text).not.toContain("title: 第一篇");
  expect(rows[0]?.locators).toHaveLength(1);
  expect(rows[0]?.acquired_at).toMatch(/Z$/);
  expect(omitted).toEqual({ source_access_blocked: 0, invalid_source: 0 });
  expect(pending.version_id).not.toBe(done.version_id);
});

test("blocked source access and unparsable snapshots are counted, never read into rows", () => {
  const base = { canonical_id: "c", availability: "available" as const };
  const fake: ArticleCorpusStore = {
    versions: () => [
      {
        ...base,
        version_id: "ver_blocked",
        snapshot_json: JSON.stringify({
          source_key: "pa:1",
          acquired_at: "2026-09-01T00:00:00.000Z",
        }),
      },
      {
        ...base,
        version_id: "ver_invalid",
        snapshot_json: JSON.stringify({
          source_key: "ima:1",
          acquired_at: "2026-09-01T00:00:00.000Z",
        }),
      },
      { ...base, version_id: "ver_unavailable", availability: "unavailable", snapshot_json: "{}" },
    ],
    readingSemantic: () => ({
      job: { job_id: `job_${"a".repeat(64)}` },
      output: { conclusion: "read" },
      output_hash: "c".repeat(64),
    }),
    sourceAccessAllowed: (id) => id !== "ver_blocked",
    readSource: (id) => {
      if (id === "ver_blocked") throw new Error("must not read blocked source");
      return Buffer.from("not ima frontmatter");
    },
    locators: () => [],
    attempts: () => [],
  };
  expect(collectSearchableArticles(fake)).toEqual({
    rows: [],
    omitted: { source_access_blocked: 1, invalid_source: 1 },
  });
});
