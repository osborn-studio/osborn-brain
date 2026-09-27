import { afterEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createBackup } from "../../src/local-console/backup.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

// The Mac's daily pull runs from launchd, which macOS TCC keeps off the external SSD holding this
// repository. The verifier therefore ships as a single bundled file installed outside the repo.
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function backupFixture() {
  const root = temporaryDirectory("brain-verifier-");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["snapshots", "artifacts", "backups"])
    mkdirSync(path.join(root, dir), { mode: 0o700 });
  const databasePath = path.join(root, "brain.sqlite");
  const store = new LocalConsoleStore({
    path: databasePath,
    snapshots: path.join(root, "snapshots"),
  });
  cleanup.push(() => store.close());
  writeFileSync(path.join(root, "artifacts", "a.json"), "{}", { mode: 0o600 });
  const backup = createBackup({
    databasePath,
    snapshotRoot: path.join(root, "snapshots"),
    artifactRoot: path.join(root, "artifacts"),
    store,
    configFiles: [],
    backupRoot: path.join(root, "backups"),
    faultDomain: "internal_disk",
  });
  return { root, manifestPath: backup.manifestPath, backupId: backup.manifest.backup_id };
}

async function bundledVerifier(root: string) {
  const built = await Bun.build({
    entrypoints: [new URL("../../ops/cloud/backup-verifier.ts", import.meta.url).pathname],
    target: "bun",
  });
  expect(built.success).toBe(true);
  const [output] = built.outputs;
  if (!output) throw new Error("bundle produced no output");
  const outside = path.join(root, "installed");
  mkdirSync(outside, { mode: 0o700 });
  const file = path.join(outside, "backup-verifier.js");
  writeFileSync(file, await output.text(), { mode: 0o644 });
  return file;
}

test("the bundled verifier runs outside the repository and applies Brain's verifyBackup", async () => {
  const f = backupFixture();
  const verifier = await bundledVerifier(f.root);
  const ok = Bun.spawnSync(
    [process.execPath, "--no-env-file", verifier, "verify", f.manifestPath],
    { cwd: f.root },
  );
  expect(ok.exitCode).toBe(0);
  expect(JSON.parse(ok.stdout.toString()).backup_id).toBe(f.backupId);

  const dir = path.dirname(f.manifestPath);
  const artifact = readdirSync(path.join(dir, "artifacts"))[0] ?? "";
  const target = path.join(dir, "artifacts", artifact);
  chmodSync(target, 0o600);
  copyFileSync(target, `${target}.orig`);
  rmSync(`${target}.orig`);
  writeFileSync(target, "tampered", { mode: 0o600 });
  const bad = Bun.spawnSync(
    [process.execPath, "--no-env-file", verifier, "verify", f.manifestPath],
    { cwd: f.root },
  );
  expect(bad.exitCode).not.toBe(0);
  expect(bad.stdout.toString()).toContain("integrity_mismatch");
}, 30_000);

test("the verifier refuses unknown commands and missing arguments", async () => {
  const f = backupFixture();
  const verifier = await bundledVerifier(f.root);
  for (const args of [[], ["restore", f.manifestPath], ["verify"]]) {
    const result = Bun.spawnSync([process.execPath, "--no-env-file", verifier, ...args]);
    expect(result.exitCode).toBe(2);
  }
}, 30_000);
