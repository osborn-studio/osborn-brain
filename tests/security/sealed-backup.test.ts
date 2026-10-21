import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createBackup, restoreBackup, verifyBackup } from "../../src/local-console/backup.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import { ContentSeal, isSealedFile, setActiveSeal } from "../../src/security/content-seal.ts";
import { FileKeyStore } from "../../src/security/key-store.ts";
import { scanForNeedles } from "../../src/security/surface-scan.ts";
import { machineFixture } from "../fixtures/machine-pipeline.ts";
import { runWorker } from "../fixtures/machine-worker.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BODY = "SENTINEL-BODY-d41d8cd98f00";
const cleanups: (() => void)[] = [];
afterEach(() => {
  setActiveSeal(null);
  for (const clean of cleanups.splice(0).reverse()) clean();
});
const later = (fn: () => void) => cleanups.push(fn);

async function host(sealed: boolean) {
  const keysRoot = temporaryDirectory("brain-bk-keys-");
  later(() => rmSync(keysRoot, { recursive: true, force: true }));
  const keys = new FileKeyStore({ dir: path.join(keysRoot, "user-keys"), allowCreate: true });
  if (sealed) setActiveSeal(new ContentSeal(keys));
  const f = machineFixture(later, {
    user: USER,
    body: `# T\r\n😀 Exact evidence. ${BODY}\r\n`,
    sealedIntake: true,
    journalSource: false,
    runtimeLayout: true,
  });
  await runWorker(f);
  writeFileSync(
    path.join(f.root, "config", "local-console.json"),
    JSON.stringify({ schema_version: 1, port: 43127, concurrency: 1 }),
    { mode: 0o600 },
  );
  const backups = path.join(f.base, "backups-out");
  mkdirSync(backups, { mode: 0o700 });
  const make = () =>
    createBackup({
      databasePath: path.join(f.root, "brain.sqlite"),
      store: f.store,
      snapshotRoot: path.join(f.root, "sources"),
      artifactRoot: path.join(f.root, "artifacts"),
      configFiles: [path.join(f.root, "config", "local-console.json")],
      backupRoot: backups,
      faultDomain: "internal_disk",
    });
  return { f, keys, make, backups };
}

test("a sealed host produces a v2 cipher manifest whose payload hashes cover ciphertext only", async () => {
  const { f, make, backups } = await host(true);
  const { manifest, manifestPath } = make();
  expect(manifest.manifest_version).toBe(2);
  expect(manifest.cipher).toBe(true);
  expect(verifyBackup(manifestPath).backup_id).toBe(manifest.backup_id);
  // The whole backup tree holds no plaintext of the article.
  expect(scanForNeedles([backups], [BODY, "Exact evidence"])).toEqual([]);
  const raw = manifest.entries.find((e) => e.path.endsWith("/snapshot/raw"));
  expect(raw?.byte_size).toBeGreaterThan(30);
  expect(isSealedFile(readFileSync(path.join(path.dirname(manifestPath), raw?.path ?? "")))).toBe(
    true,
  );
  // Restore round trip: the restored database opens with the same keys and reads its content.
  const target = path.join(f.base, "restored");
  const restored = restoreBackup(manifestPath, target);
  expect(restored.manifest.cipher).toBe(true);
  const store = new LocalConsoleStore({
    path: path.join(target, "brain.sqlite"),
    snapshots: path.join(target, "sources"),
  });
  later(() => store.close());
  const version = store.versions()[0];
  expect(JSON.parse(version?.snapshot_json ?? "{}").source_key).toContain(`pa-machine:${USER}`);
});

test("an unsealed host keeps the v1 manifest, and a damaged or swapped sealed payload is refused", async () => {
  const plain = await host(false);
  const { manifest } = plain.make();
  expect(manifest.manifest_version).toBe(1);
  expect(manifest.cipher).toBeUndefined();
  setActiveSeal(null);
  const sealed = await host(true);
  const made = sealed.make();
  const dir = path.dirname(made.manifestPath);
  const raw = made.manifest.entries.find((e) => e.path.endsWith("/snapshot/raw"));
  const file = path.join(dir, raw?.path ?? "");
  const original = readFileSync(file);
  writeFileSync(file, Buffer.concat([original.subarray(0, original.length - 1), Buffer.from([0])]));
  expect(() => verifyBackup(made.manifestPath)).toThrow();
  // Claiming v1 for a cipher database (or v2 for a plain one) is an integrity mismatch.
  writeFileSync(file, original);
  const tampered = JSON.parse(readFileSync(made.manifestPath, "utf8"));
  writeFileSync(
    made.manifestPath,
    JSON.stringify({ ...tampered, manifest_version: 1, cipher: undefined }),
  );
  expect(() => verifyBackup(made.manifestPath)).toThrow();
});

test("key material can never be part of a backup", async () => {
  const { f, make } = await host(true);
  mkdirSync(path.join(f.root, "sources", "user-keys"), { mode: 0o700 });
  writeFileSync(path.join(f.root, "sources", "user-keys", "1.key"), Buffer.alloc(32, 7), {
    mode: 0o600,
  });
  expect(() => make()).toThrow();
  rmSync(path.join(f.root, "sources", "user-keys"), { recursive: true });
  writeFileSync(path.join(f.root, "artifacts", "x.key.cms"), "k", { mode: 0o600 });
  expect(() => make()).toThrow();
});

test("a plaintext source with identical bytes beside a sealed one does not break the backup", async () => {
  const { f, make } = await host(true);
  const bytes = Buffer.from(`# T\r\n😀 Exact evidence. ${BODY}\r\n`);
  await f.store.ingestBytes({
    bytes,
    locator: path.join(f.root, "intake", "local-copy.md"),
    sourceKey: "local:same-article",
  });
  const { manifest, manifestPath } = make();
  expect(manifest.cipher).toBe(true);
  expect(verifyBackup(manifestPath).backup_id).toBe(manifest.backup_id);
});
