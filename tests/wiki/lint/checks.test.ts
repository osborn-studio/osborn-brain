import { afterEach, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { lintChecks } from "../../../src/wiki/lint/checks.ts";
import { loadVault } from "../../../src/wiki/lint/vault.ts";
import { computePackHash, loadSourcePack } from "../../../src/wiki/source-pack.ts";
import { temporaryDirectory } from "../../fixtures/temporary-directory.ts";
import { companyId, sourceId } from "../../fixtures/wiki-source-pack.ts";
import { FIXTURE_TEXT, fixturePack, generatedVault } from "../../fixtures/wiki-vault.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const vault = () => {
  const root = temporaryDirectory("brain-wiki-lint-checks-");
  roots.push(root);
  return root;
};
const codes = (findings: { code: string }[]) => findings.map((f) => f.code).sort();
const edit = (root: string, rel: string, fn: (s: string) => string) => {
  const abs = path.join(root, rel);
  writeFileSync(abs, fn(readFileSync(abs, "utf8")));
};
const ENTITY = "wiki/entities/synthetic-company-1.md";
const THEME = "wiki/themes/financial-securities-ai.md";

test("a pristine generated vault has no findings", async () => {
  const root = vault();
  const { pack } = await generatedVault(root, 3);
  expect(lintChecks(loadVault(root), pack)).toEqual([]);
});

test("each structural defect yields its code", async () => {
  const root = vault();
  const { pack } = await generatedVault(root, 3);
  const run = () => lintChecks(loadVault(root), pack);

  edit(root, ENTITY, (s) => s.replace(/^confidence: .*\n/m, ""));
  expect(codes(run())).toEqual(["frontmatter_invalid"]);
  edit(root, ENTITY, (s) =>
    s.replace(
      /^generated_by: .*\n/m,
      'generated_by: "brain-wiki-generator/1.0"\nconfidence: "low"\n',
    ),
  );

  edit(root, ENTITY, (s) => s.replace(/^sources:\n( {2}- .*\n)+/m, "sources: []\n"));
  expect(codes(run())).toEqual(["no_sources", "sources_mismatch"]);
  edit(root, ENTITY, (s) => s.replace(/^sources: \[\]\n/m, `sources:\n  - "${sourceId(1)}@1"\n`));
  expect(run()).toEqual([]);

  edit(root, ENTITY, (s) => s.replace(/#(\d+)-(\d+)\]/, "#900000-900010]"));
  const unresolved = run();
  expect(codes(unresolved)).toContain("citation_unresolved");
  expect(unresolved[0]?.page).toBe(ENTITY);
  expect(unresolved[0]?.location).toMatch(/\^\[source:/);
});

test("stale evidence, links, orphans and theme backing", async () => {
  const root = vault();
  await generatedVault(root, 2);
  // Lint later, when the pack carries a newer version of source 1 and a new source for company 1.
  const pack = fixturePack(2, [
    {
      n: 1,
      company: 1,
      text: `${FIXTURE_TEXT(1)} Restated.`,
      version: "2",
      available_at: "2026-09-22T00:00:00.000Z",
    },
    { n: 9, company: 1, text: "Fresh filing.", available_at: "2026-09-23T00:00:00.000Z" },
  ]);
  const findings = lintChecks(loadVault(root), pack);
  // Three citations on the company page and one on the theme page point at version 1.
  expect(codes(findings)).toEqual([
    "citation_source_changed",
    "citation_source_changed",
    "citation_source_changed",
    "citation_source_changed",
    "stale_page",
  ]);
  expect(findings.find((f) => f.code === "stale_page")?.page).toBe(ENTITY);

  edit(root, ENTITY, (s) => `${s}\n参见 [[themes/financial-securities-ai]] 与 [[nowhere]]。\n`);
  expect(codes(lintChecks(loadVault(root), pack))).toContain("broken_link");
  expect(codes(lintChecks(loadVault(root), pack)).filter((c) => c === "broken_link")).toHaveLength(
    1,
  );

  // A company page whose entity left the pack is an orphan; a theme citing a source no
  // company page cites is unbacked.
  const raw = JSON.parse(JSON.stringify(pack.pack));
  raw.companies = raw.companies.filter((c: { entity_id: string }) => c.entity_id !== companyId(2));
  raw.sources = raw.sources.filter(
    (s: { entity_ids: string[] }) => !s.entity_ids.includes(companyId(2)),
  );
  raw.pack_hash = computePackHash(raw);
  const shrunk = loadSourcePack(raw);
  const after = lintChecks(loadVault(root), shrunk);
  expect(after.filter((f) => f.code === "orphan_page").map((f) => f.page)).toEqual([
    "wiki/entities/synthetic-company-2.md",
  ]);
  expect(
    after.some(
      (f) => f.code === "citation_unresolved" && f.page === "wiki/entities/synthetic-company-2.md",
    ),
  ).toBe(true);

  edit(root, "wiki/entities/synthetic-company-2.md", (s) => s.replace(/\^\[source:[^\]]*\]/g, ""));
  edit(root, THEME, (s) => `${s}\n未被公司页支撑。^[source:${sourceId(2)}@1#0-9]\n`);
  const themeFindings = lintChecks(loadVault(root), pack);
  expect(
    themeFindings.filter((f) => f.code === "theme_citation_unbacked").map((f) => f.page),
  ).toEqual([THEME]);
});

test("path-qualified wikilinks must match the path; only bare links fall back to the basename", async () => {
  const root = vault();
  const { pack } = await generatedVault(root, 1);
  edit(
    root,
    ENTITY,
    (s) =>
      `${s}\n[[synthetic-company-1]] [[entities/synthetic-company-1]] [[themes/synthetic-company-1]] [[wiki/entities/synthetic-company-1.md]]\n`,
  );
  const links = lintChecks(loadVault(root), pack).filter((f) => f.code === "broken_link");
  expect(links.map((f) => f.location)).toEqual(["themes/synthetic-company-1"]);
});

test("citations on their own line are still checked and count toward the declared sources", async () => {
  const root = vault();
  const { pack } = await generatedVault(root, 1);
  // A valid standalone citation: no finding at all (it is declared in sources already).
  edit(root, ENTITY, (s) => `${s}\n^[source:${sourceId(1)}@1#0-8]\n`);
  expect(lintChecks(loadVault(root), pack)).toEqual([]);
  // An out-of-range standalone citation is reported.
  edit(root, ENTITY, (s) => `${s}\n^[source:${sourceId(1)}@1#900000-900010]\n`);
  expect(codes(lintChecks(loadVault(root), pack))).toEqual(["citation_unresolved"]);
});

test("inbound links are resolved like targets before deciding orphans", async () => {
  const root = vault();
  const { pack } = await generatedVault(root, 1);
  const { writeFileSync } = await import("node:fs");
  const concept = `---\npage_id: "foo"\nsources: []\nconfidence: "low"\ngenerated_by: "owner"\ngenerated_at: "2026-09-25T00:00:00.000Z"\nlast_lint_at: null\n---\n\n# Foo\n`;
  writeFileSync(path.join(root, "wiki/concepts/foo.md"), concept);
  // A qualified link with the .md suffix points at it: not an orphan.
  edit(root, ENTITY, (s) => `${s}\n[[wiki/concepts/foo.md]]\n`);
  expect(codes(lintChecks(loadVault(root), pack))).toEqual([]);
  // A link to a different directory with the same basename does not count (and is itself broken).
  edit(root, ENTITY, (s) => s.replace("[[wiki/concepts/foo.md]]", "[[themes/foo]]"));
  expect(codes(lintChecks(loadVault(root), pack))).toEqual(["broken_link", "orphan_page"]);
});

test("a page linked only from index.md is not an orphan", async () => {
  const root = vault();
  const { pack } = await generatedVault(root, 1);
  const { writeFileSync, appendFileSync } = await import("node:fs");
  const concept = `---\npage_id: "bar"\nsources: []\nconfidence: "low"\ngenerated_by: "owner"\ngenerated_at: "2026-09-25T00:00:00.000Z"\nlast_lint_at: null\n---\n\n# Bar\n`;
  writeFileSync(path.join(root, "wiki/concepts/bar.md"), concept);
  expect(codes(lintChecks(loadVault(root), pack))).toEqual(["orphan_page"]);
  appendFileSync(path.join(root, "wiki/index.md"), "\n- [[concepts/bar]]\n");
  expect(codes(lintChecks(loadVault(root), pack))).toEqual([]);
});

test("a self-link does not rescue an orphan page", async () => {
  const root = vault();
  const { pack } = await generatedVault(root, 1);
  const { writeFileSync } = await import("node:fs");
  const concept = `---\npage_id: "baz"\nsources: []\nconfidence: "low"\ngenerated_by: "owner"\ngenerated_at: "2026-09-25T00:00:00.000Z"\nlast_lint_at: null\n---\n\n# Baz\n\n见 [[baz#Details]] 与 [[concepts/baz]]。\n\n## Details\n`;
  writeFileSync(path.join(root, "wiki/concepts/baz.md"), concept);
  expect(codes(lintChecks(loadVault(root), pack))).toEqual(["orphan_page"]);
});

test("malformed citation tokens are reported, not silently ignored", async () => {
  const root = vault();
  const { pack } = await generatedVault(root, 1);
  edit(
    root,
    ENTITY,
    (s) =>
      `${s}\n倒置区间。^[source:${sourceId(1)}@1#10-0]\n空区间。^[source:${sourceId(1)}@1#0-0]\n坏格式。^[source:not-a-uuid@1#0-5]\n`,
  );
  const findings = lintChecks(loadVault(root), pack);
  expect(codes(findings)).toEqual([
    "citation_unresolved",
    "citation_unresolved",
    "citation_unresolved",
  ]);
  expect(findings.map((f) => f.location)).toEqual([
    `^[source:${sourceId(1)}@1#10-0]`,
    `^[source:${sourceId(1)}@1#0-0]`,
    "^[source:not-a-uuid@1#0-5]",
  ]);
});

test("a generated theme page without inbound links is an orphan like any synthesis page", async () => {
  const root = vault();
  const { pack } = await generatedVault(root, 1);
  const { writeFileSync, readFileSync } = await import("node:fs");
  const index = path.join(root, "wiki/index.md");
  writeFileSync(
    index,
    readFileSync(index, "utf8").replace(/\n- \[\[themes\/financial-securities-ai\]\]\n/, "\n"),
  );
  expect(lintChecks(loadVault(root), pack).map((f) => [f.code, f.page])).toEqual([
    ["orphan_page", THEME],
  ]);
});

test("relative wikilinks resolve against the referring page for both link and orphan checks", async () => {
  const root = vault();
  const { pack } = await generatedVault(root, 1);
  const { writeFileSync } = await import("node:fs");
  const fm = (id: string) =>
    `---\npage_id: "${id}"\nsources: []\nconfidence: "low"\ngenerated_by: "owner"\ngenerated_at: "2026-09-25T00:00:00.000Z"\nlast_lint_at: null\n---\n\n`;
  writeFileSync(
    path.join(root, "wiki/concepts/a.md"),
    `${fm("a")}# A\n\n见 [[../themes/b]] 与 [[./a2]]。\n`,
  );
  writeFileSync(path.join(root, "wiki/concepts/a2.md"), `${fm("a2")}# A2\n`);
  writeFileSync(path.join(root, "wiki/themes/b.md"), `${fm("b")}# B\n\n回到 [[../concepts/a]]。\n`);
  const findings = lintChecks(loadVault(root), pack);
  expect(findings.filter((f) => f.code === "broken_link")).toEqual([]);
  expect(findings.filter((f) => f.code === "orphan_page").map((f) => f.page)).toEqual([]);
});

test("relative links from index.md resolve against the wiki root", async () => {
  const root = vault();
  const { pack } = await generatedVault(root, 1);
  const { writeFileSync, readFileSync } = await import("node:fs");
  const fm = `---\npage_id: "foo"\nsources: []\nconfidence: "low"\ngenerated_by: "owner"\ngenerated_at: "2026-09-25T00:00:00.000Z"\nlast_lint_at: null\n---\n\n# Foo\n`;
  writeFileSync(path.join(root, "wiki/themes/foo.md"), fm);
  const index = path.join(root, "wiki/index.md");
  writeFileSync(index, `${readFileSync(index, "utf8")}\n- [[./themes/foo]]\n`);
  expect(lintChecks(loadVault(root), pack).filter((f) => f.code === "orphan_page")).toEqual([]);
});

test("stale_page ignores older versions when the page already cites the newest one", async () => {
  const root = vault();
  await generatedVault(root, 1);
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
  ]);
  edit(
    root,
    ENTITY,
    (s) =>
      `${s.replace(/^sources:\n( {2}- .*\n)+/m, (m) => `${m}  - "${sourceId(11)}@2"\n`)}\n新版本。^[source:${sourceId(11)}@2#0-7]\n`,
  );
  expect(codes(lintChecks(loadVault(root), pack))).toEqual([]);
});

test("an explicit relative link that resolves to a missing root page is broken and rescues no orphan", async () => {
  const root = vault();
  const { pack } = await generatedVault(root, 1);
  const { writeFileSync } = await import("node:fs");
  const fm = `---\npage_id: "target"\nsources: []\nconfidence: "low"\ngenerated_by: "owner"\ngenerated_at: "2026-09-25T00:00:00.000Z"\nlast_lint_at: null\n---\n\n# Target\n`;
  writeFileSync(path.join(root, "wiki/themes/target.md"), fm);
  edit(root, ENTITY, (s) => `${s}\n见 [[../target]]。\n`);
  const findings = lintChecks(loadVault(root), pack);
  expect(findings.filter((f) => f.code === "broken_link").map((f) => f.location)).toEqual([
    "../target",
  ]);
  expect(findings.filter((f) => f.code === "orphan_page").map((f) => f.page)).toEqual([
    "wiki/themes/target.md",
  ]);
});
