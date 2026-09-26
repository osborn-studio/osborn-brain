import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  initWikiLayer,
  templatePath,
  validateWikiFrontmatter,
  WIKI_DIRECTORIES,
  WIKI_LAYER_VERSION,
  WIKI_ROOT_FILES,
  WikiLayerError,
} from "../../src/wiki/layout.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const vault = () => {
  const root = temporaryDirectory("brain-wiki-vault-");
  roots.push(root);
  return root;
};
const now = () => "2026-09-25T10:00:00.000Z";

test("layout constants match the contract", () => {
  expect(WIKI_LAYER_VERSION).toBe("brain-wiki-layer/1.0");
  expect([...WIKI_DIRECTORIES]).toEqual([
    "entities",
    "themes",
    "concepts",
    "comparisons",
    "queries",
  ]);
  expect([...WIKI_ROOT_FILES]).toEqual(["SCHEMA.md", "index.md", "log.md"]);
});

test("init creates the empty layer once and is idempotent", () => {
  const root = vault();
  const first = initWikiLayer({ vaultRoot: root, now });
  expect(first.wiki_root).toBe(path.join(root, "wiki"));
  expect(first.created).toEqual([
    "wiki",
    "wiki/SCHEMA.md",
    "wiki/comparisons",
    "wiki/concepts",
    "wiki/entities",
    "wiki/index.md",
    "wiki/log.md",
    "wiki/queries",
    "wiki/themes",
  ]);
  expect(first.existing).toEqual([]);
  for (const dir of WIKI_DIRECTORIES)
    expect(lstatSync(path.join(root, "wiki", dir)).isDirectory()).toBe(true);
  expect(readFileSync(path.join(root, "wiki", "SCHEMA.md"), "utf8")).toBe(
    readFileSync(templatePath("SCHEMA.md"), "utf8"),
  );
  const log = readFileSync(path.join(root, "wiki", "log.md"), "utf8");
  expect(log.startsWith(readFileSync(templatePath("log.md"), "utf8"))).toBe(true);
  expect(log.trimEnd().split("\n").at(-1)).toBe(
    `- ${now()} init wiki layer (${WIKI_LAYER_VERSION})`,
  );
  const second = initWikiLayer({ vaultRoot: root, now: () => "2026-09-26T00:00:00.000Z" });
  expect(second.created).toEqual([]);
  expect(second.existing).toEqual(first.created);
  expect(readFileSync(path.join(root, "wiki", "log.md"), "utf8")).toBe(log);
  // Nothing outside wiki/ is touched.
  expect(readdirSync(root)).toEqual(["wiki"]);
});

test("existing files are never overwritten and an existing log is not appended to", () => {
  const root = vault();
  mkdirSync(path.join(root, "wiki"));
  writeFileSync(path.join(root, "wiki", "index.md"), "owner edited\n");
  writeFileSync(
    path.join(root, "wiki", "log.md"),
    "# mine\n- 2026-01-01T00:00:00.000Z owner note\n",
  );
  const result = initWikiLayer({ vaultRoot: root, now });
  expect(result.existing).toEqual(["wiki", "wiki/index.md", "wiki/log.md"]);
  expect(readFileSync(path.join(root, "wiki", "index.md"), "utf8")).toBe("owner edited\n");
  expect(readFileSync(path.join(root, "wiki", "log.md"), "utf8")).toBe(
    "# mine\n- 2026-01-01T00:00:00.000Z owner note\n",
  );
  expect(result.created).toContain("wiki/SCHEMA.md");
});

test("invalid vault roots are refused before anything is written", () => {
  expect(() => initWikiLayer({ vaultRoot: "relative/vault", now })).toThrow(
    new WikiLayerError("invalid_vault_root"),
  );
  const root = vault();
  expect(() => initWikiLayer({ vaultRoot: path.join(root, "missing"), now })).toThrow(
    new WikiLayerError("invalid_vault_root"),
  );
  const real = path.join(root, "real");
  mkdirSync(real);
  symlinkSync(real, path.join(root, "link"));
  expect(() => initWikiLayer({ vaultRoot: path.join(root, "link"), now })).toThrow(
    new WikiLayerError("invalid_vault_root"),
  );
  // A real directory reached through a symlinked ancestor is refused too.
  mkdirSync(path.join(real, "vault"));
  expect(() => initWikiLayer({ vaultRoot: path.join(root, "link", "vault"), now })).toThrow(
    new WikiLayerError("invalid_vault_root"),
  );
  expect(existsSync(path.join(real, "vault", "wiki"))).toBe(false);
  expect(existsSync(path.join(real, "wiki"))).toBe(false);
  writeFileSync(path.join(real, "wiki"), "not a directory");
  expect(() => initWikiLayer({ vaultRoot: real, now })).toThrow(
    new WikiLayerError("wiki_root_conflict"),
  );
});

test("every shipped template validates for its kind", () => {
  for (const kind of WIKI_DIRECTORIES) {
    const markdown = readFileSync(templatePath(`${kind}/_template.md`), "utf8");
    expect(validateWikiFrontmatter(kind, markdown)).toMatchObject({ ok: true });
  }
  expect(validateWikiFrontmatter("themes", readFileSync(templatePath("index.md"), "utf8")).ok).toBe(
    true,
  );
});

test("frontmatter validation names the missing or malformed fields without echoing the body", () => {
  const base = [
    "---",
    'entity_id: "ent_1"',
    "lei: null",
    "tickers: []",
    'sources: ["src_1@2"]',
    'confidence: "high"',
    'generated_by: "owner"',
    'generated_at: "2026-09-25T00:00:00.000Z"',
    "last_lint_at: null",
    "---",
    "",
    "# secret body text",
  ];
  const doc = (edit: (lines: string[]) => string[]) => edit([...base]).join("\n");
  expect(
    validateWikiFrontmatter(
      "entities",
      doc((l) => l),
    ),
  ).toMatchObject({ ok: true });
  const missing = validateWikiFrontmatter(
    "entities",
    doc((l) => l.filter((x) => !x.startsWith("entity_id"))),
  );
  expect(missing).toMatchObject({ ok: false, errors: ["entity_id: required"] });
  const badConfidence = validateWikiFrontmatter(
    "entities",
    doc((l) => l.map((x) => (x.startsWith("confidence") ? 'confidence: "certain"' : x))),
  );
  expect(badConfidence).toMatchObject({
    ok: false,
    errors: ["confidence: must be high, medium or low"],
  });
  const badSource = validateWikiFrontmatter(
    "entities",
    doc((l) => l.map((x) => (x.startsWith("sources") ? 'sources: ["no-version"]' : x))),
  );
  expect(badSource).toMatchObject({
    ok: false,
    errors: ["sources: entries must look like source_id@version"],
  });
  const badTickers = validateWikiFrontmatter(
    "entities",
    doc((l) => l.map((x) => (x.startsWith("tickers") ? 'tickers: "AAPL"' : x))),
  );
  expect(badTickers).toMatchObject({ ok: false, errors: ["tickers: must be an array of strings"] });
  for (const bad of [missing, badConfidence, badSource, badTickers])
    expect(JSON.stringify(bad)).not.toContain("secret body");
  expect(validateWikiFrontmatter("entities", "no frontmatter")).toMatchObject({
    ok: false,
    errors: ["frontmatter: missing"],
  });
  const themePage = validateWikiFrontmatter(
    "themes",
    doc((l) => l),
  );
  expect(themePage).toMatchObject({ ok: false, errors: ["page_id: required"] });
});

test("a dangling symlink inside wiki/ is refused instead of being followed outside the owned area", () => {
  const root = vault();
  mkdirSync(path.join(root, "wiki"));
  const outside = path.join(root, "outside.md");
  symlinkSync(outside, path.join(root, "wiki", "index.md"));
  expect(() => initWikiLayer({ vaultRoot: root, now })).toThrow(
    new WikiLayerError("wiki_root_conflict"),
  );
  expect(existsSync(outside)).toBe(false);
  // A directory entry that is a symlink is refused too, in a fresh vault.
  const root2 = vault();
  mkdirSync(path.join(root2, "wiki"));
  const elsewhere = path.join(root2, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, path.join(root2, "wiki", "entities"));
  expect(() => initWikiLayer({ vaultRoot: root2, now })).toThrow(
    new WikiLayerError("wiki_root_conflict"),
  );
  expect(readdirSync(elsewhere)).toEqual([]);
});

test("frontmatter validation survives YAML aliases and CRLF line endings", () => {
  const alias =
    '---\npage_id: *missing\nsources: []\nconfidence: "low"\ngenerated_by: "owner"\ngenerated_at: "2026-09-25T00:00:00.000Z"\nlast_lint_at: null\n---\n\nbody\n';
  expect(validateWikiFrontmatter("themes", alias)).toEqual({
    ok: false,
    errors: ["frontmatter: invalid yaml"],
  });
  const crlf = readFileSync(templatePath("themes/_template.md"), "utf8").replace(/\n/g, "\r\n");
  expect(validateWikiFrontmatter("themes", crlf)).toMatchObject({ ok: true });
});

test("a directory where a root file belongs is a conflict, not an existing file", () => {
  const root = vault();
  mkdirSync(path.join(root, "wiki"));
  mkdirSync(path.join(root, "wiki", "index.md"));
  expect(() => initWikiLayer({ vaultRoot: root, now })).toThrow(
    new WikiLayerError("wiki_root_conflict"),
  );
});

test("timestamps must be real instants, not just well-shaped strings", () => {
  const page = (generatedAt: string, lastLintAt: string | null) =>
    [
      "---",
      'page_id: "t"',
      "sources: []",
      'confidence: "low"',
      'generated_by: "owner"',
      `generated_at: "${generatedAt}"`,
      `last_lint_at: ${lastLintAt === null ? "null" : `"${lastLintAt}"`}`,
      "---",
      "",
    ].join("\n");
  expect(validateWikiFrontmatter("themes", page("2026-99-99T99:99:99.999Z", null))).toEqual({
    ok: false,
    errors: ["generated_at: must be a millisecond UTC ISO timestamp"],
  });
  expect(validateWikiFrontmatter("themes", page("2026-02-30T00:00:00.000Z", null))).toEqual({
    ok: false,
    errors: ["generated_at: must be a millisecond UTC ISO timestamp"],
  });
  expect(
    validateWikiFrontmatter("themes", page("2026-09-25T00:00:00.000Z", "2026-13-01T00:00:00.000Z")),
  ).toEqual({
    ok: false,
    errors: ["last_lint_at: must be a millisecond UTC ISO timestamp or null"],
  });
  expect(
    validateWikiFrontmatter("themes", page("2026-09-25T00:00:00.000Z", "2026-09-25T01:02:03.004Z")),
  ).toMatchObject({ ok: true });
});
