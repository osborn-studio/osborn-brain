import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, rmSync } from "node:fs";
import path from "node:path";
import { runWikiInitCli } from "../../src/cli/brain-wiki-init.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("wiki-init validates arguments, scaffolds once, and reports the same shape on rerun", () => {
  const root = temporaryDirectory("wiki-init-cli-");
  roots.push(root);
  expect(runWikiInitCli([])).toEqual({
    exitCode: 2,
    output: '{"error":{"code":"invalid_arguments"}}',
  });
  expect(runWikiInitCli(["--vault-root", "relative/path"])).toEqual({
    exitCode: 2,
    output: '{"error":{"code":"invalid_arguments"}}',
  });
  expect(runWikiInitCli(["--vault-root", root, "--bogus", "1"])).toEqual({
    exitCode: 2,
    output: '{"error":{"code":"invalid_arguments"}}',
  });
  expect(runWikiInitCli(["--vault-root", path.join(root, "missing")])).toEqual({
    exitCode: 1,
    output: '{"error":{"code":"invalid_vault_root"}}',
  });
  const first = runWikiInitCli(["--vault-root", root]);
  expect(first.exitCode).toBe(0);
  const parsed = JSON.parse(first.output) as {
    wiki_root: string;
    created: string[];
    existing: string[];
  };
  expect(parsed.wiki_root).toBe(path.join(root, "wiki"));
  expect(parsed.created).toContain("wiki/SCHEMA.md");
  expect(parsed.existing).toEqual([]);
  expect(existsSync(path.join(root, "wiki", "entities"))).toBe(true);
  expect(lstatSync(path.join(root, "wiki", "log.md")).isFile()).toBe(true);
  const second = runWikiInitCli(["--vault-root", root]);
  expect(second.exitCode).toBe(0);
  expect(JSON.parse(second.output)).toMatchObject({ created: [], existing: parsed.created });
});
