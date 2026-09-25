import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { runArticleSearchCli } from "../../src/cli/brain-article-search.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("CLI validates arguments, opens the store and prints the same JSON shape as the API", () => {
  const root = temporaryDirectory("article-search-cli-");
  roots.push(root);
  mkdirSync(path.join(root, "sources"), { mode: 0o700 });
  new LocalConsoleStore({
    path: path.join(root, "brain.sqlite"),
    snapshots: path.join(root, "sources"),
  }).close();
  const base = ["--runtime-root", root];
  const ok = runArticleSearchCli([...base, "--q", "人工智能 投资", "--limit", "3"]);
  expect(ok.exitCode).toBe(0);
  expect(JSON.parse(ok.output)).toMatchObject({
    schema_version: "brain-article-search/1.0",
    query: { terms: ["人工智能", "投资"], limit: 3 },
    scanned: 0,
    omitted: { source_access_blocked: 0, invalid_source: 0 },
    hits: [],
  });
  expect(runArticleSearchCli([...base, "--q", ""])).toEqual({
    exitCode: 2,
    output: '{"error":{"code":"invalid_query"}}',
  });
  expect(runArticleSearchCli([...base, "--q", "ai", "--from", "nope"])).toEqual({
    exitCode: 2,
    output: '{"error":{"code":"invalid_range"}}',
  });
  expect(runArticleSearchCli(["--q", "ai"])).toEqual({
    exitCode: 2,
    output: '{"error":{"code":"invalid_arguments"}}',
  });
  expect(runArticleSearchCli([...base, "--q", "ai", "--bogus", "1"])).toEqual({
    exitCode: 2,
    output: '{"error":{"code":"invalid_arguments"}}',
  });
  expect(runArticleSearchCli([...base, "--q", "ai", "--q", "again"])).toEqual({
    exitCode: 2,
    output: '{"error":{"code":"invalid_arguments"}}',
  });
});
