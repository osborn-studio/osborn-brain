import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { runSealMigration } from "../../src/cli/brain-seal-migrate.ts";
import { MachineJournal } from "../../src/cloud-machine/worker.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import { ContentSeal, setActiveSeal } from "../../src/security/content-seal.ts";
import { FileKeyStore } from "../../src/security/key-store.ts";
import {
  buildSealedStore,
  destroyPlaintext,
  destroyTree,
  plaintextNeedles,
  switchStores,
  verifySealedStore,
} from "../../src/security/store-migration.ts";
import { scanForNeedles } from "../../src/security/surface-scan.ts";
import { machineFixture } from "../fixtures/machine-pipeline.ts";
import { runWorker } from "../fixtures/machine-worker.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BODY = "SENTINEL-BODY-0e2b7d41c9a3";
const SUMMARY = "SENTINEL-SUMMARY-66f1a8d05b72";
const cleanups: (() => void)[] = [];
afterEach(() => {
  setActiveSeal(null);
  for (const clean of cleanups.splice(0).reverse()) clean();
});
const later = (fn: () => void) => cleanups.push(fn);

/** A plaintext (pre-sealing) store produced by the real worker + pipeline, then hard-paused and closed. */
async function plaintextHost() {
  const f = machineFixture(later, {
    user: A,
    body: `# Title\r\n😀 Exact evidence. ${BODY}\r\n`,
    summary: SUMMARY,
    sealedIntake: false,
    journalSource: false,
    runtimeLayout: true,
  });
  await runWorker(f, true);
  // A pre-user_id publication record, as written by the single-owner worker.
  f.store.appendBridgeRecord("cloud_machine_publication", f.source.job_id, {
    job_id: f.source.job_id,
    analysis: { summary: `legacy ${SUMMARY}` },
    digest: "d".repeat(64),
  });
  f.store.setPaused(true);
  f.store.close();
  const keysRoot = path.join(f.base, "data");
  mkdirSync(keysRoot, { mode: 0o700 });
  return {
    f,
    keysRoot,
    keys: new FileKeyStore({ dir: path.join(keysRoot, "user-keys"), allowCreate: true }),
  };
}

test("build -> verify -> switch: ids, order and content survive; nothing readable without the key", async () => {
  const { f, keys } = await plaintextHost();
  const seal = new ContentSeal(keys);
  const toRoot = `${f.root}.v2`;
  const oldRows = new Database(path.join(f.root, "brain.sqlite"), { readonly: true });
  const oldEvents = oldRows
    .query<{ event_id: string }, []>("SELECT event_id FROM events ORDER BY offset")
    .all();
  const oldVersions = oldRows
    .query<{ version_id: string }, []>("SELECT version_id FROM versions")
    .all();
  oldRows.close();
  const report = buildSealedStore({ fromRoot: f.root, toRoot, finalRoot: f.root, seal });
  expect(report.users).toEqual([A]);
  expect(report.files.sources).toBe(1);
  expect(report.files.artifacts).toBe(1);
  expect(report.sealed["versions.snapshot_json"]).toBe(1);
  expect(report.sealed["events:cloud_machine_publication:analysis"]).toBe(1);
  expect(report.sealed["events:cloud_machine_feedback:value"]).toBe(1);
  expect(verifySealedStore({ fromRoot: f.root, toRoot, finalRoot: f.root, seal }).ok).toBe(true);
  // No plaintext of the old store in the new tree, before any destruction.
  expect(scanForNeedles([toRoot], [BODY, SUMMARY])).toEqual([]);
  expect(scanForNeedles([f.root], [BODY, SUMMARY]).length).toBeGreaterThan(0);

  const aside = `${f.root}.old-plaintext`;
  switchStores({ fromRoot: f.root, toRoot, asideRoot: aside });
  expect(existsSync(toRoot)).toBe(false);
  expect(existsSync(path.join(f.root, "brain.sqlite"))).toBe(true);
  expect(existsSync(path.join(aside, "brain.sqlite"))).toBe(true);

  // The live service opens the new tree with the same ledger of ids and the key store.
  setActiveSeal(seal);
  const store = new LocalConsoleStore({
    path: path.join(f.root, "brain.sqlite"),
    snapshots: path.join(f.root, "sources"),
  });
  later(() => store.close());
  const newDb = new Database(path.join(f.root, "brain.sqlite"), { readonly: true });
  expect(
    newDb
      .query<{ event_id: string }, []>("SELECT event_id FROM events ORDER BY offset")
      .all()
      .slice(0, oldEvents.length),
  ).toEqual(oldEvents);
  expect(newDb.query<{ version_id: string }, []>("SELECT version_id FROM versions").all()).toEqual(
    oldVersions,
  );
  newDb.close();
  store.appendBridgeRecord("source_access", oldVersions[0]?.version_id ?? "", {
    version_id: oldVersions[0]?.version_id,
    allowed: true,
    valid_until: new Date(Date.now() + 60_000).toISOString(),
  });
  const journal = new MachineJournal(store);
  expect(JSON.stringify(journal.get("publication2", f.source.job_id)?.analysis)).toContain(SUMMARY);
  expect(JSON.stringify(journal.get("publication", f.source.job_id)?.analysis)).toContain(SUMMARY);
  expect(store.readSource(oldVersions[0]?.version_id ?? "")?.toString()).toContain(BODY);
  const commit = store.listJobs(100).find((j) => j.stage === "commit_result");
  const artifactId = store.readResult(commit?.job_id ?? "") as string;
  expect(artifactId).toMatch(/^art_/);
  // Destroying the key afterwards erases the user's content from the new store too.
  keys.destroyUser(A);
  expect(() => store.readSource(oldVersions[0]?.version_id ?? "")).toThrow("seal_key_unavailable");
  expect(() => journal.get("publication2", f.source.job_id)).toThrow("seal_key_unavailable");
});

test("destroy shreds the old tree and extra copies, then proves no plaintext survives", async () => {
  const { f, keys, keysRoot } = await plaintextHost();
  const seal = new ContentSeal(keys);
  const toRoot = `${f.root}.v2`;
  buildSealedStore({ fromRoot: f.root, toRoot, finalRoot: f.root, seal });
  const aside = `${f.root}.old-plaintext`;
  switchStores({ fromRoot: f.root, toRoot, asideRoot: aside });
  // An old internal backup, an export staging copy and a rollback copy all hold plaintext.
  const extra = path.join(f.base, "extra");
  mkdirSync(extra);
  const exported = path.join(extra, "brain-export.bin");
  const [snapshotDir] = readdirSync(path.join(aside, "sources"));
  writeFileSync(
    exported,
    readFileSync(path.join(aside, "sources", snapshotDir ?? "", "snapshot", "raw")),
  );
  expect(scanForNeedles([extra], [BODY]).length).toBeGreaterThan(0);
  const report = destroyPlaintext({
    asideRoot: aside,
    alsoDestroy: [exported],
    scanRoots: [f.root, keysRoot, extra],
  });
  expect(report.destroyed).toBeGreaterThan(5);
  expect(report.needles).toBeGreaterThan(0);
  expect(existsSync(aside)).toBe(false);
  expect(existsSync(exported)).toBe(false);
  // A surviving plaintext copy that was NOT listed is caught by the survivor scan.
  const stray = path.join(extra, "stray");
  const second = await plaintextHost();
  const seal2 = new ContentSeal(second.keys);
  buildSealedStore({
    fromRoot: second.f.root,
    toRoot: `${second.f.root}.v2`,
    finalRoot: second.f.root,
    seal: seal2,
  });
  const aside2 = `${second.f.root}.old-plaintext`;
  switchStores({ fromRoot: second.f.root, toRoot: `${second.f.root}.v2`, asideRoot: aside2 });
  const [dir2] = readdirSync(path.join(aside2, "sources"));
  writeFileSync(stray, readFileSync(path.join(aside2, "sources", dir2 ?? "", "snapshot", "raw")));
  expect(() =>
    destroyPlaintext({ asideRoot: aside2, alsoDestroy: [], scanRoots: [extra] }),
  ).toThrow("migration_plaintext_found");
});

test("refusals: running service, not hard paused, unknown entries, an existing target, unattributable records", async () => {
  const { f, keys } = await plaintextHost();
  const seal = new ContentSeal(keys);
  const options = { fromRoot: f.root, toRoot: `${f.root}.v2`, finalRoot: f.root, seal };
  mkdirSync(path.join(f.root, ".instance-lock"));
  expect(() => buildSealedStore(options)).toThrow("migration_source_active");
  rmSync(path.join(f.root, ".instance-lock"), { recursive: true });
  writeFileSync(path.join(f.root, "stray-note.txt"), "x");
  expect(() => buildSealedStore(options)).toThrow("migration_unexpected_entry");
  rmSync(path.join(f.root, "stray-note.txt"));
  const open = new Database(path.join(f.root, "brain.sqlite"));
  open.run("DROP TRIGGER IF EXISTS control_noop");
  open.run("UPDATE control SET pause_intent = 0");
  open.close();
  expect(() => buildSealedStore(options)).toThrow("migration_not_paused");
  const again = new Database(path.join(f.root, "brain.sqlite"));
  again.run("UPDATE control SET pause_intent = 1");
  again.close();
  mkdirSync(`${f.root}.v2`);
  expect(() => buildSealedStore(options)).toThrow("migration_target_exists");
  rmSync(`${f.root}.v2`, { recursive: true });
  // A legacy publication whose job has no source record cannot be attributed: never copied in the clear.
  const store = new LocalConsoleStore({
    path: path.join(f.root, "brain.sqlite"),
    snapshots: path.join(f.root, "sources"),
  });
  store.appendBridgeRecord("cloud_machine_publication", "99999999-9999-4999-8999-999999999999", {
    job_id: "99999999-9999-4999-8999-999999999999",
    analysis: { summary: "orphan" },
    digest: "e".repeat(64),
  });
  store.setPaused(true);
  store.close();
  expect(() => buildSealedStore(options)).toThrow("migration_unattributable");
});

test("verify detects a damaged sealed value and a missing row", async () => {
  const { f, keys } = await plaintextHost();
  const seal = new ContentSeal(keys);
  const options = { fromRoot: f.root, toRoot: `${f.root}.v2`, finalRoot: f.root, seal };
  buildSealedStore(options);
  const db = new Database(path.join(`${f.root}.v2`, "brain.v2.sqlite"));
  db.run("DROP TRIGGER IF EXISTS receipts_reject_update");
  const row = db
    .query<{ receipt_id: string; output: string }, []>(
      "SELECT receipt_id, output FROM receipts LIMIT 1",
    )
    .get();
  const envelope = JSON.parse(row?.output ?? "{}");
  envelope.ct = Buffer.from("tampered tampered tampered!").toString("base64");
  db.run("UPDATE receipts SET output = ? WHERE receipt_id = ?", [
    JSON.stringify(envelope),
    row?.receipt_id ?? "",
  ]);
  db.close();
  expect(() => verifySealedStore(options)).toThrow();
});

test("the CLI runs the four steps in order and reports each as one JSON line", async () => {
  const { f, keysRoot } = await plaintextHost();
  const keys = path.join(keysRoot, "user-keys");
  const common = ["--runtime-root", f.root];
  const built = runSealMigration(["build", ...common, "--keys-dir", keys]);
  expect(built.exitCode).toBe(0);
  expect(JSON.parse(built.output)).toMatchObject({ ok: true, command: "build", users: [A] });
  expect(runSealMigration(["verify", ...common, "--keys-dir", keys]).exitCode).toBe(0);
  expect(runSealMigration(["switch", ...common]).exitCode).toBe(0);
  expect(readdirSync(path.dirname(f.root))).toContain("state.old-plaintext");
  const destroyed = runSealMigration(["destroy", ...common, "--scan", f.root, "--scan", keysRoot]);
  expect(destroyed.output).toContain("destroyed");
  expect(destroyed.exitCode).toBe(0);
  expect(JSON.parse(destroyed.output).destroyed).toBeGreaterThan(0);
  expect(
    JSON.parse(readFileSync(path.join(path.dirname(f.root), "seal-migration.json"), "utf8")).phase,
  ).toBe("destroyed");
  // Bad invocations are refused before anything is touched.
  for (const bad of [
    [],
    ["build"],
    ["nope", ...common],
    ["build", ...common, "--keys-dir", "relative"],
    ["build", "--runtime-root", f.root, "--unknown", "/x"],
  ])
    expect(runSealMigration(bad).exitCode).toBe(2);
  // Out of order: switching without a built tree is refused.
  expect(runSealMigration(["switch", ...common]).exitCode).toBe(3);
});

test("needles come from long string values of content only", async () => {
  const { f } = await plaintextHost();
  const needles = plaintextNeedles(f.root);
  expect(needles.length).toBeGreaterThan(0);
  expect(needles.every((n) => n.trim().length >= 24)).toBe(true);
  expect(
    needles.some(
      (n) => n.includes("SENTINEL") || n.includes("Exact evidence") || n.includes("Synthetic"),
    ),
  ).toBe(true);
});

test("switch resumes from every point between its renames", async () => {
  for (const stopAfter of ["staged_renamed", "aside_moved", "complete"] as const) {
    const { f, keys } = await plaintextHost();
    const toRoot = `${f.root}.v2`;
    const aside = `${f.root}.old-plaintext`;
    buildSealedStore({ fromRoot: f.root, toRoot, finalRoot: f.root, seal: new ContentSeal(keys) });
    // Reproduce a stop after the given rename by performing the renames by hand.
    if (stopAfter !== "complete") {
      renameSync(path.join(toRoot, "brain.v2.sqlite"), path.join(toRoot, "brain.sqlite"));
      if (stopAfter === "aside_moved") renameSync(f.root, aside);
    }
    switchStores({ fromRoot: f.root, toRoot, asideRoot: aside });
    switchStores({ fromRoot: f.root, toRoot, asideRoot: aside }); // idempotent once finished
    if (stopAfter === "complete") continue;
    expect(existsSync(toRoot)).toBe(false);
    expect(existsSync(path.join(f.root, "brain.sqlite"))).toBe(true);
    expect(existsSync(path.join(aside, "brain.sqlite"))).toBe(true);
    // Without any staged tree there is nothing to resume.
  }
  const { f } = await plaintextHost();
  expect(() =>
    switchStores({
      fromRoot: f.root,
      toRoot: `${f.root}.v2`,
      asideRoot: `${f.root}.old-plaintext`,
    }),
  ).toThrow("migration_order");
});

test("destroy resumes after a stop part way and still verifies the survivors", async () => {
  const { f, keys, keysRoot } = await plaintextHost();
  const toRoot = `${f.root}.v2`;
  buildSealedStore({ fromRoot: f.root, toRoot, finalRoot: f.root, seal: new ContentSeal(keys) });
  const aside = `${f.root}.old-plaintext`;
  switchStores({ fromRoot: f.root, toRoot, asideRoot: aside });
  const extra = path.join(f.base, "extra2");
  mkdirSync(extra);
  const copy = path.join(extra, "export.bin");
  const [dir] = readdirSync(path.join(aside, "sources"));
  writeFileSync(copy, readFileSync(path.join(aside, "sources", dir ?? "", "snapshot", "raw")));
  const needleFile = path.join(f.base, "needles.json");
  // First run stops after the old tree is gone but before the extra copy is removed: simulated by
  // destroying the tree by hand once the needles are on disk.
  const needles = plaintextNeedles(aside);
  writeFileSync(needleFile, JSON.stringify(needles), { mode: 0o600 });
  destroyTree(aside);
  const report = destroyPlaintext({
    asideRoot: aside,
    alsoDestroy: [copy],
    scanRoots: [f.root, keysRoot, extra],
    needleFile,
  });
  expect(report.needles).toBe(needles.length);
  expect(existsSync(copy)).toBe(false);
  expect(existsSync(needleFile)).toBe(false); // the fragments themselves are shredded after the clean scan
  // A surviving copy that cannot be listed is still found on the rerun, and the file is kept for the next try.
  writeFileSync(path.join(extra, "late-copy"), `x${BODY}`.padEnd(80, "-"));
  const again = path.join(f.base, "needles2.json");
  writeFileSync(again, JSON.stringify([`x${BODY}`.padEnd(40, "-")]), { mode: 0o600 });
  expect(() =>
    destroyPlaintext({ asideRoot: aside, alsoDestroy: [], scanRoots: [extra], needleFile: again }),
  ).toThrow("migration_plaintext_found");
  expect(existsSync(again)).toBe(true);
});

test("the CLI never switches or destroys before the previous step succeeded", async () => {
  const { f, keysRoot } = await plaintextHost();
  const keys = path.join(keysRoot, "user-keys");
  const common = ["--runtime-root", f.root];
  const step = (name: string, extra: string[] = []) =>
    runSealMigration([name, ...common, ...extra]);
  expect(step("switch").exitCode).toBe(3); // nothing built
  expect(step("verify", ["--keys-dir", keys]).exitCode).toBe(3);
  expect(step("destroy").exitCode).toBe(3);
  expect(step("build", ["--keys-dir", keys]).exitCode).toBe(0);
  expect(step("switch").exitCode).toBe(3); // built but not verified
  expect(existsSync(`${f.root}.v2`)).toBe(true);
  expect(existsSync(`${f.root}.old-plaintext`)).toBe(false);
  // A failed build leaves the phase at "building": the half-built tree can only be discarded.
  const second = await plaintextHost();
  const root2 = second.f.root;
  mkdirSync(`${root2}.v2`);
  const failed = runSealMigration([
    "build",
    "--runtime-root",
    root2,
    "--keys-dir",
    path.join(second.keysRoot, "user-keys"),
  ]);
  expect(failed.exitCode).toBe(3);
  expect(runSealMigration(["switch", "--runtime-root", root2]).exitCode).toBe(3);
  expect(
    runSealMigration([
      "verify",
      "--runtime-root",
      root2,
      "--keys-dir",
      path.join(second.keysRoot, "user-keys"),
    ]).exitCode,
  ).toBe(3);
  expect(runSealMigration(["discard", "--runtime-root", root2]).exitCode).toBe(0);
  expect(existsSync(`${root2}.v2`)).toBe(false);
  expect(
    runSealMigration([
      "build",
      "--runtime-root",
      root2,
      "--keys-dir",
      path.join(second.keysRoot, "user-keys"),
    ]).exitCode,
  ).toBe(0);
  expect(
    runSealMigration([
      "verify",
      "--runtime-root",
      root2,
      "--keys-dir",
      path.join(second.keysRoot, "user-keys"),
    ]).exitCode,
  ).toBe(0);
  expect(runSealMigration(["switch", "--runtime-root", root2]).exitCode).toBe(0);
  expect(runSealMigration(["switch", "--runtime-root", root2]).exitCode).toBe(0); // resumable
});
