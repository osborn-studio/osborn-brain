import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { hashBytes } from "../../src/capture/local-source.ts";
import { createBackup, restoreBackup, verifyBackup } from "../../src/local-console/backup.ts";
import { parseImaMarkdown } from "../../src/local-console/ima-source.ts";
import type { InboxRecord, InboxScanStatus } from "../../src/local-console/inbox-types.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
});
function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "brain-inbox-store-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["sources", "input", "artifacts", "backups"])
    mkdirSync(path.join(root, name), { mode: 0o700 });
  let now = 1000;
  const options = {
    path: path.join(root, "brain.sqlite"),
    snapshots: path.join(root, "sources"),
    now: () => now,
  };
  const store = new LocalConsoleStore(options);
  cleanup.push(() => store.close());
  const entryHash = hashBytes(JSON.stringify(["fixture-kb", "fixture-media"]));
  const record: InboxRecord = {
    entry_id: `inb_${entryHash}`,
    source_key: `ima:${entryHash}`,
    locator: path.join(root, "input", "fixture.md"),
    title: "Synthetic inbox record",
    source_url: "https://example.com/synthetic",
    media_type: "webpage",
    synced_at: "2026-09-08T00:00:00.000Z",
    raw_sha256: hashBytes("synthetic Markdown"),
    body_sha256: hashBytes(""),
    observed_source_completeness: "unknown",
    canonical_id: null,
    version_id: null,
    state: "missing_body",
    error_class: "missing_body",
  };
  return { root, store, options, record, advance: () => (now += 1000) };
}
function scan(patch: Partial<InboxScanStatus> = {}): InboxScanStatus {
  return {
    configured: true,
    state: "succeeded",
    last_scan_at: 1000,
    error_class: null,
    discovered: 1,
    imported: 0,
    unchanged: 0,
    waiting_stable: 0,
    excluded: 0,
    failed: 1,
    issues: [{ filename: "fixture.md", error_class: "missing_body" }],
    ...patch,
  };
}

async function capturedFixture(body = "An exact synthetic source statement.") {
  const f = fixture();
  const bytes = Buffer.from(
    `---\nmedia_id: fixture-media\nkb_id: fixture-kb\nsource: ima\nmedia_type: webpage\ntitle: Synthetic inbox record\nsynced_at: "2026-09-08T00:00:00.000Z"\ncontent_format: markdown\n---\n${body}\n`,
  );
  writeFileSync(f.record.locator, bytes);
  const ids = await f.store.ingest({
    locator: f.record.locator,
    allowlist: [path.join(f.root, "input")],
    sourceKey: f.record.source_key,
  });
  const parsed = parseImaMarkdown(bytes);
  const record: InboxRecord = {
    ...f.record,
    ...ids,
    raw_sha256: parsed.rawHash,
    body_sha256: parsed.bodyHash,
    state: "captured",
    error_class: null,
  };
  return { ...f, record, bytes, ids };
}

test("captured inbox binding accepts renamed metadata but rejects a mismatched or absent body", async () => {
  const f = await capturedFixture();
  f.store.recordInbox(f.record);
  const observed = {
    ...f.record,
    locator: path.join(f.root, "input", "renamed.md"),
    raw_sha256: hashBytes("different metadata with unchanged body"),
  };
  f.store.recordInbox(observed);
  expect(f.store.inboxRecord(f.record.entry_id)).toEqual(observed);
  expect(f.store.versions()).toHaveLength(1);
  expect(() =>
    f.store.recordInbox({ ...observed, body_sha256: hashBytes("another body") }),
  ).toThrow("binding_mismatch");
  const otherIdentity = hashBytes("another source");
  expect(() =>
    f.store.recordInbox({
      ...observed,
      entry_id: `inb_${otherIdentity}`,
      source_key: `ima:${otherIdentity}`,
    }),
  ).toThrow("binding_mismatch");
  const failed: InboxRecord = {
    ...observed,
    state: "missing_body",
    error_class: "missing_body",
    body_sha256: hashBytes(""),
  };
  f.store.recordInbox(failed);
  expect(f.store.inboxRecord(f.record.entry_id)?.version_id).toBe(f.ids.version_id);
  const absent = await capturedFixture("");
  expect(() => absent.store.recordInbox(absent.record)).toThrow("binding_mismatch");
});

test("inbox processing status follows the latest registered noninitial revision without writing on reads", async () => {
  const f = await capturedFixture();
  f.store.recordInbox(f.record);
  expect(f.store.listInbox()[0]?.processing_state).toBe("unprocessed");
  const spec = {
    revision: "first",
    skill_version: "synthetic",
    prompt_version: "synthetic",
    config: {},
  };
  f.store.createProcessing(f.ids.version_id, spec);
  expect(f.store.listInbox()[0]?.processing_state).toBe("queued");
  const db = new Database(f.options.path);
  cleanup.push(() => db.close());
  const job = f.store
    .jobs(f.ids.version_id)
    .find((job) => job.processing_revision === "first" && job.stage === "commit_result");
  if (!job) throw new Error("missing synthetic job");
  db.run("UPDATE jobs SET state='running' WHERE job_id=?", [job.job_id]);
  expect(f.store.listInbox()[0]?.processing_state).toBe("running");
  db.run("UPDATE jobs SET state='failed',error_class='auth_required' WHERE job_id=?", [job.job_id]);
  expect(f.store.listInbox()[0]).toMatchObject({
    processing_state: "needs_attention",
    processing_error: "auth_required",
  });
  const artifact = `art_${hashBytes("synthetic artifact")}`;
  db.run("INSERT INTO results VALUES (?,?,?)", [job.job_id, artifact, hashBytes(artifact)]);
  db.run("UPDATE jobs SET state='succeeded',error_class=NULL WHERE job_id=?", [job.job_id]);
  expect(f.store.listInbox()[0]).toMatchObject({
    processing_state: "ready",
    artifact_id: artifact,
  });
  f.store.recordInbox({
    ...f.record,
    state: "missing_body",
    error_class: "missing_body",
    body_sha256: hashBytes(""),
  });
  expect(f.store.listInbox()[0]).toMatchObject({
    version_id: f.ids.version_id,
    processing_state: "unprocessed",
    artifact_id: null,
  });
  f.store.recordInbox(f.record);
  f.store.createProcessing(f.ids.version_id, { ...spec, revision: "second" });
  db.run("UPDATE jobs SET updated_at=999999 WHERE processing_revision='first'");
  const events = f.store.events();
  expect(f.store.listInbox()[0]).toMatchObject({ processing_state: "queued", artifact_id: null });
  expect(f.store.events()).toEqual(events);
});

test("inbox records survive restart and identical observations do not change business state", () => {
  const f = fixture();
  f.store.recordInbox(f.record);
  const events = f.store.events();
  const first = f.store.listInbox();
  expect(first).toHaveLength(1);
  expect(first[0]).toMatchObject({ state: "missing_body", processing_state: "unprocessed" });
  expect(first[0]).not.toHaveProperty("locator");
  expect(first[0]).not.toHaveProperty("source_key");
  f.advance();
  f.store.recordInbox({ ...f.record });
  expect(f.store.events()).toEqual(events);
  expect(f.store.listInbox()).toEqual(first);
  f.store.close();
  const reopened = new LocalConsoleStore(f.options);
  cleanup.push(() => reopened.close());
  expect(reopened.inboxRecord(f.record.entry_id)).toEqual(f.record);
  expect(reopened.listInbox()).toEqual(first);
  const returned = reopened.inboxRecord(f.record.entry_id);
  if (returned) returned.title = "caller mutation";
  expect(reopened.inboxRecord(f.record.entry_id)?.title).toBe(f.record.title);
});

test("inbox boundary rejects invalid identities, bindings and path-bearing public diagnostics", () => {
  const f = fixture();
  const before = f.store.events();
  for (const patch of [
    { entry_id: "inb_bad" },
    { source_key: `ima:${"b".repeat(64)}` },
    { raw_sha256: "bad" },
    { source_url: "javascript:alert(1)" },
    { locator: "relative.md" },
    { error_class: "/private/secret/token" },
    { state: "captured", error_class: null },
    { version_id: "ver_00000000-0000-4000-8000-000000000001" },
    { extra: "unexpected" },
  ])
    expect(() => f.store.recordInbox({ ...f.record, ...patch } as InboxRecord)).toThrow();
  expect(f.store.listInbox()).toEqual([]);
  expect(f.store.events()).toEqual(before);
  expect(() => f.store.inboxRecord("bad")).toThrow();
  expect(() => f.store.listInbox(101)).toThrow();
  expect(() => f.store.listInbox(0)).toThrow();
});

test("inbox record and its event roll back together when durable event writing fails", () => {
  const f = fixture();
  const db = new Database(f.options.path);
  cleanup.push(() => db.close());
  db.run(
    "CREATE TRIGGER reject_inbox_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'inbox transaction rollback'); END",
  );
  expect(() => f.store.recordInbox(f.record)).toThrow("inbox transaction rollback");
  expect(f.store.inboxRecord(f.record.entry_id)).toBeNull();
  db.run("DROP TRIGGER reject_inbox_event");
  f.store.recordInbox(f.record);
  expect(f.store.inboxRecord(f.record.entry_id)).toEqual(f.record);
});

test("scan status retains meaningful failures without persisting every heartbeat or running transition", () => {
  const f = fixture();
  expect(f.store.inboxScanStatus()).toBeNull();
  const first = scan();
  f.store.recordInboxScan(first);
  const events = f.store.events();
  f.store.recordInboxScan(scan({ state: "running", last_scan_at: 2000 }));
  f.store.recordInboxScan(scan({ last_scan_at: 3000 }));
  expect(f.store.events()).toEqual(events);
  expect(f.store.inboxScanStatus()?.last_scan_at).toBe(3000);
  const failure = scan({ state: "failed", error_class: "source_unavailable", last_scan_at: 4000 });
  f.store.recordInboxScan(failure);
  expect(f.store.events()).toHaveLength(events.length + 1);
  f.store.close();
  const reopened = new LocalConsoleStore(f.options);
  cleanup.push(() => reopened.close());
  expect(reopened.inboxScanStatus()).toEqual(failure);
  expect(() =>
    reopened.recordInboxScan(
      scan({ issues: [{ filename: "/private/secret", error_class: "failed" }] }),
    ),
  ).toThrow();
});

function v3Fixture() {
  const f = fixture();
  f.store.close();
  // v4 adds one projection table. Remove only that addition in this synthetic v3 image.
  const db = new Database(f.options.path);
  db.run("DROP TABLE IF EXISTS inbox_entries; PRAGMA user_version=3;");
  cleanup.push(() => db.close());
  return { ...f, db };
}
test("v3 to v4 migration preserves rows and pause, is atomic, and is idempotent on reopen", () => {
  const f = v3Fixture();
  const before = f.db.query("SELECT * FROM events").all();
  f.db.run(
    "CREATE TRIGGER reject_v4 BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'v4 migration rollback'); END",
  );
  expect(() => new LocalConsoleStore(f.options)).toThrow("v4 migration rollback");
  expect(f.db.query("PRAGMA user_version").get()).toEqual({ user_version: 3 });
  expect(f.db.query("SELECT name FROM sqlite_master WHERE name='inbox_entries'").all()).toEqual([]);
  expect(f.db.query("SELECT * FROM events").all()).toEqual(before);
  f.db.run("DROP TRIGGER reject_v4");
  const migrated = new LocalConsoleStore(f.options);
  expect(f.db.query("PRAGMA user_version").get()).toEqual({ user_version: 4 });
  expect(migrated.isPaused()).toBe(true);
  expect(migrated.listInbox()).toEqual([]);
  expect(f.db.query("SELECT * FROM events ORDER BY offset").all().slice(0, -1)).toEqual(before);
  const events = migrated.events();
  migrated.close();
  const reopened = new LocalConsoleStore(f.options);
  cleanup.push(() => reopened.close());
  expect(reopened.events()).toEqual(events);
});

test.each([3, 4])(
  "backup verifies and restores schema v%i without migrating its image",
  (version) => {
    const f = version === 3 ? v3Fixture() : fixture();
    if (version === 4) f.store.recordInbox(f.record);
    const before = readFileSync(f.options.path);
    const backup = createBackup({
      databasePath: f.options.path,
      ...(version === 4 ? { store: f.store } : {}),
      snapshotRoot: f.options.snapshots,
      artifactRoot: path.join(f.root, "artifacts"),
      backupRoot: path.join(f.root, "backups"),
      configFiles: [],
      faultDomain: "internal_disk",
    });
    expect(backup.manifest.database_schema_version).toBe(version);
    expect(Object.hasOwn(backup.manifest.watermarks.counts, "inbox_entries")).toBe(version === 4);
    expect(verifyBackup(backup.manifestPath)).toEqual(backup.manifest);
    const target = path.join(f.root, "restored");
    restoreBackup(backup.manifestPath, target);
    const restored = new Database(path.join(target, "brain.sqlite"), { readonly: true });
    try {
      expect(restored.query("PRAGMA user_version").get()).toEqual({ user_version: version });
      if (version === 4)
        expect(restored.query("SELECT count(*) AS n FROM inbox_entries").get()).toEqual({ n: 1 });
    } finally {
      restored.close();
    }
    expect(readFileSync(f.options.path)).toEqual(before);
    const wrongCounts = structuredClone(backup.manifest);
    if (version === 3) wrongCounts.watermarks.counts.inbox_entries = 0;
    else delete wrongCounts.watermarks.counts.inbox_entries;
    writeFileSync(backup.manifestPath, JSON.stringify(wrongCounts), { mode: 0o600 });
    expect(() => verifyBackup(backup.manifestPath)).toThrow();
  },
);
