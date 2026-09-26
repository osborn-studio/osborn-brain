import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import Ajv from "ajv";
import pairsSchema from "../../../config/wiki-wl-pairs.schema.json" with { type: "json" };
import { lintChecks } from "../../../src/wiki/lint/checks.ts";
import { buildWlPairs, pairsDocument } from "../../../src/wiki/lint/pairs.ts";
import { loadVault } from "../../../src/wiki/lint/vault.ts";
import { temporaryDirectory } from "../../fixtures/temporary-directory.ts";
import { companyId, sourceId } from "../../fixtures/wiki-source-pack.ts";
import { FIXTURE_TEXT, fixturePack, generatedVault } from "../../fixtures/wiki-vault.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const vault = () => {
  const root = temporaryDirectory("brain-wiki-lint-pairs-");
  roots.push(root);
  return root;
};
const later = (n: number, company: number, day: number, text = `Later filing ${n}.`) => ({
  n,
  company,
  text,
  available_at: `2026-09-${String(day).padStart(2, "0")}T00:00:00.000Z`,
});

test("pairs each assertion with sources newer than the page and not already cited, newest first, capped", async () => {
  const root = vault();
  await generatedVault(root, 2);
  const pack = fixturePack(2, [
    later(11, 1, 21),
    later(12, 1, 22),
    later(13, 1, 23),
    later(14, 1, 24),
    later(15, 1, 25),
    later(16, 1, 26),
    later(17, 1, 27, "x".repeat(9000)),
    // Older than generated_at: never a candidate.
    { n: 18, company: 1, text: "Old filing.", available_at: "2026-09-01T00:00:00.000Z" },
    later(21, 2, 21),
  ]);
  const pairs = buildWlPairs(loadVault(root), pack, { maxNewSources: 5 });
  const page1 = pairs.filter((p) => p.entity_id === companyId(1));
  // 3 assertions × 5 newest sources (17,16,15,14,13); 11, 12 and 18 are excluded.
  expect(page1).toHaveLength(15);
  const firstAssertion = page1.filter((p) => p.assertion_index === 0);
  expect(firstAssertion.map((p) => p.candidate.source_id)).toEqual(
    [17, 16, 15, 14, 13].map(sourceId),
  );
  expect(firstAssertion[0]?.candidate.text).toHaveLength(8000);
  expect(firstAssertion[0]?.cited_snippets.map((s) => s.text)).toEqual([
    "launched an AI assistant for brokers",
  ]);
  expect(firstAssertion[0]?.assertion_text).toBe("公司面向经纪商推出了 AI 助手。");
  expect(pairs.filter((p) => p.entity_id === companyId(2))).toHaveLength(3);
  // Theme pages never produce pairs.
  expect(pairs.every((p) => p.page.startsWith("wiki/entities/"))).toBe(true);
  // Deterministic identity and order.
  const again = buildWlPairs(loadVault(root), pack, { maxNewSources: 5 });
  expect(again.map((p) => p.pair_id)).toEqual(pairs.map((p) => p.pair_id));
  expect(new Set(pairs.map((p) => p.pair_id)).size).toBe(pairs.length);
  const doc = pairsDocument(pairs, pack, "2026-09-26T00:00:00.000Z");
  const ajv = new Ajv({ strict: true });
  expect(ajv.validate(pairsSchema, doc)).toBe(true);
  expect(doc.pack_hash).toBe(pack.pack.pack_hash);
});

test("no newer sources means no pairs, and pages with broken frontmatter are skipped", async () => {
  const root = vault();
  const { pack } = await generatedVault(root, 1);
  expect(buildWlPairs(loadVault(root), pack, { maxNewSources: 5 })).toEqual([]);
  expect(lintChecks(loadVault(root), pack)).toEqual([]);
  const withNew = fixturePack(1, [later(11, 1, 21)]);
  expect(buildWlPairs(loadVault(root), withNew, { maxNewSources: 5 })).toHaveLength(3);
  const { writeFileSync, readFileSync } = await import("node:fs");
  const page = `${root}/wiki/entities/synthetic-company-1.md`;
  writeFileSync(page, readFileSync(page, "utf8").replace(/^generated_at: .*\n/m, ""));
  expect(buildWlPairs(loadVault(root), withNew, { maxNewSources: 5 })).toEqual([]);
  void FIXTURE_TEXT;
});

test("pair identity covers the judged evidence, and truncated snippets keep consistent spans", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1, [later(11, 1, 21)]);
  const before = buildWlPairs(loadVault(root), pack, { maxNewSources: 5 });
  const { writeFileSync, readFileSync } = await import("node:fs");
  const page = `${root}/wiki/entities/synthetic-company-1.md`;
  // A citation-only edit (same assertion text) must yield a different pair id.
  const markdown = readFileSync(page, "utf8");
  const first = /\^\[source:([^\]]*)#(\d+)-(\d+)\]/.exec(markdown);
  if (!first) throw new Error("fixture has no citation");
  const shifted = markdown.replace(
    first[0],
    `^[source:${first[1]}#${Number(first[2]) + 1}-${first[3]}]`,
  );
  writeFileSync(page, shifted);
  const after = buildWlPairs(loadVault(root), pack, { maxNewSources: 5 });
  expect(after[0]?.assertion_text).toBe(before[0]?.assertion_text);
  expect(after[0]?.pair_id).not.toBe(before[0]?.pair_id);
  expect(after.slice(1).map((p) => p.pair_id)).toEqual(before.slice(1).map((p) => p.pair_id));

  // A very long cited span is exported truncated, with `end` describing exactly the exported bytes.
  const longText = `${"甲".repeat(4500)} tail`;
  const longPack = fixturePack(1, [
    later(11, 1, 21),
    { n: 12, company: 1, text: longText, available_at: "2026-09-05T00:00:00.000Z" },
  ]);
  const cite = `^[source:${sourceId(12)}@1#0-${Buffer.byteLength("甲".repeat(4500), "utf8")}]`;
  writeFileSync(page, `${markdown}\n长引用。${cite}\n`);
  const pairs = buildWlPairs(loadVault(root), longPack, { maxNewSources: 5 });
  const longPair = pairs.find((p) => p.assertion_text === "长引用。");
  const snippet = longPair?.cited_snippets[0];
  if (!snippet) throw new Error("expected a cited snippet");
  expect(snippet.text).toHaveLength(4000);
  expect(snippet.end).toBe(snippet.start + Buffer.byteLength(snippet.text, "utf8"));
});

test("the exported document is capped at the schema limit and reports the truncation", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1, [later(11, 1, 21), later(12, 1, 22)]);
  const pairs = buildWlPairs(loadVault(root), pack, { maxNewSources: 5 });
  expect(pairs).toHaveLength(6);
  const doc = pairsDocument(pairs, pack, "2026-09-26T00:00:00.000Z", { maxPairs: 4 });
  expect(doc.pairs).toHaveLength(4);
  expect(doc.pairs.map((p) => p.pair_id)).toEqual(pairs.slice(0, 4).map((p) => p.pair_id));
  expect(doc.truncated).toBe(2);
  const full = pairsDocument(pairs, pack, "2026-09-26T00:00:00.000Z");
  expect(full.pairs).toHaveLength(6);
  expect(full.truncated).toBe(0);
});

test("pages with non-ascii or spaced names still export a schema-valid document", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1, [later(11, 1, 21)]);
  const { renameSync } = await import("node:fs");
  renameSync(
    `${root}/wiki/entities/synthetic-company-1.md`,
    `${root}/wiki/entities/合成 公司 一.md`,
  );
  const pairs = buildWlPairs(loadVault(root), pack, { maxNewSources: 5 });
  expect(pairs[0]?.page).toBe("wiki/entities/合成 公司 一.md");
  const doc = pairsDocument(pairs, pack, "2026-09-26T00:00:00.000Z");
  expect(new Ajv({ strict: true }).validate(pairsSchema, doc)).toBe(true);
});

test("a source cited on a standalone line is not a WL candidate", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1, [later(11, 1, 21), later(12, 1, 22)]);
  const { writeFileSync, readFileSync } = await import("node:fs");
  const page = `${root}/wiki/entities/synthetic-company-1.md`;
  writeFileSync(page, `${readFileSync(page, "utf8")}\n^[source:${sourceId(12)}@1#0-5]\n`);
  const pairs = buildWlPairs(loadVault(root), pack, { maxNewSources: 5 });
  expect(new Set(pairs.map((p) => p.candidate.source_id))).toEqual(new Set([sourceId(11)]));
});

test("pair identity also covers candidate title and availability", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const base = fixturePack(1, [later(11, 1, 21)]);
  const before = buildWlPairs(loadVault(root), base, { maxNewSources: 5 });
  const raw = JSON.parse(JSON.stringify(base.pack));
  const idx = raw.sources.findIndex((s: { id: string }) => s.id === sourceId(11));
  raw.sources[idx].title = "Renamed filing";
  raw.pack_hash = (await import("../../../src/wiki/source-pack.ts")).computePackHash(raw);
  const renamed = buildWlPairs(
    loadVault(root),
    (await import("../../../src/wiki/source-pack.ts")).loadSourcePack(raw),
    { maxNewSources: 5 },
  );
  expect(renamed[0]?.pair_id).not.toBe(before[0]?.pair_id);
});

test("an older version of a source whose newest version the page already cites is not a candidate", async () => {
  const root = vault();
  await generatedVault(root, 1);
  // Two versions of source 11, both newer than the page; the page cites version 2 by hand.
  const pack = fixturePack(1, [
    {
      n: 11,
      company: 1,
      text: "Version one.",
      version: "1",
      available_at: "2026-09-21T00:00:00.000Z",
    },
    {
      n: 11,
      company: 1,
      text: "Version two.",
      version: "2",
      available_at: "2026-09-22T00:00:00.000Z",
    },
    later(12, 1, 23),
  ]);
  const { writeFileSync, readFileSync } = await import("node:fs");
  const page = `${root}/wiki/entities/synthetic-company-1.md`;
  writeFileSync(page, `${readFileSync(page, "utf8")}\n^[source:${sourceId(11)}@2#0-7]\n`);
  const pairs = buildWlPairs(loadVault(root), pack, { maxNewSources: 5 });
  expect(
    new Set(pairs.map((p) => `${p.candidate.source_id}@${p.candidate.source_version}`)),
  ).toEqual(new Set([`${sourceId(12)}@1`]));
});
