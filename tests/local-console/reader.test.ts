import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ArtifactStore } from "../../src/local-console/artifacts.ts";
import { ArticleReader } from "../../src/local-console/reader.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});
async function fixture() {
  const root = temporaryDirectory("brain-reader-");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["source", "snapshots", "artifacts"])
    mkdirSync(path.join(root, name), { mode: 0o700 });
  const locator = path.join(root, "source", "synthetic.md");
  writeFileSync(locator, "# Synthetic\n<script>Never execute</script>");
  const store = new LocalConsoleStore({
    path: path.join(root, "brain.sqlite"),
    snapshots: path.join(root, "snapshots"),
  });
  cleanup.push(() => store.close());
  const ids = await store.ingest({
    locator,
    allowlist: [path.dirname(locator)],
    sourceKey: "reader-fixture",
  });
  const artifacts = new ArtifactStore({
    artifactRoot: path.join(root, "artifacts"),
    sourceRoots: [path.dirname(locator)],
  });
  let reads = 0;
  artifacts.read = () => {
    reads++;
    throw new Error("must_not_read_unregistered_artifact");
  };
  return { reader: new ArticleReader(store, artifacts), ids, locator, reads: () => reads };
}

test("Reader rejects paths, traversal, URLs, malformed IDs and non-string input before artifact access", async () => {
  const f = await fixture();
  for (const id of [
    f.locator,
    "../artifact.json",
    "art_../secrets",
    "file:///tmp/a",
    "https://example.com",
    "%2e%2e%2f",
    `art_${"a".repeat(64)}/../x`,
    `art_${"a".repeat(64)}\0`,
    "cnt_invalid",
    "ver_invalid",
    "",
    null,
    {},
    1,
  ])
    expect(() => f.reader.read(id as string)).toThrow("invalid_read_id");
  expect(f.reads()).toBe(0);
});

test("Reader never probes disk for syntactically valid but unregistered or pending IDs", async () => {
  const f = await fixture();
  for (const id of [f.ids.canonical_id, f.ids.version_id, `art_${"a".repeat(64)}`])
    expect(() => f.reader.read(id)).toThrow("artifact_unavailable");
  expect(f.reads()).toBe(0);
});
