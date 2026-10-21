import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { hashBytes } from "../../src/capture/local-source.ts";
import { runSealMigration } from "../../src/cli/brain-seal-migrate.ts";
import { MachineBudget, type MachineBudgetConfig } from "../../src/cloud-machine/budget.ts";
import { MachineWorker } from "../../src/cloud-machine/worker.ts";
import { createBackup, restoreBackup, verifyBackup } from "../../src/local-console/backup.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import { ContentSeal, setActiveSeal } from "../../src/security/content-seal.ts";
import { checkSchema } from "../../src/security/encryption-surface.ts";
import { EraseOpStore } from "../../src/security/erase.ts";
import { FileKeyStore } from "../../src/security/key-store.ts";
import { runStartupChecks, StartupError } from "../../src/security/startup-guard.ts";
import { scanForNeedles } from "../../src/security/surface-scan.ts";
import { TombstoneLog } from "../../src/security/tombstone-log.ts";
import { A, B, eraseHarness, opId } from "../fixtures/erase-harness.ts";
import { machineFixture } from "../fixtures/machine-pipeline.ts";
import { runWorker } from "../fixtures/machine-worker.ts";

// The host-rebuild drill of spec 7.4 in miniature (HOST-REBUILD.md "Per-user sealing and erase"):
// two owners with two budgets -> plaintext-to-sealed migration -> erase one owner with a crash in
// the middle -> backup + restore -> sentinel assertions on every encrypted surface including the
// artifacts and the backup archive -> stale watermark refused -> normal start.
const BODY_A = "SENTINEL-OWNER-A-7a52c1e9d03b";
const BODY_B = "SENTINEL-OWNER-B-3f9e8d2c6a14";
const SUMMARY = "SENTINEL-SUMMARY-b81d04e7f2a6";
const cleanups: (() => void)[] = [];
afterEach(() => {
  setActiveSeal(null);
  for (const clean of cleanups.splice(0).reverse()) clean();
});
const later = (fn: () => void) => cleanups.push(fn);
const budget = (id: string): MachineBudgetConfig => ({
  id,
  model: "deepseek-flash",
  limit_micro_cny: 900_000_000,
  input_micro_cny_per_million: 1_000_000,
  output_micro_cny_per_million: 1_000_000,
  input_token_ceiling: 1000,
  tariff_version: "synthetic",
  tariff_source: "https://synthetic.test/tariff",
});

test("two owners -> migrate -> erase one (fault injected) -> restore -> sentinels -> watermark -> normal start", async () => {
  // ---- plaintext host with two owners, two budgets, one article each -------------------------
  const f = machineFixture(later, {
    user: A,
    body: `# A\r\n😀 Exact evidence. ${BODY_A}\r\n`,
    summary: SUMMARY,
    sealedIntake: true,
    journalSource: false,
    runtimeLayout: true,
  });
  const budgets = new Map<string, MachineBudget>([
    [A, new MachineBudget(f.store, budget("budget-a"), A)],
    [B, new MachineBudget(f.store, budget("budget-b"), B)],
  ]);
  const owners = [
    { user: A, maxJobs: 5 },
    { user: B, maxJobs: 5 },
  ];
  const second = structuredClone(f.source);
  const idB = "22222222-2222-4222-8222-222222222222";
  second.job_id = idB;
  second.job.id = idB;
  second.user_id = B;
  second.job.user_id = B;
  second.body = `# B\r\n😀 Exact evidence. ${BODY_B}\r\n`;
  second.pins = {
    ...second.pins,
    saved_id: idB,
    item_id: idB,
    revision_id: idB,
    body_hash: hashBytes(second.body),
  };
  const processor = { budgets: (user: string) => budgets.get(user) };
  await runWorker(f, false, { owners, processor });
  await runWorker(f, false, { owners, processor, source: second });
  const jobsBefore = f.store.listJobs(100).length;
  f.store.setPaused(true);
  f.store.close();
  expect(scanForNeedles([f.root], [BODY_A, BODY_B]).length).toBeGreaterThan(0); // plaintext era

  // ---- migration to the sealed store -----------------------------------------------------------
  const dataDir = path.join(f.base, "data");
  mkdirSync(dataDir, { mode: 0o700 });
  const keysDir = path.join(dataDir, "user-keys");
  const common = ["--runtime-root", f.root];
  expect(runSealMigration(["build", ...common, "--keys-dir", keysDir]).exitCode).toBe(0);
  expect(runSealMigration(["verify", ...common, "--keys-dir", keysDir]).exitCode).toBe(0);
  expect(runSealMigration(["switch", ...common]).exitCode).toBe(0);
  const destroyed = runSealMigration(["destroy", ...common, "--scan", f.root, "--scan", dataDir]);
  expect(destroyed.exitCode).toBe(0);
  expect(scanForNeedles([f.base], [BODY_A, BODY_B, SUMMARY])).toEqual([]);

  // ---- the sealed host: keys, ledger, erase machinery over the same key directory -----------------
  const h = eraseHarness(later, { keysDir });
  setActiveSeal(new ContentSeal(h.keys));
  const store = new LocalConsoleStore({
    path: path.join(f.root, "brain.sqlite"),
    snapshots: path.join(f.root, "sources"),
  });
  later(() => store.close());
  expect(store.listJobs(100).length).toBe(jobsBefore);
  expect(h.keys.versions(A)).toEqual([1]);
  expect(h.keys.versions(B)).toEqual([1]);
  expect(checkSchema(new Database(path.join(f.root, "brain.sqlite"), { readonly: true }))).toEqual(
    [],
  );
  const versionA = store.versions().find((v) => v.snapshot_json.includes(`pa-machine:${A}:`));
  const versionB = store.versions().find((v) => v.snapshot_json.includes(`pa-machine:${B}:`));
  const grant = (version: string) =>
    store.appendBridgeRecord("source_access", version, {
      version_id: version,
      allowed: true,
      valid_until: new Date(Date.now() + 600_000).toISOString(),
    });
  grant(versionA?.version_id ?? "");
  grant(versionB?.version_id ?? "");
  expect(store.readSource(versionA?.version_id ?? "")?.toString()).toContain(BODY_A);
  expect(store.readSource(versionB?.version_id ?? "")?.toString()).toContain(BODY_B);

  // ---- erase owner A: crash after the keys are destroyed, then resume -------------------------------
  h.request(A, 1);
  h.setCheckpoint((point) => {
    if (point === "after_1") throw new Error("crash");
  });
  await expect(h.runner.erase(A)).rejects.toThrow("crash");
  expect(h.ops.isErasing(A)).toBe(true);
  expect(h.keys.exists(A)).toBe(false);
  // The worker skips the tenant while the op is unfinished.
  const guarded = new MachineWorker({
    owners,
    store,
    isErasing: (user) => h.ops.isErasing(user),
    request: async (input) => ({ ok: true, user_id: input.user_id, job: null, events: [] }),
    process: async () => {},
  });
  await guarded.tick();
  h.setCheckpoint(undefined);
  await h.runner.resume(opId(1));
  expect(h.ops.isErasing(A)).toBe(false);
  expect(h.ledger.records.filter((r) => r.namespace === "brain")).toHaveLength(1);

  // ---- global enumeration and recovery survive an erased tenant; the other owner keeps ingesting ------
  store.recoverSnapshots();
  expect(store.versions().map((v) => v.version_id)).toEqual([versionB?.version_id ?? ""]);
  expect(store.erasedVersions().map((v) => v.version_id)).toEqual([versionA?.version_id ?? ""]);
  expect(store.erasedVersions()[0]?.availability).toBe("unavailable");
  const fresh = await store.ingestBytes({
    bytes: Buffer.from(`# next\n${BODY_B} second article`),
    locator: path.join(f.root, "intake", "next.enc"),
    sourceKey: `pa-machine:${B}:next:rev`,
  });
  expect(fresh.version_id).toMatch(/^ver_/);
  expect(store.versions()).toHaveLength(2);

  // ---- every encrypted surface of A is unreadable, B's is intact ----------------------------------
  expect(() => store.readSource(versionA?.version_id ?? "")).toThrow("seal_key_unavailable");
  expect(store.readSource(versionB?.version_id ?? "")?.toString()).toContain(BODY_B);
  const artifactJobs = store.listJobs(100).filter((j) => j.stage === "commit_result");
  const readable = artifactJobs.map((j) => {
    try {
      return store.readResult(j.job_id);
    } catch {
      return "unreadable";
    }
  });
  expect(readable.filter((r) => r === "unreadable")).toHaveLength(1);
  expect(readable.filter((r) => r?.startsWith("art_"))).toHaveLength(1);

  // ---- backup, restore, scan ---------------------------------------------------------------------------
  writeFileSync(
    path.join(f.root, "config", "local-console.json"),
    JSON.stringify({ schema_version: 1, port: 43127, concurrency: 1 }),
    { mode: 0o600 },
  );
  const backups = path.join(f.base, "backups-out");
  mkdirSync(backups, { mode: 0o700 });
  const { manifestPath, manifest } = createBackup({
    databasePath: path.join(f.root, "brain.sqlite"),
    store,
    snapshotRoot: path.join(f.root, "sources"),
    artifactRoot: path.join(f.root, "artifacts"),
    configFiles: [path.join(f.root, "config", "local-console.json")],
    backupRoot: backups,
    faultDomain: "internal_disk",
  });
  expect(manifest.cipher).toBe(true);
  expect(verifyBackup(manifestPath).manifest_version).toBe(2);
  const restoredRoot = path.join(f.base, "restored");
  restoreBackup(manifestPath, restoredRoot);
  const surfaces = [f.root, backups, restoredRoot, dataDir];
  // Nothing of either owner, nor the analysis text, is readable anywhere - archive and artifacts included.
  expect(
    scanForNeedles(
      surfaces.filter((p) => p !== dataDir),
      [BODY_A, BODY_B, SUMMARY],
    ),
  ).toEqual([]);
  // The key directory holds no content either; A's escrow copy and key are gone, B's remains.
  expect(h.keys.exists(A)).toBe(false);
  expect(h.keys.exists(B)).toBe(true);

  // ---- restore of an older host: the watermark refuses, then the right log is accepted --------------
  const session = path.join(h.root, "restore-session.json");
  writeFileSync(
    session,
    JSON.stringify({ restored_at: "2026-10-21T00:00:00Z", backup_id: manifest.backup_id }),
  );
  const olderLog = new TombstoneLog(path.join(h.root, "older-tombstones.log"));
  const startup = (tombstones: TombstoneLog) => ({
    ops: h.ops,
    keys: h.keys,
    tombstones,
    ledger: h.ledger.client,
    restoreSessionFile: session,
    owners: [B],
    hasData: () => true,
  });
  await expect(runStartupChecks(startup(olderLog))).rejects.toBeInstanceOf(StartupError);
  expect(await Bun.file(session).exists()).toBe(true);
  // A discontinuous chain is refused as well.
  const broken = new TombstoneLog(path.join(h.root, "broken.log"));
  writeFileSync(broken.file, `${h.tombstones.contents()}{"garbage":true}\n`);
  await expect(runStartupChecks(startup(broken))).rejects.toMatchObject({
    code: "restore_watermark_failed",
  });
  // The erased user's key cannot be imported back from an old escrow copy.
  expect(() => h.keys.importKey(A, 1, Buffer.alloc(32, 9))).toThrow("seal_user_erased");
  expect((await runStartupChecks(startup(h.tombstones))).watermark).toEqual({
    local_entries: 1,
    ledger_entries: 1,
  });
  expect(await Bun.file(session).exists()).toBe(false);

  // ---- normal start on the restored store: the remaining owner is served, the erased one is gone -----
  setActiveSeal(new ContentSeal(h.keys));
  const restored = new LocalConsoleStore({
    path: path.join(restoredRoot, "brain.sqlite"),
    snapshots: path.join(restoredRoot, "sources"),
  });
  later(() => restored.close());
  restored.setPaused(false);
  const worker = new MachineWorker({
    owners: [{ user: B, maxJobs: 5 }],
    store: restored,
    isErasing: (user) => new EraseOpStore(h.ops.dir).isErasing(user),
    request: async (input) => ({ ok: true, user_id: input.user_id, job: null, events: [] }),
    process: async () => {},
  });
  expect(await worker.tick()).toBe("empty");
  expect((await runStartupChecks({ ...startup(h.tombstones), owners: [B] })).fenced).toEqual([]);
  rmSync(session, { force: true });
});
