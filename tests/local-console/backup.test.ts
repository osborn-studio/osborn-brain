import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { hashBytes } from "../../src/capture/local-source.ts";
import {
  createBackup,
  pruneBackups,
  restoreBackup,
  verifyBackup,
} from "../../src/local-console/backup.ts";
import { analyzeArticle, RULE_ENGINE_VERSION } from "../../src/local-console/scoring.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});
async function fixture() {
  const root = temporaryDirectory("brain-backup-");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["input", "snapshots", "artifacts", "backups"])
    mkdirSync(path.join(root, dir), { mode: 0o700 });
  const databasePath = path.join(root, "brain.sqlite");
  const snapshotRoot = path.join(root, "snapshots");
  const artifactRoot = path.join(root, "artifacts");
  const store = new LocalConsoleStore({ path: databasePath, snapshots: snapshotRoot });
  cleanup.push(() => store.close());
  const source = path.join(root, "input", "source.md");
  writeFileSync(source, "# Synthetic backup fixture\r\nExact evidence 😀.\n");
  const ids = await store.ingest({
    locator: source,
    allowlist: [path.dirname(source)],
    sourceKey: "fixture:backup",
  });
  // Record an actual deterministic rule execution; no model or model receipt is invented.
  const ruleJob = store.jobs(ids.version_id).find((job) => job.stage === "rule_score");
  if (!ruleJob) throw new Error("missing_rule_job");
  const attempt = store.claim(ruleJob.job_id, { manual: true });
  if (!attempt) throw new Error("missing_rule_attempt");
  const diagnostic = analyzeArticle("Synthetic backup fixture", readFileSync(source, "utf8"));
  const output = JSON.stringify(diagnostic);
  store.saveValidatedReceipt(ruleJob.job_id, attempt.lease_token, {
    receipt_id: "fixture-deterministic-rule",
    input_hash: attempt.input_hash,
    output,
    raw_receipt: JSON.stringify({ operation: "rule_score", fixture: true, diagnostic }),
    validator: RULE_ENGINE_VERSION,
  });
  store.finish(ruleJob.job_id, attempt.lease_token);
  store.saveJudgment({
    ...ids,
    idempotency_key: "judgment",
    artifact_id: null,
    question: "Evidence?",
    text: "Synthetic owner test input",
    decision: "defer",
    reason: "Needs review",
  });
  store.saveWikiRevision({
    idempotency_key: "wiki",
    question: "Evidence?",
    text: "Synthetic Wiki body",
    source_version_ids: [ids.version_id],
    claim_references: [],
    previous_revision_id: null,
    change_reason: "Initial",
    dispute_scope: "Unchecked",
  });
  writeFileSync(
    path.join(artifactRoot, "quotes.json"),
    JSON.stringify({ fixture: true, quote: "Exact evidence 😀.", version_id: ids.version_id }),
    { mode: 0o600 },
  );
  return {
    root,
    store,
    source,
    ids,
    options: {
      databasePath,
      snapshotRoot,
      artifactRoot,
      store,
      configFiles: [],
      backupRoot: path.join(root, "backups"),
      faultDomain: "internal_disk" as const,
    },
  };
}
test("live WAL image restores full SQLite rows and source/artifact bytes without changing runtime", async () => {
  const f = await fixture();
  const before = f.store.events();
  const bytes = readFileSync(f.source);
  expect(existsSync(`${f.options.databasePath}-wal`)).toBe(true);
  const backup = createBackup(f.options);
  expect(verifyBackup(backup.manifestPath).machine_failure_protected).toBe(false);
  const target = path.join(f.root, "restored");
  restoreBackup(backup.manifestPath, target);
  const original = new Database(f.options.databasePath, { readonly: true });
  const restored = new Database(path.join(target, "brain.sqlite"), { readonly: true });
  try {
    for (const { name } of original
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
      .all()) {
      expect(restored.query(`SELECT * FROM "${name}"`).all()).toEqual(
        original.query(`SELECT * FROM "${name}"`).all(),
      );
    }
  } finally {
    original.close();
    restored.close();
  }
  expect(f.store.events()).toEqual(before);
  expect(readFileSync(f.source)).toEqual(bytes);
  expect(readFileSync(path.join(target, "artifacts/quotes.json"))).toEqual(
    readFileSync(path.join(f.options.artifactRoot, "quotes.json")),
  );
  for (const name of [
    "documents",
    "versions",
    "jobs",
    "attempts",
    "receipts",
    "results",
    "events",
    "owner_judgments",
    "wiki_revisions",
  ]) {
    expect(backup.manifest.watermarks.counts[name]).toBeGreaterThan(0);
  }
  for (const entry of backup.manifest.entries.filter((e) => e.kind === "file")) {
    if (entry.sha256 === null) throw new Error("missing_file_hash");
    expect(hashBytes(readFileSync(path.join(target, entry.path)))).toBe(entry.sha256);
    if (entry.path.startsWith("sources/"))
      expect(readFileSync(path.join(target, entry.path))).toEqual(
        readFileSync(path.join(f.options.snapshotRoot, entry.path.slice(8))),
      );
  }
  expect(readdirSync(target)).not.toContain("brain.sqlite-wal");
});
test("verification rejects payload tampering before restore writes", async () => {
  const f = await fixture();
  const backup = createBackup(f.options);
  const payload = path.join(path.dirname(backup.manifestPath), "artifacts/quotes.json");
  chmodSync(payload, 0o600);
  writeFileSync(payload, "tampered");
  const target = path.join(f.root, "new");
  expect(() => restoreBackup(backup.manifestPath, target)).toThrow();
  expect(existsSync(target)).toBe(false);
});

function rewriteManifest(
  file: string,
  change: (manifest: ReturnType<typeof verifyBackup>) => void,
) {
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  change(manifest);
  writeFileSync(file, JSON.stringify(manifest));
}
for (const mutation of [
  "missing",
  "extra",
  "mode",
  "size",
  "hash",
  "traversal",
  "absolute",
  "duplicate",
  "case",
  "unknown_field",
  "directory_mode",
  "watermark",
  "invalid_date",
  "invalid_sqlite",
  "fault_domain",
] as const) {
  test(`rejects ${mutation} and leaves restore target untouched`, async () => {
    const f = await fixture();
    const backup = createBackup(f.options);
    const root = path.dirname(backup.manifestPath);
    const payload = path.join(root, "artifacts/quotes.json");
    switch (mutation) {
      case "missing":
        unlinkSync(payload);
        break;
      case "extra":
        writeFileSync(path.join(root, "unlisted"), "extra", { mode: 0o600 });
        break;
      case "mode":
        chmodSync(payload, 0o644);
        break;
      case "directory_mode":
        chmodSync(path.join(root, "artifacts"), 0o755);
        break;
      case "invalid_sqlite": {
        const bytes = Buffer.alloc(1024, 0);
        writeFileSync(path.join(root, "brain.sqlite"), bytes);
        rewriteManifest(backup.manifestPath, (m) => {
          const e = m.entries.find((e) => e.path === "brain.sqlite");
          if (!e) throw new Error("missing_database_entry");
          e.sha256 = hashBytes(bytes);
          e.byte_size = bytes.length;
        });
        break;
      }
      default:
        rewriteManifest(backup.manifestPath, (m) => {
          const e = m.entries.find((e) => e.path === "artifacts/quotes.json");
          if (!e) throw new Error("missing_artifact_entry");
          if (mutation === "size") e.byte_size++;
          if (mutation === "hash") e.sha256 = "0".repeat(64);
          if (mutation === "traversal") e.path = "artifacts/../../escape";
          if (mutation === "absolute") e.path = "/private/tmp/escape";
          if (mutation === "duplicate") m.entries.push({ ...e });
          if (mutation === "case") m.entries.push({ ...e, path: "artifacts/QUOTES.json" });
          if (mutation === "unknown_field") Object.assign(m, { unexpected: true });
          if (mutation === "watermark") m.watermarks.event_offset++;
          if (mutation === "invalid_date") m.captured_at = "2026-99-99T00:00:00.000Z";
          if (mutation === "fault_domain") m.machine_failure_protected = true;
        });
    }
    const target = path.join(f.root, "empty");
    mkdirSync(target);
    expect(() => verifyBackup(backup.manifestPath)).toThrow();
    expect(() => restoreBackup(backup.manifestPath, target)).toThrow();
    expect(readdirSync(target)).toEqual([]);
    expect(readdirSync(f.root).some((n) => n.startsWith(".restore-staging-"))).toBe(false);
  });
}
for (const kind of ["symlink", "hardlink", "fifo", "ancestor_symlink"] as const) {
  test(`rejects ${kind} in live input and backup payload without following it`, async () => {
    const f = await fixture();
    const backup = createBackup(f.options);
    const makeUnsafe = (file: string) => {
      unlinkSync(file);
      if (kind === "symlink" || kind === "ancestor_symlink") symlinkSync(f.source, file);
      if (kind === "hardlink") linkSync(f.source, file);
      if (kind === "fifo") expect(Bun.spawnSync(["/usr/bin/mkfifo", file]).exitCode).toBe(0);
    };
    makeUnsafe(path.join(path.dirname(backup.manifestPath), "artifacts/quotes.json"));
    expect(() => verifyBackup(backup.manifestPath)).toThrow();
    if (kind === "ancestor_symlink") {
      const linked = path.join(f.root, "linked");
      symlinkSync(f.options.artifactRoot, linked);
      expect(() => createBackup({ ...f.options, artifactRoot: linked })).toThrow();
    } else {
      makeUnsafe(path.join(f.options.artifactRoot, "quotes.json"));
      expect(() => createBackup(f.options)).toThrow();
    }
    expect(
      readdirSync(f.options.backupRoot).filter((n) => n.startsWith(".backup-staging-")),
    ).toEqual([]);
    expect(readFileSync(f.source, "utf8")).toContain("Exact evidence");
  });
}
test("restore accepts only an absent or empty nonsymlink target and never overwrites runtime", async () => {
  const f = await fixture();
  const b = createBackup(f.options);
  const existing = path.join(f.root, "empty");
  mkdirSync(existing);
  restoreBackup(b.manifestPath, existing);
  expect(verifyBackup(path.join(existing, "manifest.json"))).toEqual(b.manifest);
  expect(() => restoreBackup(b.manifestPath, existing)).toThrow("target_not_empty");
  expect(() => restoreBackup(b.manifestPath, f.root)).toThrow();
  const link = path.join(f.root, "link");
  symlinkSync(existing, link);
  expect(() => restoreBackup(b.manifestPath, link)).toThrow();
  expect(() => restoreBackup(b.manifestPath, "relative")).toThrow();
  expect(() => restoreBackup(b.manifestPath, `${f.root}/../escape`)).toThrow();
  expect(() => restoreBackup(b.manifestPath, path.dirname(b.manifestPath))).toThrow();
  expect(f.store.events()).toHaveLength(b.manifest.watermarks.counts.events ?? -1);
});
test("only bounded non-secret config is included; environment and adjacent credentials are excluded", async () => {
  const f = await fixture();
  const config = path.join(f.root, "local-console.json");
  writeFileSync(config, '{"schema_version":1,"port":43127,"concurrency":1}');
  writeFileSync(path.join(f.root, ".env"), "SYNTHETIC_NEVER_COPY=private");
  writeFileSync(path.join(f.root, "credentials.json"), "SYNTHETIC_NEVER_COPY");
  const b = createBackup({ ...f.options, configFiles: [config], faultDomain: "independent_disk" });
  expect(b.manifest.machine_failure_protected).toBe(true);
  expect(
    readFileSync(path.join(path.dirname(b.manifestPath), "config/local-console.json")),
  ).toEqual(readFileSync(config));
  expect(JSON.stringify(b.manifest)).not.toContain(f.root);
  expect(JSON.stringify(b.manifest)).not.toContain("credentials");
  for (const value of [
    { schema_version: 1, token: "synthetic" },
    { schema_version: 1, provider: { command: "echo" } },
    { schema_version: 1, port: "credential" },
  ]) {
    writeFileSync(config, JSON.stringify(value));
    expect(() => createBackup({ ...f.options, configFiles: [config] })).toThrow();
  }
  expect(() =>
    createBackup({ ...f.options, configFiles: [path.join(f.root, "credentials.json")] }),
  ).toThrow();
  expect(() => createBackup({ ...f.options, configFiles: [config, config] })).toThrow();
  writeFileSync(path.join(f.options.artifactRoot, ".env"), "synthetic");
  expect(() => createBackup(f.options)).toThrow();
});
test("missing optional roots are explicit, but missing registered source bytes cannot publish", async () => {
  const f = await fixture();
  rmSync(f.options.artifactRoot, { recursive: true });
  const b = createBackup(f.options);
  expect(b.manifest.completeness).toEqual({
    complete: false,
    missing_optional_roots: ["artifacts"],
  });
  rmSync(f.options.snapshotRoot, { recursive: true });
  expect(() => createBackup(f.options)).toThrow("incomplete_backup");
});
test("retention keeps at least two, skips invalid and unique backups, and prunes only verified duplicates", async () => {
  const f = await fixture();
  const backups = [];
  for (let i = 0; i < 4; i++) backups.push(createBackup(f.options));
  const bad = backups[0];
  if (!bad) throw new Error("missing_backup_fixture");
  writeFileSync(path.join(path.dirname(bad.manifestPath), "extra"), "invalid");
  const unique = createBackup(f.options);
  f.store.setPaused(false);
  const latest = createBackup(f.options);
  // Deterministic manifest timestamps establish an explicit retention ordering.
  for (const [index, b] of [...backups, unique, latest].entries())
    rewriteManifest(b.manifestPath, (m) => {
      m.captured_at = `2026-09-06T00:00:0${index}.000Z`;
    });
  const result = pruneBackups(f.options.backupRoot, 2);
  expect(result.removed).toHaveLength(3);
  expect(existsSync(bad.manifestPath)).toBe(true);
  expect(existsSync(unique.manifestPath)).toBe(true);
  expect(existsSync(latest.manifestPath)).toBe(true);
  expect(result.skipped.some((s) => s.reason === "invalid_or_incomplete")).toBe(true);
  expect(() => pruneBackups(f.options.backupRoot, 1)).toThrow();
  f.store.setPaused(true);
  const next = createBackup(f.options);
  rewriteManifest(next.manifestPath, (m) => {
    m.captured_at = "2026-09-06T00:00:09.000Z";
  });
  const second = pruneBackups(f.options.backupRoot, 2);
  expect(second.skipped.some((s) => s.reason === "unique")).toBe(true);
});
test("concurrent committed WAL writes yield a valid image with coherent transaction rows", async () => {
  const f = await fixture();
  const setup = new Database(f.options.databasePath);
  setup.run("UPDATE jobs SET updated_at=0");
  setup.run("UPDATE control SET pause_intent=0");
  setup.close();
  const stop = path.join(f.root, "stop-writer");
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import {Database} from 'bun:sqlite'; import {existsSync} from 'node:fs'; const db=new Database(process.argv[1]); db.run('PRAGMA busy_timeout=5000'); console.log('ready'); let i=0; while(!existsSync(process.argv[2]) && i<1000){ i++; db.transaction(()=>{db.run('UPDATE control SET pause_intent=?',[i%2]); db.run('UPDATE jobs SET updated_at=?',[i]);}).immediate(); await Bun.sleep(1); } db.close();`,
      f.options.databasePath,
      stop,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  try {
    const reader = child.stdout.getReader();
    await reader.read();
    reader.releaseLock();
    for (let i = 0; i < 5; i++) {
      const b = createBackup(f.options);
      const db = new Database(path.join(path.dirname(b.manifestPath), "brain.sqlite"), {
        readonly: true,
      });
      try {
        expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
        const rows = db
          .query<{ updated_at: number }, []>("SELECT DISTINCT updated_at FROM jobs")
          .all();
        expect(rows).toHaveLength(1);
        const control = db
          .query<{ pause_intent: number }, []>("SELECT pause_intent FROM control")
          .get();
        const row = rows[0];
        if (!control || !row) throw new Error("invalid_concurrent_snapshot");
        expect(control.pause_intent).toBe(row.updated_at % 2);
      } finally {
        db.close();
      }
    }
    writeFileSync(stop, "stop");
    expect(await child.exited).toBe(0);
  } finally {
    child.kill();
    await child.exited;
  }
});

test("a checksummed source manifest that disagrees with its SQLite record is not recoverable", async () => {
  const f = await fixture();
  const snapshot = f.store.snapshot(f.ids.version_id).snapshot;
  const file = path.join(path.dirname(snapshot.raw_path), "manifest.json");
  writeFileSync(file, JSON.stringify({ ...snapshot, raw_sha256: "0".repeat(64) }));
  expect(() => createBackup(f.options)).toThrow("incomplete_backup");
  expect(readdirSync(f.options.backupRoot)).toEqual([]);
});
