import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runWikiLintCli } from "../../src/cli/brain-wiki-lint.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";
import { syntheticPack } from "../fixtures/wiki-source-pack.ts";
import { fixtureSources, generatedVault } from "../fixtures/wiki-vault.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const dir = (prefix: string) => {
  const root = temporaryDirectory(prefix);
  roots.push(root);
  return root;
};
const invalid = { exitCode: 2, output: '{"error":{"code":"invalid_arguments"}}' };

async function fixture() {
  const vault = dir("wiki-lint-cli-vault-");
  await generatedVault(vault, 1);
  const packFile = path.join(dir("wiki-lint-cli-pack-"), "pack.json");
  writeFileSync(
    packFile,
    JSON.stringify(
      syntheticPack({
        companies: 1,
        sources: [
          ...fixtureSources(1),
          { n: 11, company: 1, text: "Later filing.", available_at: "2026-09-22T00:00:00.000Z" },
        ],
      }),
    ),
  );
  return { vault, packFile };
}

test("validates arguments", async () => {
  const { vault, packFile } = await fixture();
  expect(await runWikiLintCli([])).toEqual(invalid);
  expect(await runWikiLintCli(["--vault-root", vault])).toEqual(invalid);
  expect(await runWikiLintCli(["--vault-root", "rel", "--pack", packFile])).toEqual(invalid);
  expect(
    await runWikiLintCli(["--vault-root", vault, "--pack", packFile, "--today", "26/09/2026"]),
  ).toEqual(invalid);
  expect(
    await runWikiLintCli(["--vault-root", vault, "--pack", packFile, "--pairs-out", "rel.json"]),
  ).toEqual(invalid);
  expect(
    await runWikiLintCli(["--vault-root", vault, "--pack", packFile, "--max-new-sources", "0"]),
  ).toEqual(invalid);
  expect(await runWikiLintCli(["--vault-root", vault, "--pack", packFile, "--bogus"])).toEqual(
    invalid,
  );
  expect(
    await runWikiLintCli([
      "--vault-root",
      vault,
      "--pack",
      path.join(vault, "missing.json"),
      "--dry-run",
    ]),
  ).toEqual({
    exitCode: 1,
    output: '{"error":{"code":"pack_unreadable"}}',
  });
});

test("dry run reports without writing; a real run writes the report and pairs", async () => {
  const { vault, packFile } = await fixture();
  const dry = await runWikiLintCli([
    "--vault-root",
    vault,
    "--pack",
    packFile,
    "--today",
    "2026-09-26",
    "--dry-run",
  ]);
  expect(dry.exitCode).toBe(0);
  const plan = JSON.parse(dry.output) as Record<string, unknown>;
  expect(plan.dry_run).toBe(true);
  expect(plan.pairs).toBe(3);
  expect(existsSync(path.join(vault, "wiki/queries/lint-2026-09-26.md"))).toBe(false);
  const pairsOut = path.join(dir("wiki-lint-cli-out-"), "pairs.json");
  const real = await runWikiLintCli([
    "--vault-root",
    vault,
    "--pack",
    packFile,
    "--today",
    "2026-09-26",
    "--pairs-out",
    pairsOut,
  ]);
  expect(real.exitCode).toBe(0);
  const result = JSON.parse(real.output) as Record<string, unknown>;
  expect(result.report).toBe("wiki/queries/lint-2026-09-26.md");
  expect(result.findings).toEqual({ stale_page: 1 });
  expect(existsSync(path.join(vault, "wiki/queries/lint-2026-09-26.md"))).toBe(true);
  expect(JSON.parse(readFileSync(pairsOut, "utf8")).pairs).toHaveLength(3);
  expect(real.output).not.toContain("Later filing");
});

test("input and output paths may not overlap", async () => {
  const { vault, packFile } = await fixture();
  const out = dir("wiki-lint-cli-out-");
  const invalidArgs = { exitCode: 2, output: '{"error":{"code":"invalid_arguments"}}' };
  expect(
    await runWikiLintCli(["--vault-root", vault, "--pack", packFile, "--pairs-out", packFile]),
  ).toEqual(invalidArgs);
  const answers = path.join(out, "answers.json");
  writeFileSync(answers, "{}");
  expect(
    await runWikiLintCli([
      "--vault-root",
      vault,
      "--pack",
      packFile,
      "--wl-answers",
      answers,
      "--queue-out",
      answers,
    ]),
  ).toEqual(invalidArgs);
  expect(
    await runWikiLintCli([
      "--vault-root",
      vault,
      "--pack",
      packFile,
      "--pairs-out",
      path.join(out, "x.json"),
      "--queue-out",
      path.join(out, "sub", "..", "x.json"),
      "--wl-answers",
      answers,
    ]),
  ).toEqual(invalidArgs);
  expect(readFileSync(packFile, "utf8")).toContain("alpha-wiki-source-pack");
});

test("path collisions are detected through symlinked directories", async () => {
  const { vault, packFile } = await fixture();
  const { symlinkSync } = await import("node:fs");
  const alias = path.join(dir("wiki-lint-cli-alias-"), "packs");
  symlinkSync(path.dirname(packFile), alias);
  const result = await runWikiLintCli([
    "--vault-root",
    vault,
    "--pack",
    path.join(alias, "pack.json"),
    "--pairs-out",
    packFile,
  ]);
  expect(result).toEqual({ exitCode: 2, output: '{"error":{"code":"invalid_arguments"}}' });
  expect(readFileSync(packFile, "utf8")).toContain("alpha-wiki-source-pack");
});
