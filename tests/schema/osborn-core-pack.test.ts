import { describe, expect, it } from "bun:test";
import path from "node:path";

import canonicalNoteSchema from "../../config/canonical-note.schema.json" with { type: "json" };
import osbornCorePack from "../../schema-packs/osborn-core-v1/pack.json" with { type: "json" };
import { loadCanonicalFixtureCorpus } from "../../src/fixtures/canonical-fixtures.ts";
import {
  assertOsbornCorePackContract,
  OSBORN_CANONICAL_TYPES,
  OSBORN_TYPE_MAPPINGS,
  planGeneratedFixtureBackfill,
} from "../../src/schema/osborn-core-pack.ts";

const fixtureRoot = path.resolve(import.meta.dir, "../../fixtures/canonical");

describe("osborn-core-v1 schema pack", () => {
  it("maps the exact canonical enum to a standalone, non-overlapping frozen gbrain pack", () => {
    const contract = assertOsbornCorePackContract(osbornCorePack, canonicalNoteSchema);

    expect(contract.name).toBe("osborn-core-v1");
    expect(contract.version).toBe("1.0.0");
    expect(contract.gbrainMinVersion).toBe("0.42.62.0");
    expect(contract.extends).toBeNull();
    expect(contract.canonicalTypes).toEqual(OSBORN_CANONICAL_TYPES);
    expect(contract.canonicalTypes as readonly string[]).toEqual(
      canonicalNoteSchema.properties.type.enum.toSorted(),
    );
    expect(contract.pathPrefixes).toEqual(OSBORN_TYPE_MAPPINGS.map(({ prefix }) => prefix));
    expect(new Set(contract.pathPrefixes).size).toBe(OSBORN_CANONICAL_TYPES.length);
    expect(contract.aliasCount).toBe(0);
    expect(contract.linkTypeCount).toBe(0);
    expect(contract.frontmatterLinkCount).toBe(0);
    expect(contract.warnings).toEqual([]);
    expect(contract.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("keeps extraction and expert routing opt-in and explicit", () => {
    expect(OSBORN_TYPE_MAPPINGS).toEqual([
      {
        extractable: true,
        expertRouting: false,
        prefix: "sources/",
        primitive: "media",
        type: "source",
      },
      {
        extractable: false,
        expertRouting: true,
        prefix: "people/",
        primitive: "entity",
        type: "person",
      },
      {
        extractable: false,
        expertRouting: true,
        prefix: "companies/",
        primitive: "entity",
        type: "company",
      },
      {
        extractable: true,
        expertRouting: false,
        prefix: "theses/",
        primitive: "concept",
        type: "thesis",
      },
      {
        extractable: false,
        expertRouting: false,
        prefix: "evidence/",
        primitive: "annotation",
        type: "evidence",
      },
      {
        extractable: false,
        expertRouting: false,
        prefix: "decisions/",
        primitive: "temporal",
        type: "decision",
      },
      {
        extractable: false,
        expertRouting: false,
        prefix: "verbatim/",
        primitive: "media",
        type: "verbatim",
      },
      {
        extractable: false,
        expertRouting: false,
        prefix: "daily/",
        primitive: "temporal",
        type: "daily",
      },
    ]);
  });

  it("plans a reversible backfill for all generated fixtures without mutating sources", async () => {
    const corpus = await loadCanonicalFixtureCorpus(fixtureRoot);
    const originals = corpus.map(({ content }) => content);
    const plan = planGeneratedFixtureBackfill(corpus);

    expect(plan).toHaveLength(40);
    expect(new Set(plan.map(({ sourcePath }) => sourcePath)).size).toBe(40);
    expect(plan.every(({ generatedOnly }) => generatedOnly)).toBe(true);
    expect(plan.every(({ baselineContent }) => !/^type:/m.test(baselineContent))).toBe(true);
    expect(
      plan.every(({ sourcePath, expectedType }) =>
        OSBORN_TYPE_MAPPINGS.some(
          ({ type, prefix }) => type === expectedType && sourcePath.startsWith(prefix),
        ),
      ),
    ).toBe(true);
    expect(corpus.map(({ content }) => content)).toEqual(originals);
    expect(plan.map(({ sourcePath }) => sourcePath)).toEqual(
      plan.map(({ sourcePath }) => sourcePath).toSorted(),
    );
  });

  it("refuses non-fixture provenance and unsafe output paths", async () => {
    const [fixture] = await loadCanonicalFixtureCorpus(fixtureRoot);
    if (!fixture) throw new Error("Fixture corpus is empty");
    const [provenance] = fixture.frontmatter.provenance;
    if (!provenance) throw new Error("Fixture provenance is empty");
    const unsafe = {
      ...fixture,
      path: "../escape.md",
      frontmatter: {
        ...fixture.frontmatter,
        provenance: [
          {
            ...provenance,
            source_url: "https://example.invalid/private",
          },
        ],
      },
    };

    expect(() => planGeneratedFixtureBackfill([unsafe])).toThrow(
      /unsafe generated fixture path.*not generated-only/,
    );
  });
});
