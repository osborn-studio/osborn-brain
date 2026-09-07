import { afterEach, describe, expect, it } from "bun:test";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import Ajv from "ajv";
import { parse } from "yaml";

import canonicalNoteSchema from "../../config/canonical-note.schema.json" with { type: "json" };
import canonicalTombstoneSchema from "../../config/canonical-tombstone.schema.json" with {
  type: "json",
};

import {
  type CanonicalRegistry,
  createCanonicalObject,
  createEmptyCanonicalRegistry,
  deleteCanonicalObject,
  mergeCanonicalObjects,
  moveCanonicalObject,
  parseCanonicalId,
  renameCanonicalObject,
} from "../../src/domain/canonical-identity.ts";
import {
  type CanonicalContentSnapshot,
  materializeCanonicalMarkdown,
  renderCanonicalMarkdown,
} from "../../src/materialization/markdown-materializer.ts";

const ALPHA = parseCanonicalId("cnt_01J00000000000000000000000");
const BETA = parseCanonicalId("cnt_01J00000000000000000000001");
const goldenPath = path.join(import.meta.dir, "../fixtures/golden/materialized-alpha.md");
const temporaryDirectories: string[] = [];
const ajv = new Ajv({ allErrors: true, strict: true });
const validateCanonicalNote = ajv.compile(canonicalNoteSchema);
const validateCanonicalTombstone = ajv.compile(canonicalTombstoneSchema);

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function alphaContent(): CanonicalContentSnapshot {
  return {
    canonicalId: ALPHA,
    objectType: "decision",
    title: "Alpha Decision",
    maturity: "developing",
    reviewState: "approved",
    confidence: "high",
    sensitivity: "internal",
    providerPolicy: "local_only",
    effectiveDate: "2026-07-18",
    createdAt: "2026-07-18T10:00:00.000Z",
    provenance: [
      {
        sourceEventId: "evt_01J00000000000000000000000",
        channel: "manual",
        sourceUrl: "fixture://project_decision/alpha",
        capturedAt: "2026-07-18T10:00:00.000Z",
      },
    ],
    related: [],
    body: "# Alpha Decision\n\nA deterministic generated body.\n",
  };
}

function betaContent(): CanonicalContentSnapshot {
  return {
    ...alphaContent(),
    canonicalId: BETA,
    title: "Beta Decision",
    createdAt: "2026-07-18T10:01:00.000Z",
    provenance: [
      {
        sourceEventId: "evt_01J00000000000000000000001",
        channel: "manual",
        sourceUrl: "fixture://project_decision/beta",
        capturedAt: "2026-07-18T10:01:00.000Z",
      },
    ],
    body: "# Beta Decision\n\nThis body must disappear after merge.\n",
  };
}

function activeRegistry(): CanonicalRegistry {
  let registry = createCanonicalObject(createEmptyCanonicalRegistry(), {
    canonicalId: ALPHA,
    objectType: "decision",
    path: "decisions/alpha.md",
    slug: "decisions/alpha",
    occurredAt: "2026-07-18T10:00:00.000Z",
  });
  registry = createCanonicalObject(registry, {
    canonicalId: BETA,
    objectType: "decision",
    path: "decisions/beta.md",
    slug: "decisions/beta",
    occurredAt: "2026-07-18T10:01:00.000Z",
  });
  return registry;
}

async function createRoots(): Promise<{ root: string; raw: string; output: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "osborn-materializer-test-"));
  temporaryDirectories.push(root);
  const raw = path.join(root, "raw");
  const output = path.join(root, "generated");
  await mkdir(raw);
  return { root, raw, output };
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function parseFrontmatter(markdown: string): unknown {
  const closing = markdown.indexOf("\n---\n", 4);
  if (!markdown.startsWith("---\n") || closing === -1) throw new Error("Missing frontmatter");
  return parse(markdown.slice(4, closing));
}

describe("Markdown materializer", () => {
  it("renders byte-identical canonical Markdown matching the golden file", async () => {
    const object = activeRegistry().objects.find((candidate) => candidate.canonicalId === ALPHA);
    if (!object) throw new Error("Missing alpha object");
    const expected = await readFile(goldenPath, "utf8");

    expect(renderCanonicalMarkdown(object, alphaContent())).toBe(expected);
    expect(renderCanonicalMarkdown(object, alphaContent())).toBe(expected);
    expect(validateCanonicalNote(parseFrontmatter(expected))).toBe(true);
  });

  it("is idempotent and refuses to overlap or modify a raw source root", async () => {
    const roots = await createRoots();
    const rawPath = path.join(roots.raw, "source.md");
    const rawContent = "RAW SOURCE — MUST REMAIN BYTE IDENTICAL\n";
    await writeFile(rawPath, rawContent, { flag: "wx" });
    const registry = activeRegistry();
    const options = {
      outputRoot: roots.output,
      rawSourceRoots: [roots.raw],
      registry,
      contents: [alphaContent(), betaContent()],
      sourceEventOffset: 2,
      sensitiveSourcesEnabled: false,
    } as const;

    const first = await materializeCanonicalMarkdown(options);
    const firstAlpha = await readFile(path.join(roots.output, "decisions/alpha.md"), "utf8");
    const second = await materializeCanonicalMarkdown(options);
    const secondAlpha = await readFile(path.join(roots.output, "decisions/alpha.md"), "utf8");

    expect(second).toEqual(first);
    expect(secondAlpha).toBe(firstAlpha);
    expect(await readFile(rawPath, "utf8")).toBe(rawContent);

    const generatedAlphaPath = path.join(roots.output, "decisions/alpha.md");
    await writeFile(generatedAlphaPath, "MANUAL CHANGE — MUST NOT BE OVERWRITTEN\n");
    await expect(materializeCanonicalMarkdown(options)).rejects.toThrow(
      "Refusing to overwrite unowned or modified output",
    );
    expect(await readFile(generatedAlphaPath, "utf8")).toBe(
      "MANUAL CHANGE — MUST NOT BE OVERWRITTEN\n",
    );
    await expect(
      materializeCanonicalMarkdown({ ...options, outputRoot: roots.raw }),
    ).rejects.toThrow("overlaps a raw source root");
    const nestedRawOutput = path.join(roots.raw, "must-not-be-created");
    await expect(
      materializeCanonicalMarkdown({ ...options, outputRoot: nestedRawOutput }),
    ).rejects.toThrow("overlaps a raw source root");
    expect(await exists(nestedRawOutput)).toBe(false);
    expect(await readFile(rawPath, "utf8")).toBe(rawContent);
  });

  it("moves renamed output and replaces merged/deleted content with content-free tombstones", async () => {
    const roots = await createRoots();
    const initial = activeRegistry();
    await materializeCanonicalMarkdown({
      outputRoot: roots.output,
      rawSourceRoots: [roots.raw],
      registry: initial,
      contents: [alphaContent(), betaContent()],
      sourceEventOffset: 2,
      sensitiveSourcesEnabled: false,
    });

    let changed = renameCanonicalObject(initial, {
      canonicalId: ALPHA,
      newSlug: "decisions/alpha-renamed",
      occurredAt: "2026-07-18T10:02:00.000Z",
    });
    changed = moveCanonicalObject(changed, {
      canonicalId: ALPHA,
      newPath: "archive/alpha-renamed.md",
      occurredAt: "2026-07-18T10:03:00.000Z",
    });
    changed = mergeCanonicalObjects(changed, {
      survivorId: ALPHA,
      loserId: BETA,
      occurredAt: "2026-07-18T10:04:00.000Z",
    });
    await materializeCanonicalMarkdown({
      outputRoot: roots.output,
      rawSourceRoots: [roots.raw],
      registry: changed,
      contents: [alphaContent(), betaContent()],
      sourceEventOffset: 5,
      sensitiveSourcesEnabled: false,
    });

    expect(await exists(path.join(roots.output, "decisions/alpha.md"))).toBe(false);
    expect(await exists(path.join(roots.output, "decisions/beta.md"))).toBe(false);
    expect(await exists(path.join(roots.output, "archive/alpha-renamed.md"))).toBe(true);
    const betaTombstone = await readFile(path.join(roots.output, `.tombstones/${BETA}.md`), "utf8");
    expect(betaTombstone).toContain(`merged_into: "${ALPHA}"`);
    expect(betaTombstone).not.toContain("This body must disappear");
    expect(validateCanonicalTombstone(parseFrontmatter(betaTombstone))).toBe(true);

    changed = deleteCanonicalObject(changed, {
      canonicalId: ALPHA,
      occurredAt: "2026-07-18T10:05:00.000Z",
    });
    const deletedManifest = await materializeCanonicalMarkdown({
      outputRoot: roots.output,
      rawSourceRoots: [roots.raw],
      registry: changed,
      contents: [alphaContent(), betaContent()],
      sourceEventOffset: 6,
      sensitiveSourcesEnabled: false,
    });

    expect(await exists(path.join(roots.output, "archive/alpha-renamed.md"))).toBe(false);
    expect(deletedManifest.files.map((file) => file.kind)).toEqual(["tombstone", "tombstone"]);
    const alphaTombstone = await readFile(
      path.join(roots.output, `.tombstones/${ALPHA}.md`),
      "utf8",
    );
    expect(alphaTombstone).not.toContain("A deterministic generated body");
  });

  it("blocks secret-like content before any output is written", async () => {
    const roots = await createRoots();
    const [alpha] = activeRegistry().objects;
    if (!alpha) throw new Error("Missing alpha object");

    await expect(
      materializeCanonicalMarkdown({
        outputRoot: roots.output,
        rawSourceRoots: [roots.raw],
        registry: { objects: [alpha], aliases: [] },
        contents: [
          {
            ...alphaContent(),
            body: "# Unsafe\n\n-----BEGIN PRIVATE KEY-----\nredacted fixture value\n",
          },
        ],
        sourceEventOffset: 1,
        sensitiveSourcesEnabled: false,
      }),
    ).rejects.toThrow("secret-like content");
    expect(await exists(roots.output)).toBe(false);
  });

  it("refuses to follow an output-directory symlink into a raw source", async () => {
    const roots = await createRoots();
    const rawEscapePath = path.join(roots.raw, "escape.md");
    const registry = activeRegistry();
    await materializeCanonicalMarkdown({
      outputRoot: roots.output,
      rawSourceRoots: [roots.raw],
      registry,
      contents: [alphaContent(), betaContent()],
      sourceEventOffset: 2,
      sensitiveSourcesEnabled: false,
    });
    await symlink(roots.raw, path.join(roots.output, "linked"));
    const moved = moveCanonicalObject(registry, {
      canonicalId: ALPHA,
      newPath: "linked/escape.md",
      occurredAt: "2026-07-18T10:02:00.000Z",
    });

    await expect(
      materializeCanonicalMarkdown({
        outputRoot: roots.output,
        rawSourceRoots: [roots.raw],
        registry: moved,
        contents: [alphaContent(), betaContent()],
        sourceEventOffset: 3,
        sensitiveSourcesEnabled: false,
      }),
    ).rejects.toThrow("Generated output parent is unsafe");
    expect(await exists(rawEscapePath)).toBe(false);
  });
});
