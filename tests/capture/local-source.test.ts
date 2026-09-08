import { afterEach, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  classifySnapshots,
  hashBytes,
  snapshotLocalSource,
  verifySnapshot,
} from "../../src/capture/local-source.ts";

const roots: string[] = [];
test("pinned intake rejects changed bytes and oversized input before publishing any snapshot", async () => {
  const f = await fixture();
  const input = {
    ...f,
    allowlist: [f.source],
    sourceKey: "ima:fixture",
    expectedRawSha256: hashBytes(f.bytes),
    maxBytes: 100,
  };
  await writeFile(f.locator, "changed after metadata inspection");
  await expect(snapshotLocalSource(input)).rejects.toThrow("source_changed");
  expect(await readdir(f.snapshots)).toEqual([]);
  await writeFile(f.locator, f.bytes);
  await expect(snapshotLocalSource({ ...input, maxBytes: 1 })).rejects.toThrow("source_too_large");
  expect(await readdir(f.snapshots)).toEqual([]);
  const snapshot = await snapshotLocalSource(input);
  expect(verifySnapshot(f.snapshots, snapshot)).toEqual(f.bytes);
});
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = realpathSync(await mkdtemp(path.join(tmpdir(), "brain-local-source-")));
  roots.push(root);
  const source = path.join(root, "source");
  const snapshots = path.join(root, "snapshots");
  await mkdir(source);
  await mkdir(snapshots);
  const locator = path.join(source, "article.md");
  const bytes = Buffer.from("# Fixture\r\n原文\r\n", "utf8");
  await writeFile(locator, bytes);
  return { root, source, snapshots, locator, bytes };
}
test("snapshot preserves exact bytes and UTF-8 metadata without changing the source", async () => {
  const f = await fixture();
  const result = await snapshotLocalSource({ ...f, allowlist: [f.source], sourceKey: "fixture:1" });
  expect(await readFile(result.raw_path)).toEqual(f.bytes);
  expect(await readFile(f.locator)).toEqual(f.bytes);
  expect(await readdir(f.source)).toEqual(["article.md"]);
  expect(result.utf8).toBe("valid");
  expect(result.source_completeness).toBe("unknown");
  expect(classifySnapshots(f.snapshots, new Set()).map((item) => item.kind)).toEqual(["orphan"]);
});
test("rename reuse preserves the original manifest and still rejects altered snapshot metadata", async () => {
  const f = await fixture();
  const input = { ...f, allowlist: [f.source], sourceKey: "fixture:1" };
  const first = await snapshotLocalSource(input);
  const manifestPath = path.join(path.dirname(first.raw_path), "manifest.json");
  const manifest = await readFile(manifestPath);
  const reservations = await readdir(f.snapshots);
  const moved = path.join(f.source, "renamed.md");
  await rename(f.locator, moved);
  const reused = await snapshotLocalSource({ ...input, locator: moved }, [first]);
  expect(reused).toEqual(first);
  expect(await readdir(f.snapshots)).toEqual(reservations);
  expect(await readFile(manifestPath)).toEqual(manifest);
  expect(verifySnapshot(f.snapshots, reused)).toEqual(f.bytes);
  expect(() => verifySnapshot(f.snapshots, { ...first, locator: moved })).toThrow(
    "snapshot_manifest_mismatch",
  );
  expect(await readFile(moved)).toEqual(f.bytes);
});

test("reuse requires both the stable source key and bytes and retains earlier publications", async () => {
  const f = await fixture();
  const input = { ...f, allowlist: [f.source], sourceKey: "fixture:1" };
  const first = await snapshotLocalSource(input);
  const other = await snapshotLocalSource({ ...input, sourceKey: "fixture:2" }, [first]);
  expect(other.raw_path).not.toBe(first.raw_path);
  const changedBytes = Buffer.from("# Changed synthetic fixture\n");
  await writeFile(f.locator, changedBytes);
  const changed = await snapshotLocalSource(input, [first, other]);
  expect(changed.raw_path).not.toBe(first.raw_path);
  expect(changed.raw_path).not.toBe(other.raw_path);
  expect(await readdir(f.snapshots)).toHaveLength(3);
  expect(verifySnapshot(f.snapshots, first)).toEqual(f.bytes);
  expect(verifySnapshot(f.snapshots, other)).toEqual(f.bytes);
  expect(verifySnapshot(f.snapshots, changed)).toEqual(changedBytes);
  expect(await readFile(f.locator)).toEqual(changedBytes);
});
test("rejects escaping file and directory symlinks and a missing volume without creating it", async () => {
  const f = await fixture();
  const outside = path.join(f.root, "outside.md");
  await writeFile(outside, "outside fixture");
  await symlink(outside, path.join(f.source, "escape.md"));
  await symlink(f.root, path.join(f.source, "escape-dir"));
  for (const locator of [
    path.join(f.source, "escape.md"),
    path.join(f.source, "escape-dir/outside.md"),
  ]) {
    await expect(
      snapshotLocalSource({ ...f, locator, allowlist: [f.source], sourceKey: "fixture:1" }),
    ).rejects.toThrow("source_not_allowed");
  }
  const missing = path.join(f.root, "unmounted", "vault");
  await expect(
    snapshotLocalSource({
      ...f,
      locator: path.join(missing, "a.md"),
      allowlist: [missing],
      sourceKey: "fixture:1",
    }),
  ).rejects.toThrow();
  expect(await readdir(f.root)).not.toContain("unmounted");
  expect(await readdir(f.snapshots)).toEqual([]);
});
test("crashes before and after rename classify pending and orphan files without publishing a version", async () => {
  for (const point of ["before_rename", "after_rename"] as const) {
    const f = await fixture();
    await expect(
      snapshotLocalSource({
        ...f,
        allowlist: [f.source],
        sourceKey: "fixture:1",
        checkpoint: (at) => {
          if (at === point) throw new Error("crash");
        },
      }),
    ).rejects.toThrow("crash");
    expect(classifySnapshots(f.snapshots, new Set()).map((item) => item.kind)).toEqual([
      point === "before_rename" ? "interrupted_snapshot" : "orphan",
    ]);
    expect(await readFile(f.locator)).toEqual(f.bytes);
  }
});

test("invalid UTF-8 remains byte-exact and corrupted published data fails hash verification", async () => {
  const f = await fixture();
  const bytes = Buffer.from([0xff, 0xfe, 0x41]);
  await writeFile(f.locator, bytes);
  const snapshot = await snapshotLocalSource({
    ...f,
    allowlist: [f.source],
    sourceKey: "fixture:invalid-utf8",
  });
  expect(snapshot.utf8).toBe("invalid");
  expect(verifySnapshot(f.snapshots, snapshot)).toEqual(bytes);
  await writeFile(snapshot.raw_path, "corrupt fixture snapshot");
  expect(() => verifySnapshot(f.snapshots, snapshot)).toThrow("snapshot_hash_mismatch");
  expect(classifySnapshots(f.snapshots, new Set([snapshot.raw_path]))[0]?.kind).toBe("unavailable");
  expect(await readFile(f.locator)).toEqual(bytes);
});

test("pending paths and snapshot roots overlapping sources are rejected", async () => {
  const f = await fixture();
  await expect(
    snapshotLocalSource({
      ...f,
      snapshots: f.source,
      allowlist: [f.source],
      sourceKey: "fixture:1",
    }),
  ).rejects.toThrow("source_runtime_overlap");
  const snapshot = await snapshotLocalSource({
    ...f,
    allowlist: [f.source],
    sourceKey: "fixture:1",
  });
  expect(() =>
    verifySnapshot(f.snapshots, {
      ...snapshot,
      raw_path: snapshot.raw_path.replace("/snapshot/", "/pending/"),
    }),
  ).toThrow("snapshot_not_published");
  await rm(path.dirname(snapshot.raw_path), { recursive: true });
  expect(classifySnapshots(f.snapshots, new Set([snapshot.raw_path]))[0]?.kind).toBe("unavailable");
  expect(await readFile(f.locator)).toEqual(f.bytes);
});
