import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { initWikiLayer } from "../../../src/wiki/layout.ts";
import { loadVault } from "../../../src/wiki/lint/vault.ts";
import { temporaryDirectory } from "../../fixtures/temporary-directory.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const vault = () => {
  const root = temporaryDirectory("brain-wiki-lint-vault-");
  roots.push(root);
  initWikiLayer({ vaultRoot: root, now: () => "2026-09-26T00:00:00.000Z" });
  return root;
};
const SRC = "bbbbbbbb-0000-4000-8000-000000000001";
const entityPage = `---
entity_id: "aaaaaaaa-0000-4000-8000-000000000001"
lei: null
tickers: ["SYN1"]
sources: ["${SRC}@1"]
confidence: "low"
generated_by: "brain-wiki-generator/1.0"
generated_at: "2026-09-20T00:00:00.000Z"
last_lint_at: null
input_hash: "${"a".repeat(64)}"
---

# Synthetic

## 概况

推出了 AI 助手。^[source:${SRC}@1#0-24]

见 [[themes/financial-securities-ai]] 与 [[missing-page|别名]]。

## 证据

两条引用。^[source:${SRC}@1#25-50]^[source:${SRC}@1#51-60]
`;

test("loads every page with kind, frontmatter, assertions and wikilinks", () => {
  const root = vault();
  writeFileSync(path.join(root, "wiki/entities/synthetic.md"), entityPage);
  writeFileSync(
    path.join(root, "wiki/themes/financial-securities-ai.md"),
    "---\npage_id: x\n---\n\n# T\n",
  );
  writeFileSync(path.join(root, "wiki/entities/notes.txt"), "ignored");
  const loaded = loadVault(root);
  expect(loaded.pages.map((p) => p.path)).toEqual([
    "wiki/entities/synthetic.md",
    "wiki/themes/financial-securities-ai.md",
  ]);
  const page = loaded.pages[0];
  expect(page?.kind).toBe("entities");
  expect(page?.frontmatter.ok).toBe(true);
  expect(page?.assertions.map((a) => a.text)).toEqual(["推出了 AI 助手。", "两条引用。"]);
  expect(page?.assertions[1]?.citations).toHaveLength(2);
  expect(page?.assertions[0]?.section).toBe("概况");
  expect(page?.wikilinks).toEqual(["themes/financial-securities-ai", "missing-page"]);
  const theme = loaded.pages[1];
  expect(theme?.kind).toBe("themes");
  expect(theme?.frontmatter.ok).toBe(false);
  expect(theme?.assertions).toEqual([]);
  expect(loaded.rootFiles).toEqual(["SCHEMA.md", "index.md", "log.md"]);
});

test("refuses symlinked pages and reports an uninitialized wiki", () => {
  const root = vault();
  const outside = path.join(root, "outside.md");
  writeFileSync(outside, "# outside");
  symlinkSync(outside, path.join(root, "wiki/entities/link.md"));
  expect(() => loadVault(root)).toThrow(/wiki_write_conflict/);
  const bare = temporaryDirectory("brain-wiki-lint-bare-");
  roots.push(bare);
  expect(() => loadVault(bare)).toThrow(/wiki_missing/);
  mkdirSync(path.join(bare, "wiki"));
  expect(() => loadVault(path.join(bare, "nope"))).toThrow(/invalid_vault_root/);
});
