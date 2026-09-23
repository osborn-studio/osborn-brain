import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FixedBackupControl } from "../../src/local-console/backup-control.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});
async function fixture(independent = false) {
  const root = temporaryDirectory("backup-control-");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["snapshots", "artifacts", "internal", "independent", "input"])
    mkdirSync(path.join(root, dir), { mode: 0o700 });
  const options = {
    databasePath: path.join(root, "brain.sqlite"),
    snapshotRoot: path.join(root, "snapshots"),
    artifactRoot: path.join(root, "artifacts"),
    internalBackupRoot: path.join(root, "internal"),
    restoreCandidateRoot: path.join(root, "candidate"),
    ...(independent ? { independentBackupRoot: path.join(root, "independent") } : {}),
  };
  const store = new LocalConsoleStore({
    path: options.databasePath,
    snapshots: options.snapshotRoot,
  });
  cleanup.push(() => store.close());
  const source = path.join(root, "input", "article.md");
  writeFileSync(source, "# Synthetic fixture\nOffline recovery evidence.\n");
  const ids = await store.ingest({
    locator: source,
    allowlist: [path.dirname(source)],
    sourceKey: "fixture:console-backup",
  });
  store.saveWikiRevision({
    idempotency_key: "fixture",
    question: "Recovery?",
    text: "Synthetic saved Wiki body",
    source_version_ids: [ids.version_id],
    claim_references: [],
    previous_revision_id: null,
    change_reason: "Initial",
    dispute_scope: "Unchecked",
  });
  return { root, store, options, control: new FixedBackupControl({ ...options, store }) };
}

test("fixed control exposes live running state, rejects overlap, and restores real WAL rows offline", async () => {
  const f = await fixture();
  const events = f.store.events();
  expect(f.control.status().independent.configured).toBe(false);
  expect(() => f.control.execute("independent", "create", {})).toThrow("backup_unconfigured");
  expect(f.control.execute("internal", "create", {}).internal.state).toBe("running");
  expect(() => f.control.execute("internal", "verify", {})).toThrow("control_busy");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(f.control.status().internal.state).toBe("running");
  await f.control.idle();
  expect(f.control.status().internal).toMatchObject({
    state: "succeeded",
    verified: true,
    completeness: "complete",
    machine_failure_protected: false,
  });
  expect(JSON.stringify(f.control.status())).not.toContain(f.root);
  f.control.execute("internal", "restore-candidate", {});
  await f.control.idle();
  expect(f.control.status().recovery).toMatchObject({ state: "succeeded", offline: true });
  const candidate = new Database(path.join(f.options.restoreCandidateRoot, "brain.sqlite"), {
    readonly: true,
  });
  try {
    expect(candidate.query("SELECT text FROM wiki_revisions").all()).toEqual([
      { text: "Synthetic saved Wiki body" },
    ]);
  } finally {
    candidate.close();
  }
  expect(f.store.events()).toEqual(events);
  const bytes = readFileSync(path.join(f.options.restoreCandidateRoot, "brain.sqlite"));
  f.control.execute("internal", "restore-candidate", {});
  await f.control.idle();
  expect(f.control.status().recovery.last_error).toBe("target_not_empty");
  expect(readFileSync(path.join(f.options.restoreCandidateRoot, "brain.sqlite"))).toEqual(bytes);
});

test("fixed targets reject arbitrary input and configuration overlap without touching files", async () => {
  const f = await fixture();
  for (const body of [
    null,
    [],
    { path: f.root },
    { manifest: "x" },
    { retention: 7 },
    { target: "independent" },
    { credentials: "secret" },
    { fault_domain: "independent_disk" },
  ])
    expect(() => f.control.execute("internal", "create", body)).toThrow("invalid_input");
  expect(() => f.control.execute("/private" as "internal", "create", {})).toThrow("invalid_input");
  expect(() => f.control.execute("internal", "prune" as "create", {})).toThrow("invalid_input");
  for (const restoreCandidateRoot of [
    f.root,
    f.options.snapshotRoot,
    path.join(f.options.internalBackupRoot, "candidate"),
  ])
    expect(
      () => new FixedBackupControl({ ...f.options, store: f.store, restoreCandidateRoot }),
    ).toThrow("unsafe_path");
  expect(readdirSync(f.options.internalBackupRoot)).toEqual([]);
});

test("backup subprocess entry has one fixed internal verb and rejects direct invocation", async () => {
  const entry = new URL("../../src/local-console/backup-control.ts", import.meta.url).pathname;
  const child = Bun.spawn([process.execPath, "--no-env-file", entry], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(code).toBe(1);
  expect(stderr).toBe("");
  expect(JSON.parse(stdout)).toEqual({ error: "invalid_arguments" });
  expect(stdout).not.toContain("/private/");
});

test("verification rediscovers backups after restart and corruption removes protection and blocks restore", async () => {
  const f = await fixture(true);
  f.control.execute("independent", "create", {});
  await f.control.idle();
  expect(f.control.status().independent).toMatchObject({
    verified: true,
    machine_failure_protected: true,
  });
  const restarted = new FixedBackupControl({ ...f.options, store: f.store });
  expect(() => restarted.execute("independent", "restore-candidate", {})).toThrow(
    "backup_not_verified",
  );
  restarted.execute("independent", "verify", {});
  await restarted.idle();
  expect(restarted.status().independent.latest_backup_id).toBe(
    f.control.status().independent.latest_backup_id,
  );
  const id = restarted.status().independent.latest_backup_id!;
  writeFileSync(path.join(f.options.independentBackupRoot!, id, "brain.sqlite"), "corrupt");
  restarted.execute("independent", "verify", {});
  await restarted.idle();
  expect(restarted.status().independent).toMatchObject({
    state: "failed",
    verified: false,
    machine_failure_protected: false,
    last_error: "integrity_mismatch",
  });
  expect(() => restarted.execute("independent", "restore-candidate", {})).toThrow(
    "backup_not_verified",
  );
});

test("startup discovery verifies existing backups without creating or restoring anything", async () => {
  const f = await fixture(true);
  for (const target of ["internal", "independent"] as const) {
    f.control.execute(target, "create", {});
    await f.control.idle();
  }
  const files = readdirSync(f.options.internalBackupRoot);
  const restarted = new FixedBackupControl({ ...f.options, store: f.store });
  restarted.rediscover();
  expect(restarted.status().internal.state).toBe("running");
  expect(() => restarted.execute("internal", "create", {})).toThrow("control_busy");
  await restarted.idle();
  for (const target of ["internal", "independent"] as const) {
    expect(restarted.status()[target].latest_backup_id).toBe(
      f.control.status()[target].latest_backup_id,
    );
    expect(restarted.status()[target].verified).toBe(true);
  }
  expect(readdirSync(f.options.internalBackupRoot)).toEqual(files);
  expect(readdirSync(f.root)).not.toContain("candidate");
});

test("empty startup has no backup protection and corruption is visible after discovery", async () => {
  const f = await fixture();
  f.control.rediscover();
  await f.control.idle();
  expect(f.control.status().internal).toMatchObject({
    state: "idle",
    verified: false,
    last_error: null,
  });
  f.control.execute("internal", "create", {});
  await f.control.idle();
  const id = f.control.status().internal.latest_backup_id!;
  writeFileSync(path.join(f.options.internalBackupRoot, id, "brain.sqlite"), "corrupt");
  const restarted = new FixedBackupControl({ ...f.options, store: f.store });
  restarted.rediscover();
  await restarted.idle();
  expect(restarted.status().internal).toMatchObject({
    state: "failed",
    verified: false,
    last_error: "integrity_mismatch",
  });
});

test("authenticated service startup option reports transitions and never returns paths or manifests", async () => {
  const f = await fixture();
  const { handleConsoleRequest } = await import("../../src/local-console/server.ts");
  const { SessionManager } = await import("../../src/local-console/api.ts");
  const origin = "http://127.0.0.1:43127";
  const options = { backupControl: f.control, sessions: new SessionManager() };
  const call = (route: string, init: RequestInit = {}) =>
    handleConsoleRequest(
      new Request(`${origin}${route}`, {
        ...init,
        headers: { Host: "127.0.0.1:43127", ...init.headers },
      }),
      43127,
      options,
    );
  const page = await call("/");
  const headers = {
    Cookie: page.headers.get("set-cookie")!.split(";")[0]!,
    Origin: origin,
    "X-CSRF-Token": page.headers.get("x-csrf-token")!,
    "Content-Type": "application/json",
  };
  expect(await page.text()).toContain("T01");
  expect(
    (await call("/api/backup/independent/create", { method: "POST", headers, body: "{}" })).status,
  ).toBe(503);
  const create = await call("/api/backup/internal/create", { method: "POST", headers, body: "{}" });
  expect(create.status).toBe(202);
  expect(await create.json()).toMatchObject({ internal: { state: "running" } });
  const overlap = await call("/api/backup/internal/verify", {
    method: "POST",
    headers,
    body: "{}",
  });
  expect(overlap.status).toBe(409);
  expect(await overlap.json()).toEqual({ error: { code: "control_busy" } });
  const running = await call("/api/backup/status", { headers });
  expect(await running.json()).toMatchObject({ internal: { state: "running" } });
  await f.control.idle();
  const completed = await call("/api/backup/status", { headers });
  const text = await completed.text();
  expect(JSON.parse(text).internal).toMatchObject({ state: "succeeded", verified: true });
  for (const secret of [
    f.root,
    "manifest",
    "fault_domain",
    "internal_disk",
    "independent_disk",
    "snapshotRoot",
    "retention",
    "stack",
  ])
    expect(text).not.toContain(secret);
});

test("incomplete backups cannot restore and malicious manifest identities never enter status", async () => {
  const f = await fixture(true);
  rmSync(f.options.artifactRoot, { recursive: true });
  f.control.execute("independent", "create", {});
  await f.control.idle();
  expect(f.control.status().independent).toMatchObject({
    verified: true,
    completeness: "incomplete",
    machine_failure_protected: false,
  });
  expect(() => f.control.execute("independent", "restore-candidate", {})).toThrow(
    "backup_not_verified",
  );
  const id = f.control.status().independent.latest_backup_id!;
  const manifestPath = path.join(f.options.independentBackupRoot!, id, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.backup_id = "/private/<img src=x onerror=alert(1)>";
  writeFileSync(manifestPath, JSON.stringify(manifest));
  f.control.execute("independent", "verify", {});
  await f.control.idle();
  expect(f.control.status().independent.last_error).toBe("invalid_manifest");
  expect(JSON.stringify(f.control.status())).not.toContain("/private/");
});

test("startup paths and safe config are captured, with no later caller-selected destination", async () => {
  const f = await fixture();
  const configFile = path.join(f.root, "local-console.json");
  writeFileSync(configFile, JSON.stringify({ schema_version: 1, concurrency: 1 }));
  const configFiles = [configFile];
  const options = { ...f.options, configFiles, store: f.store };
  const control = new FixedBackupControl(options);
  configFiles[0] = "/private/credential";
  options.internalBackupRoot = "/private/arbitrary";
  control.execute("internal", "create", {});
  await control.idle();
  expect(control.status().internal.state).toBe("succeeded");
  expect(readdirSync(f.options.internalBackupRoot)).toHaveLength(1);
  const snapshot = control.status();
  snapshot.internal.configured = false;
  expect(control.status().internal.configured).toBe(true);
});
