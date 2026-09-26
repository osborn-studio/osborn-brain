import { expect, test } from "bun:test";
import { computePackHash, loadSourcePack, WikiGeneratorError } from "../../src/wiki/source-pack.ts";
import { companyId, sourceId, syntheticPack } from "../fixtures/wiki-source-pack.ts";

function required<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error("missing_fixture");
  return value;
}
const pack = () =>
  syntheticPack({
    companies: 2,
    sources: [
      {
        n: 2,
        company: 1,
        text: "Second filing. Revenue grew 12% year over year.",
        available_at: "2026-09-02T00:00:00.000Z",
      },
      {
        n: 1,
        company: 1,
        text: "First filing. The company launched an AI assistant.",
        available_at: "2026-09-01T00:00:00.000Z",
      },
      { n: 3, company: 2, text: "Other company filing." },
    ],
  });

const expectCode = (value: unknown, code: WikiGeneratorError["code"]) => {
  expect(() => loadSourcePack(value)).toThrow(WikiGeneratorError);
  try {
    loadSourcePack(value);
  } catch (error) {
    expect((error as WikiGeneratorError).code).toBe(code);
  }
};

test("loads a valid pack and indexes companies and sources", () => {
  const loaded = loadSourcePack(JSON.parse(JSON.stringify(pack())));
  expect(loaded.pack.companies).toHaveLength(2);
  expect(loaded.company(companyId(1))?.names_en[0]).toBe("Synthetic Company 1");
  expect(loaded.source(sourceId(3), "1")?.title).toBe("Synthetic filing 3");
  expect(loaded.source(sourceId(3), "2")).toBeNull();
  // Sorted by available_at then id, regardless of pack order.
  expect(loaded.sourcesFor(companyId(1)).map((s) => s.id)).toEqual([sourceId(1), sourceId(2)]);
  expect(loaded.sourcesFor(companyId(9))).toEqual([]);
  expect(loaded.text(sourceId(1), "1")).toContain("AI assistant");
  expect(loaded.text(sourceId(1), "9")).toBeNull();
});

test("computePackHash is independent of key order and ignores pack_hash itself", () => {
  const a = pack();
  const reordered = JSON.parse(
    JSON.stringify(Object.fromEntries([...Object.entries(a).reverse(), ["pack_hash", "x"]])),
  );
  expect(computePackHash(reordered)).toBe(a.pack_hash);
  expect(computePackHash({ ...a, producer_commit: "1234567" })).not.toBe(a.pack_hash);
});

test("rejects schema violations, integrity failures and non-public records", () => {
  expectCode({ ...pack(), schema_version: "2.0" }, "pack_schema");
  expectCode({ ...pack(), extra: true }, "pack_schema");
  expectCode("not an object", "pack_schema");
  const tampered = pack();
  tampered.sources[0] = { ...required(tampered.sources[0]), raw_text: "changed text" };
  expectCode({ ...tampered, pack_hash: computePackHash(tampered) }, "pack_integrity");
  expectCode({ ...pack(), pack_hash: "0".repeat(64) }, "pack_integrity");
  const withPermission = pack();
  withPermission.sources[0] = {
    ...required(withPermission.sources[0]),
    permission: "private",
  } as never;
  // An unknown field is a schema violation before anything else: nothing non-public can be described.
  expectCode({ ...withPermission, pack_hash: computePackHash(withPermission) }, "pack_schema");
  const privateType = pack();
  privateType.sources[0] = { ...required(privateType.sources[0]), source_type: "NOTE" };
  expectCode({ ...privateType, pack_hash: computePackHash(privateType) }, "pack_not_public");
  const controlled = pack();
  controlled.sources[0] = { ...required(controlled.sources[0]), origin_type: "s4_controlled_copy" };
  expectCode({ ...controlled, pack_hash: computePackHash(controlled) }, "pack_not_public");
});

test("sourcesFor orders chronologically, not lexicographically", () => {
  const loaded = loadSourcePack(
    JSON.parse(
      JSON.stringify(
        syntheticPack({
          companies: 1,
          sources: [
            { n: 1, company: 1, text: "later in UTC", available_at: "2026-09-01T20:00:00.000Z" },
            // 01:00 at +08:00 on the 2nd is 17:00Z on the 1st: earlier, although it sorts later as text.
            {
              n: 2,
              company: 1,
              text: "earlier with offset",
              available_at: "2026-09-02T01:00:00.000+08:00",
            },
            {
              n: 3,
              company: 1,
              text: "same instant, higher precision",
              available_at: "2026-09-01T20:00:00.000000Z",
            },
          ],
        }),
      ),
    ),
  );
  expect(loaded.sourcesFor(companyId(1)).map((s) => s.id)).toEqual([
    sourceId(2),
    sourceId(1),
    sourceId(3),
  ]);
});

test("rejects duplicate source versions and sources bound to unknown companies", () => {
  const dup = pack();
  dup.sources.push({ ...required(dup.sources[0]) });
  expectCode({ ...dup, pack_hash: computePackHash(dup) }, "pack_integrity");
  const orphan = pack();
  orphan.sources[0] = { ...required(orphan.sources[0]), entity_ids: [companyId(7)] };
  expectCode({ ...orphan, pack_hash: computePackHash(orphan) }, "pack_integrity");
});

// Cross-repo golden: OsbornAlpha src/lib/research/wiki/source-pack.test.ts pins the same value.
test("computePackHash matches the cross-repo golden", () => {
  expect(
    computePackHash({
      schema_name: "alpha-wiki-source-pack",
      schema_version: "1.0",
      generated_at: "2026-09-26T00:00:00.000Z",
      producer_commit: "abcdef1",
      entity_table_version: "0".repeat(64),
      pack_hash: "ignored",
      companies: [
        {
          entity_id: "aaaaaaaa-0000-4000-8000-000000000001",
          names_en: ["Golden Co"],
          names_zh: ["金"],
          aliases: [],
          home_market: "US",
          lei: null,
          tickers: ["GLD"],
          cohort: "g",
        },
      ],
      sources: [
        {
          id: "bbbbbbbb-0000-4000-8000-000000000001",
          source_version: "1",
          source_type: "FILING",
          origin_type: null,
          title: "T",
          url: null,
          author: null,
          published_at: null,
          event_time: null,
          available_at: "2026-09-01T00:00:00.000Z",
          market: "US",
          trust_level: "HIGH",
          entity_ids: ["aaaaaaaa-0000-4000-8000-000000000001"],
          cluster_id: null,
          cluster_first: null,
          content_hash: "c".repeat(64),
          raw_text: 'héllo 世界 "q"',
        },
      ],
    }),
  ).toBe("132f65c918af34b7beb1c51dc46e3466d75f683455842b487965acbcf2421092");
});
