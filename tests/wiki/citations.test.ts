import { expect, test } from "bun:test";
import {
  byteSpan,
  extractCitations,
  formatCitation,
  parseCitation,
  resolveCitation,
} from "../../src/wiki/citations.ts";

const SOURCE_ID = "11111111-2222-4333-8444-555555555555";

test("byteSpan locates the first byte-exact occurrence and preserves BOM/CRLF offsets", () => {
  expect(byteSpan("hello world", "world")).toEqual({ start: 6, end: 11 });
  // 中文 3 bytes each; the BOM is 3 bytes and CRLF stays 2 bytes.
  expect(byteSpan("﻿营收增长\r\n净利润下降", "净利润")).toEqual({ start: 17, end: 26 });
  expect(byteSpan("😀 exact 😀 exact", "exact")).toEqual({ start: 5, end: 10 });
  expect(byteSpan("abc abc", "abc")).toEqual({ start: 0, end: 3 });
  expect(byteSpan("hello", "")).toBeNull();
  expect(byteSpan("hello", "missing")).toBeNull();
  // No normalization: a different Unicode form is a different quote.
  expect(byteSpan("café", "café")).toBeNull();
});

test("formatCitation and parseCitation round-trip and reject malformed input", () => {
  const citation = formatCitation({
    source_id: SOURCE_ID,
    source_version: "3",
    start: 17,
    end: 26,
  });
  expect(citation).toBe(`^[source:${SOURCE_ID}@3#17-26]`);
  expect(parseCitation(citation)).toEqual({
    source_id: SOURCE_ID,
    source_version: "3",
    start: 17,
    end: 26,
  });
  for (const bad of [
    `^[source:${SOURCE_ID}@3#26-17]`,
    `^[source:${SOURCE_ID}@0#1-2]`,
    `^[source:${SOURCE_ID}@3#01-2]`,
    `^[source:not-a-uuid@3#1-2]`,
    `[source:${SOURCE_ID}@3#1-2]`,
    `^[source:${SOURCE_ID}@3#1-1]`,
  ])
    expect(parseCitation(bad)).toBeNull();
});

test("extractCitations lists every citation in document order", () => {
  const markdown = `# T\n\nA.^[source:${SOURCE_ID}@1#0-5]^[source:${SOURCE_ID}@2#6-11]\n\nB.^[source:${SOURCE_ID}@1#12-20]\n`;
  expect(extractCitations(markdown).map((c) => `${c.source_version}:${c.start}-${c.end}`)).toEqual([
    "1:0-5",
    "2:6-11",
    "1:12-20",
  ]);
});

test("resolveCitation returns the cited bytes or null for unknown or out-of-range references", () => {
  const sources = new Map([[`${SOURCE_ID}@1`, "﻿营收增长\r\n净利润下降"]]);
  const lookup = (id: string, version: string) => sources.get(`${id}@${version}`) ?? null;
  expect(
    resolveCitation(lookup, { source_id: SOURCE_ID, source_version: "1", start: 17, end: 26 }),
  ).toBe("净利润");
  expect(
    resolveCitation(lookup, { source_id: SOURCE_ID, source_version: "2", start: 17, end: 26 }),
  ).toBeNull();
  expect(
    resolveCitation(lookup, { source_id: SOURCE_ID, source_version: "1", start: 17, end: 999 }),
  ).toBeNull();
  // A span that cuts a multi-byte character is not a valid citation.
  expect(
    resolveCitation(lookup, { source_id: SOURCE_ID, source_version: "1", start: 18, end: 26 }),
  ).toBeNull();
});
