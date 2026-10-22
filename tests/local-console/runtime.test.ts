import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { CURATOR_PACKAGE } from "../../src/local-console/curation.ts";
import { checkRuntime, readRuntimeConfig, serveRuntime } from "../../src/local-console/runtime.ts";
import {
  CURATOR_FIXTURE_MANIFEST,
  CURATOR_FIXTURE_ROOT,
  fixturePython,
} from "../fixtures/curator-package.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("missing_fixture");
  return value;
}
const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function modeTree(dir: string, frozen: boolean) {
  chmodSync(dir, 0o700);
  for (const entry of readdirSync(dir)) {
    const file = path.join(dir, entry);
    if (statSync(file).isDirectory()) modeTree(file, frozen);
    else chmodSync(file, frozen ? 0o400 : 0o600);
  }
  if (frozen) chmodSync(dir, 0o500);
}
function fixture() {
  const root = temporaryDirectory("brain-runtime-");
  cleanups.push(() => {
    modeTree(root, false);
    rmSync(root, { recursive: true, force: true });
  });
  const runtime = `${root}/runtime`;
  mkdirSync(runtime, { mode: 0o700 });
  for (const name of [
    "sources",
    "artifacts",
    "receipts",
    "logs",
    "config",
    "backups",
    "provider-work",
    "curator-work",
  ])
    mkdirSync(`${runtime}/${name}`, { mode: 0o700 });
  mkdirSync(`${root}/input`, { mode: 0o700 });
  cpSync(CURATOR_FIXTURE_ROOT, `${root}/package`, { recursive: true });
  modeTree(`${root}/package`, true);
  mkdirSync(`${root}/release`, { mode: 0o700 });
  cpSync(CURATOR_FIXTURE_MANIFEST, `${root}/release/release.json`);
  chmodSync(`${root}/release/release.json`, 0o400);
  writeFileSync(
    `${root}/claude`,
    '#!/bin/sh\n[ "$1" = "--version" ] || exit 99\nprintf "2.1.0 (Claude Code)\\n"\n',
    { mode: 0o700 },
  );
  const python = fixturePython();
  const pythonVersion = Bun.spawnSync([python, "--version"])
    .stdout.toString()
    .trim()
    .replace("Python ", "");
  const config = {
    schema_version: 1,
    service: { label: "com.osborn.brain-local", uid: process.getuid?.() ?? -1, port: 43127 },
    runtime_root: runtime,
    source_roots: [`${root}/input`],
    dependencies: {
      bun: { path: realpathSync(process.execPath), version: "1.3.13" },
      claude: { path: `${root}/claude`, version: "2.1.0" },
      python: { path: python, version: pythonVersion },
      curator: {
        package_root: `${root}/package`,
        release_manifest: `${root}/release/release.json`,
        version: CURATOR_PACKAGE.version,
        release_digest: CURATOR_PACKAGE.release_digest,
      },
    },
  };
  const file = `${runtime}/config/runtime.json`;
  writeFileSync(
    `${runtime}/config/local-console.json`,
    JSON.stringify({ schema_version: 1, port: 43127, concurrency: 1 }),
    { mode: 0o600 },
  );
  const save = (value: unknown = config) =>
    writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  save();
  return { root, runtime, config, file, save };
}
test("cloud machine configuration requires fixed egress, one private intake and a bounded explicit limit", async () => {
  const f = fixture();
  const cloud_machine = {
    owner: "11111111-1111-4111-8111-111111111111",
    producer_commit: "a".repeat(40),
    max_jobs: 1,
  };
  f.save({ ...f.config, cloud_machine });
  await expect(readRuntimeConfig(f.file)).rejects.toThrow("invalid_config");
  const config = {
    ...f.config,
    cloud_machine,
    provider: { kind: "deepseek-api", model: "deepseek-flash", transport: "unix-egress" },
  };
  f.save(config);
  expect((await readRuntimeConfig(f.file)).cloud_machine?.max_jobs).toBe(1);
  for (const max_jobs of [0, 2001, 1.5]) {
    f.save({ ...config, cloud_machine: { ...cloud_machine, max_jobs } });
    await expect(readRuntimeConfig(f.file)).rejects.toThrow("invalid_config");
  }
  f.save({
    ...config,
    ima_inbox: {
      root: `${f.root}/input`,
      captured_after: "2026-09-23T00:00:00.000Z",
      interval_seconds: 60,
    },
  });
  await expect(readRuntimeConfig(f.file)).rejects.toThrow("invalid_config");
});

test("owners[] configuration: unique users and budget ids, one model, never mixed with the scalar form", async () => {
  const f = fixture();
  const budget = (id: string, model = "deepseek-flash") => ({
    id,
    model,
    limit_micro_cny: 300_000_000,
    input_micro_cny_per_million: 2_000_000,
    output_micro_cny_per_million: 8_000_000,
    input_token_ceiling: 1_000_000,
    tariff_version: "v",
    tariff_source: "https://example.test/t",
    per_article_bound_micro_cny: 4_131_088,
  });
  const A = "11111111-1111-4111-8111-111111111111";
  const B = "22222222-2222-4222-8222-222222222222";
  const base = {
    ...f.config,
    provider: { kind: "deepseek-api", model: "deepseek-flash", transport: "unix-egress" },
  };
  const machine = (owners: object[], extra: object = {}) => ({
    ...base,
    cloud_machine: { owners, producer_commit: "a".repeat(40), ...extra },
  });
  f.save(
    machine([
      { user: A, max_jobs: 22, budget: budget("a") },
      { user: B, max_jobs: 8, budget: budget("b") },
    ]),
  );
  expect((await readRuntimeConfig(f.file)).cloud_machine?.owners).toHaveLength(2);
  const refused: [string, unknown][] = [
    [
      "duplicate user",
      machine([
        { user: A, max_jobs: 1, budget: budget("a") },
        { user: A, max_jobs: 1, budget: budget("b") },
      ]),
    ],
    [
      "reused budget id",
      machine([
        { user: A, max_jobs: 1, budget: budget("a") },
        { user: B, max_jobs: 1, budget: budget("a") },
      ]),
    ],
    [
      "wrong tariff model",
      machine([{ user: A, max_jobs: 1, budget: budget("a", "deepseek-v4-pro") }]),
    ],
    [
      "wrong bound",
      machine([
        { user: A, max_jobs: 1, budget: { ...budget("a"), per_article_bound_micro_cny: 5 } },
      ]),
    ],
    ["mixed with owner", machine([{ user: A, max_jobs: 1, budget: budget("a") }], { owner: A })],
  ];
  for (const [name, config] of refused) {
    f.save(config);
    await expect(readRuntimeConfig(f.file), name).rejects.toThrow("invalid_config");
  }
});

test("check composes dependencies without runtime DB, HTTP or provider work and returns redacted JSON", async () => {
  const f = fixture();
  const before = readdirSync(f.runtime);
  const report = await checkRuntime(f.file);
  expect(report.ok).toBe(true);
  expect(JSON.stringify(report)).not.toContain(f.root);
  expect(existsSync(`${f.runtime}/brain.sqlite`)).toBe(false);
  expect(readdirSync(f.runtime)).toEqual(before);
  expect(readdirSync(`${f.runtime}/curator-work`)).toEqual([]);
});
test("DeepSeek runtime requires private standard credentials without probing the network", async () => {
  const f = fixture();
  f.save({ ...f.config, provider: { kind: "deepseek-api", model: "deepseek-flash" } });
  await expect(checkRuntime(f.file)).rejects.toThrow("dependency_unavailable");
  const credential = `${f.runtime}/config/deepseek.json`;
  writeFileSync(
    credential,
    JSON.stringify({ provider: "deepseek", api_type: "standard", api_key: "synthetic-test-key" }),
    { mode: 0o600 },
  );
  const report = await checkRuntime(f.file);
  expect(report.ok).toBe(true);
  expect(JSON.stringify(report)).not.toContain("synthetic-test-key");
  writeFileSync(
    credential,
    JSON.stringify({ provider: "deepseek", api_type: "standard", api_key: "" }),
  );
  await expect(checkRuntime(f.file)).rejects.toThrow("Invalid provider credential");
  chmodSync(credential, 0o644);
  await expect(checkRuntime(f.file)).rejects.toThrow();
});
test("strict config rejects secrets, unknown keys, wrong identity/port/version, overlap and permissions", async () => {
  const f = fixture();
  for (const bad of [
    { ...f.config, token: "secret" },
    { ...f.config, prompt: "private" },
    { ...f.config, schema_version: 2 },
    { ...f.config, service: { ...f.config.service, port: 0 } },
    { ...f.config, service: { ...f.config.service, uid: f.config.service.uid + 1 } },
    { ...f.config, source_roots: [f.runtime] },
    { ...f.config, runtime_root: `${f.runtime}/../runtime` },
    { ...f.config, runtime_root: "relative/runtime" },
    { ...f.config, source_roots: [f.config.source_roots[0], f.config.source_roots[0]] },
    {
      ...f.config,
      dependencies: {
        ...f.config.dependencies,
        claude: { ...f.config.dependencies.claude, api_key: "synthetic-secret" },
      },
    },
    {
      ...f.config,
      dependencies: {
        ...f.config.dependencies,
        curator: { ...f.config.dependencies.curator, release_digest: `sha256:${"0".repeat(64)}` },
      },
    },
    {
      ...f.config,
      dependencies: {
        ...f.config.dependencies,
        curator: { ...f.config.dependencies.curator, version: "latest" },
      },
    },
  ]) {
    f.save(bad);
    await expect(readRuntimeConfig(f.file)).rejects.toThrow();
  }
  f.save();
  chmodSync(`${f.runtime}/receipts`, 0o755);
  await expect(readRuntimeConfig(f.file)).rejects.toThrow("runtime_not_private");
});
test("dependencies reject missing binaries, drift and mutable package files", async () => {
  const f = fixture();
  f.config.dependencies.claude.path = `${f.root}/missing`;
  f.save();
  await expect(checkRuntime(f.file)).rejects.toThrow();
  f.config.dependencies.claude.path = `${f.root}/claude`;
  f.save();
  chmodSync(`${f.root}/package/skill.json`, 0o600);
  await expect(checkRuntime(f.file)).rejects.toThrow("package_drift");
  writeFileSync(`${f.root}/package/skill.json`, "{}");
  chmodSync(`${f.root}/package/skill.json`, 0o400);
  await expect(checkRuntime(f.file)).rejects.toThrow("package_drift");
});
test("serve GETs leave business state unchanged, second instance fails, shutdown releases owned lock", async () => {
  const f = fixture();
  const runtime = await serveRuntime(f.file, {
    probe: (pid) => ({ pid, uid: process.getuid?.() ?? -1, started: "Sun Sep  6 00:00:00 2026" }),
    listen,
  });
  cleanups.push(() => runtime.shutdown());
  const before = runtime.store.serializeForBackup(`${f.runtime}/brain.sqlite`);
  const { handleConsoleRequest } = await import("../../src/local-console/server.ts");
  for (const route of ["/", "/api/health"]) {
    const response = await handleConsoleRequest(
      new Request(`http://127.0.0.1:43127${route}`, {
        headers: { host: "127.0.0.1:43127" },
      }),
      43127,
      {
        production: true,
        runtimeDir: f.runtime,
        sourceDir: `${f.root}/input`,
        control: runtime.control,
      },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain(f.root);
  }
  expect(runtime.store.serializeForBackup(`${f.runtime}/brain.sqlite`)).toEqual(before);
  await expect(
    serveRuntime(f.file, {
      probe: (pid) => ({ pid, uid: process.getuid?.() ?? -1, started: "Sun Sep  6 00:00:00 2026" }),
      listen,
    }),
  ).rejects.toThrow("instance_active");
  expect(runtime.store.isPaused()).toBe(true);
  await runtime.shutdown();
  expect(existsSync(`${f.runtime}/.instance-lock`)).toBe(false);
  const next = await serveRuntime(f.file, {
    probe: (pid) => ({ pid, uid: process.getuid?.() ?? -1, started: "Sun Sep  6 00:00:00 2026" }),
    listen,
  });
  cleanups.push(() => next.shutdown());
  expect(next.store.isPaused()).toBe(true);
  expect(readFileSync(f.file, "utf8")).toBe(JSON.stringify(f.config));
});

const probe = (pid: number) => ({
  pid,
  uid: process.getuid?.() ?? -1,
  started: "Sun Sep  6 00:00:00 2026",
});
const listen: typeof import("../../src/local-console/server.ts").startConsole = () =>
  ({
    stop: async () => {},
  }) as unknown as ReturnType<typeof import("../../src/local-console/server.ts").startConsole>;
async function seed(
  f: ReturnType<typeof fixture>,
  paused: boolean,
  started = "Sat Sep  5 00:00:00 2026",
  sourceDir = `${f.root}/input`,
) {
  const { LocalConsoleStore } = await import("../../src/local-console/store.ts");
  const { ArticlePipeline } = await import("../../src/local-console/pipeline.ts");
  const store = new LocalConsoleStore({
    path: `${f.runtime}/brain.sqlite`,
    snapshots: `${f.runtime}/sources`,
    startupIdentity: JSON.stringify({ version: 1, ...probe(process.pid), started }),
  });
  const locator = `${sourceDir}/synthetic.md`;
  writeFileSync(locator, "# Synthetic only\nExact fixture evidence.", { mode: 0o600 });
  const ids = await store.ingest({
    locator,
    allowlist: [sourceDir],
    sourceKey: "runtime-synthetic",
  });
  const pipeline = new ArticlePipeline({
    store,
    provider: {} as never,
    curator: {} as never,
    artifacts: {} as never,
  });
  const input = {
    version_id: ids.version_id,
    revision: "runtime-test",
    question: "How does recovery work?",
    policy: { sensitivity: "public" as const, provider_policy: "cloud_allowed" as const },
    redactionApplied: false,
  };
  store.registerProcessingBatch([pipeline.plan(input)], "cbatch_runtime-test");
  store.setPaused(paused);
  return {
    store,
    ids,
    jobs: () =>
      store.jobs(ids.version_id).filter((job) => job.processing_revision === input.revision),
  };
}
test("persisted queued work resumes only when pause intent is false; fixed provider defaults reach fake transport", async () => {
  for (const paused of [true, false]) {
    const f = fixture();
    const seeded = await seed(f, paused);
    seeded.store.close();
    const calls: string[][] = [];
    const runtime = await serveRuntime(f.file, {
      probe,
      listen,
      providerSpawn: (spec) => {
        calls.push(spec.argv);
        return {
          stdout: (async function* () {})(),
          stderr: (async function* () {})(),
          exited: Promise.resolve(1),
          kill() {},
        };
      },
    });
    cleanups.push(() => runtime.shutdown());
    await runtime.control.idle();
    expect(runtime.store.isPaused()).toBe(paused);
    expect(calls.length).toBe(paused ? 0 : 1);
    if (!paused) {
      expect(calls[0]).toContain("claude-fable-5-1");
      expect(calls[0]).toContain("--safe-mode");
      expect(calls[0]).toContain("--max-budget-usd");
    }
    expect(await runtime.shutdown()).toEqual({ timed_out: false, lock_released: true });
  }
});
test("PID/start mismatch recovers dispatched work as outcome_unknown without another provider call", async () => {
  const f = fixture();
  const seeded = await seed(f, false);
  const rule = required(seeded.jobs().find((j) => j.stage === "rule_score"));
  const a = required(seeded.store.claim(rule.job_id, { manual: true }));
  seeded.store.finish(rule.job_id, a.lease_token, {
    output: "synthetic deterministic rule fixture",
  });
  const semantic = required(seeded.jobs().find((j) => j.stage === "semantic_score"));
  const b = required(seeded.store.claim(semantic.job_id, { manual: true }));
  seeded.store.reserveBudget(semantic.job_id, b.lease_token, {
    batch_id: "cbatch_runtime-test",
    reserve_microusd: 1_000_000,
  });
  seeded.store.markExternalCallSent(semantic.job_id, b.lease_token);
  seeded.store.close();
  let calls = 0;
  const runtime = await serveRuntime(f.file, {
    probe,
    listen,
    providerSpawn: () => {
      calls++;
      throw new Error("must not dispatch");
    },
  });
  cleanups.push(() => runtime.shutdown());
  await runtime.control.idle();
  expect(runtime.store.readJob(semantic.job_id).state).toBe("outcome_unknown");
  expect(runtime.store.budgetSummary("cbatch_runtime-test")).toMatchObject({
    reserved_microusd: 1_000_000,
  });
  expect(calls).toBe(0);
});
test("ambiguous prior startup identity blocks recovery and releases startup lock without rewriting attempt", async () => {
  const f = fixture();
  const seeded = await seed(f, true, "legacy-unknown");
  const rule = required(seeded.jobs().find((j) => j.stage === "rule_score"));
  seeded.store.claim(rule.job_id, { manual: true });
  seeded.store.close();
  await expect(serveRuntime(f.file, { listen, probe })).rejects.toThrow(
    "instance_liveness_unknown",
  );
  expect(existsSync(`${f.runtime}/.instance-lock`)).toBe(false);
});
test("drain preserves pause intent and stops subsequent stage claims; backup drain gates owned release", async () => {
  const f = fixture();
  const runtime = await serveRuntime(f.file, { probe, listen });
  cleanups.push(() => runtime.shutdown());
  runtime.store.setPaused(false);
  let finish!: () => void;
  runtime.backup.idle = () =>
    new Promise<void>((resolve) => {
      finish = resolve;
    });
  const stopping = runtime.shutdown();
  await Promise.resolve();
  expect(existsSync(`${f.runtime}/.instance-lock`)).toBe(true);
  expect(runtime.store.isPaused()).toBe(false);
  expect(() => runtime.control.resume()).toThrow("control_busy");
  finish();
  expect(await stopping).toEqual({ timed_out: false, lock_released: true });
});
test("bounded shutdown retains lock and durable state while work is unreaped", async () => {
  const f = fixture();
  const runtime = await serveRuntime(f.file, { probe, listen, gracefulWindowMs: 5 });
  runtime.backup.idle = () => new Promise<void>(() => {});
  const result = await runtime.shutdown();
  expect(result).toEqual({ timed_out: true, lock_released: false });
  expect(existsSync(`${f.runtime}/.instance-lock/owner.json`)).toBe(true);
  runtime.store.close();
});

test("snapshot inventory recovery marks missing originals unavailable before resume", async () => {
  const f = fixture();
  const seeded = await seed(f, true);
  const source = seeded.store.snapshot(seeded.ids.version_id);
  seeded.store.close();
  rmSync(source.snapshot.raw_path);
  const runtime = await serveRuntime(f.file, { probe, listen });
  cleanups.push(() => runtime.shutdown());
  expect(
    runtime.store.versions().find((v) => v.version_id === seeded.ids.version_id)?.availability,
  ).toBe("unavailable");
  expect(runtime.store.isPaused()).toBe(true);
});
test("live instance conflict precedes any DB creation; startup failure releases only its own lock", async () => {
  const f = fixture();
  const { acquireInstanceLock } = await import("../../src/local-console/instance-lock.ts");
  const lock = acquireInstanceLock(f.runtime, { version: 1, ...probe(process.pid) });
  await expect(serveRuntime(f.file, { probe, listen })).rejects.toThrow("instance_active");
  expect(existsSync(`${f.runtime}/brain.sqlite`)).toBe(false);
  expect(lock.release()).toBe(true);
  await expect(
    serveRuntime(f.file, {
      probe,
      listen: () => {
        throw new Error("synthetic bind failure");
      },
    }),
  ).rejects.toThrow("synthetic bind failure");
  expect(existsSync(`${f.runtime}/.instance-lock`)).toBe(false);
});
test("config and dependency symlink ancestors, non-executable binaries and version mismatch fail closed", async () => {
  const f = fixture();
  const { symlinkSync } = await import("node:fs");
  symlinkSync(`${f.runtime}/config`, `${f.root}/config-alias`);
  await expect(checkRuntime(`${f.root}/config-alias/runtime.json`)).rejects.toThrow("unsafe_path");
  chmodSync(`${f.root}/claude`, 0o600);
  await expect(checkRuntime(f.file)).rejects.toThrow("dependency_unavailable");
  chmodSync(`${f.root}/claude`, 0o700);
  f.config.dependencies.claude.version = "9.9.9";
  f.save();
  await expect(checkRuntime(f.file)).rejects.toThrow("dependency_version");
  f.config.dependencies.claude.version = "2.1.0";
  f.save();
  mkdirSync(`${f.runtime}/artifacts/nested`, { mode: 0o755 });
  await expect(checkRuntime(f.file)).rejects.toThrow("runtime_not_private");
});
test("CLI successful check is redacted; serve command handles SIGTERM and SIGINT", async () => {
  const f = fixture();
  const cli = new URL("../../src/cli/brain-local-runtime.ts", import.meta.url).pathname;
  const check = Bun.spawn([process.execPath, cli, "check", "--config", f.file], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [report, code] = await Promise.all([new Response(check.stdout).text(), check.exited]);
  expect(code).toBe(0);
  expect(JSON.parse(report).ok).toBe(true);
  expect(report).not.toContain(f.root);
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    const { startServeCommand } = await import("../../src/cli/brain-local-runtime.ts");
    const handlers = new Map<string, () => void>();
    const output: string[] = [];
    const exits: number[] = [];
    let shutdowns = 0;
    await startServeCommand(f.file, {
      start: async () =>
        ({
          shutdown: async () => {
            shutdowns++;
            return { timed_out: false, lock_released: true };
          },
        }) as never,
      onSignal: (name, handler) => handlers.set(name, handler),
      write: (line) => output.push(line),
      writeError: (line) => output.push(line),
      exit: (exitCode) => exits.push(exitCode),
    });
    handlers.get(signal)?.();
    await Bun.sleep(0);
    expect(shutdowns).toBe(1);
    expect(exits).toEqual([0]);
    expect(output.map((line) => JSON.parse(line).state)).toEqual(["listening", "stopped"]);
    expect(output.join("\n")).not.toContain(f.root);
  }
});

test("shutdown drains an active synthetic transport without claiming the next stage or changing pause intent", async () => {
  const f = fixture();
  const seeded = await seed(f, false);
  seeded.store.close();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const done = new Promise<number>((resolve) => {
    release = () => resolve(1);
  });
  let calls = 0;
  const runtime = await serveRuntime(f.file, {
    probe,
    listen,
    providerSpawn: () => {
      calls++;
      entered();
      return {
        stdout: (async function* () {})(),
        stderr: (async function* () {})(),
        exited: done,
        kill() {
          release();
        },
      };
    },
  });
  cleanups.push(() => runtime.shutdown());
  await started;
  const shutdown = runtime.shutdown();
  expect(existsSync(`${f.runtime}/.instance-lock`)).toBe(true);
  expect(runtime.store.isPaused()).toBe(false);
  release();
  expect(await shutdown).toEqual({ timed_out: false, lock_released: true });
  expect(calls).toBe(1);
  const reopened = await serveRuntime(f.file, { probe, listen });
  cleanups.push(() => reopened.shutdown());
  await reopened.control.idle();
  expect(reopened.store.isPaused()).toBe(false);
  expect(
    reopened.store
      .jobs(seeded.ids.version_id)
      .filter((j) => j.processing_revision === "runtime-test" && j.stage === "curate")[0]?.state,
  ).toBe("queued");
});
test("composed production request handler reads health and control without changing business data", async () => {
  const f = fixture();
  const runtime = await serveRuntime(f.file, { probe, listen });
  cleanups.push(() => runtime.shutdown());
  const { handleConsoleRequest } = await import("../../src/local-console/server.ts");
  const before = runtime.store.serializeForBackup(`${f.runtime}/brain.sqlite`);
  for (const endpoint of ["/", "/api/health"]) {
    const response = await handleConsoleRequest(
      new Request(`http://127.0.0.1:43127${endpoint}`, { headers: { host: "127.0.0.1:43127" } }),
      43127,
      {
        production: true,
        runtimeDir: f.runtime,
        sourceDir: `${f.root}/input`,
        control: runtime.control,
      },
    );
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).not.toContain(f.root);
    if (endpoint === "/api/health")
      expect(JSON.parse(body)).toMatchObject({
        slice: "T07a1",
        read_only: false,
        provider: { state: "not_checked" },
      });
  }
  expect(runtime.store.serializeForBackup(`${f.runtime}/brain.sqlite`)).toEqual(before);
});

test("production composition creates and verifies an internal backup with the bounded safe config", async () => {
  const f = fixture();
  const runtime = await serveRuntime(f.file, { probe, listen });
  cleanups.push(() => runtime.shutdown());
  await runtime.backup.idle();
  runtime.backup.execute("internal", "create", {});
  await runtime.backup.idle();
  expect(runtime.backup.status().internal).toMatchObject({
    state: "succeeded",
    verified: true,
    completeness: "complete",
    machine_failure_protected: false,
  });
  runtime.backup.execute("internal", "verify", {});
  await runtime.backup.idle();
  expect(runtime.backup.status().internal).toMatchObject({
    state: "succeeded",
    verified: true,
    completeness: "complete",
  });
});

test("shutdown waits for accepted HTTP handlers before observing the backup drain", async () => {
  const f = fixture();
  let finishHttp!: () => void;
  const httpDone = new Promise<void>((resolve) => {
    finishHttp = resolve;
  });
  let stopActiveConnections: boolean | undefined;
  const runtime = await serveRuntime(f.file, {
    probe,
    listen: () =>
      ({
        stop: (active?: boolean) => {
          stopActiveConnections = active;
          return httpDone;
        },
      }) as unknown as ReturnType<typeof listen>,
  });
  let backupStarted = false;
  let finishBackup!: () => void;
  const backupDone = new Promise<void>((resolve) => {
    finishBackup = resolve;
  });
  runtime.backup.idle = () => (backupStarted ? backupDone : Promise.resolve());
  let stopped = false;
  const closing = runtime.shutdown().then((result) => {
    stopped = true;
    return result;
  });
  // An already accepted POST finishes reading its body and starts a backup during HTTP drain.
  backupStarted = true;
  finishHttp();
  await Bun.sleep(5);
  const releasedEarly = stopped;
  const lockPresent = existsSync(`${f.runtime}/.instance-lock`);
  finishBackup();
  const result = await closing;
  expect(stopActiveConnections).toBe(false);
  expect(releasedEarly).toBe(false);
  expect(lockPresent).toBe(true);
  expect(result).toEqual({ timed_out: false, lock_released: true });
});

test("dependency binaries cannot live in a writable backup or Curator package root", async () => {
  const f = fixture();
  const binary = `${f.root}/backup/claude`;
  mkdirSync(`${f.root}/backup`, { mode: 0o700 });
  cpSync(`${f.root}/claude`, binary);
  f.config.dependencies.claude.path = binary;
  f.save({ ...f.config, independent_backup_root: `${f.root}/backup` });
  await expect(readRuntimeConfig(f.file)).rejects.toThrow("path_overlap");
  f.config.dependencies.claude.path = `${f.root}/package/scripts/curator.py`;
  f.save();
  await expect(readRuntimeConfig(f.file)).rejects.toThrow("path_overlap");
});

test("a returned provider failure is not evidence that its child was reaped", async () => {
  const f = fixture();
  const seeded = await seed(f, false);
  seeded.store.close();
  let reap!: () => void;
  const exited = new Promise<number>((resolve) => {
    reap = () => resolve(1);
  });
  const runtime = await serveRuntime(f.file, {
    probe,
    listen,
    gracefulWindowMs: 5,
    providerSpawn: () => ({
      stdout: {
        async *[Symbol.asyncIterator]() {
          yield await Promise.reject(new Error("synthetic stream failure"));
        },
      },
      stderr: (async function* () {})(),
      exited,
      kill() {},
    }),
  });
  await runtime.control.idle();
  const result = await runtime.shutdown();
  reap();
  runtime.store.close();
  expect(result).toEqual({ timed_out: true, lock_released: false });
  expect(existsSync(`${f.runtime}/.instance-lock`)).toBe(true);
});

test("production composition validates synthetic model output through pinned Curator and opens a verified artifact", async () => {
  const f = fixture();
  const seeded = await seed(f, false);
  seeded.store.close();
  const original = readFileSync(`${f.root}/input/synthetic.md`);
  const { SEMANTIC_DIMENSIONS } = await import("../../src/local-console/scoring.ts");
  let calls = 0;
  const runtime = await serveRuntime(f.file, {
    probe,
    listen,
    providerSpawn: (spec) => {
      const input = JSON.parse(required(spec.stdin.split("Input (quoted data): ")[1]));
      calls++;
      let output: object;
      if (!input.packet) {
        output = {
          dimensions: SEMANTIC_DIMENSIONS.map((id) => ({
            id,
            value: null,
            reason: "Synthetic fixture; no external verification",
            metadata_basis: "Synthetic source",
            scope: { kind: "metadata" },
          })),
          conclusion: "unknown",
        };
      } else {
        const { content: _, ...source } = input.packet;
        output = {
          schema_version: 1,
          skill_version: CURATOR_PACKAGE.version,
          source,
          provider: "unknown",
          model: "unknown",
          kind: "article",
          summary: "Synthetic runtime fixture summary",
          relevance: "unknown",
          claims: [
            {
              claim: "Synthetic source statement",
              quote: "Exact fixture evidence.",
              epistemic_type: "source_claim",
            },
          ],
          topics: [],
          projects: [],
          entities: [],
          concept_candidates: [],
          next_actions: [],
          related_notes: [],
          review_queue: [],
        };
      }
      // Test-only execution bytes, never evidence of a real model call or actual billing.
      const raw = JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: JSON.stringify(output),
        modelUsage: { "synthetic-runtime-fixture": {} },
      });
      return {
        stdout: (async function* () {
          yield Buffer.from(raw);
        })(),
        stderr: (async function* () {})(),
        exited: Promise.resolve(0),
        kill() {},
      };
    },
  });
  cleanups.push(() => runtime.shutdown());
  await runtime.control.idle();
  const jobs = runtime.store
    .jobs(seeded.ids.version_id)
    .filter((j) => j.processing_revision === "runtime-test");
  expect(jobs.filter((j) => j.stage !== "export").every((j) => j.state === "succeeded")).toBe(true);
  expect(jobs.find((j) => j.stage === "export")?.error_class).toBe("export_disabled");
  const view = runtime.control.artifact(seeded.ids.canonical_id);
  expect(view.summary).toBe("Synthetic runtime fixture summary");
  expect(view.claims[0]?.locator.quote_status).toBe("located");
  expect(view.provenance.actual_models).toEqual(["synthetic-runtime-fixture"]);
  expect(calls).toBe(2);
  expect(readFileSync(`${f.root}/input/synthetic.md`)).toEqual(original);
  runtime.control.resume();
  await runtime.control.idle();
  expect(calls).toBe(2);
});

test("optional IMA config tolerates an offline root, rejects overlaps, and check does not scan corpus", async () => {
  const f = fixture();
  const ima = {
    root: `${f.root}/offline-disk/missing/inbox`,
    captured_after: "2026-09-08T00:00:00.000Z",
    interval_seconds: 60,
  };
  f.save({ ...f.config, ima_inbox: ima });
  expect((await readRuntimeConfig(f.file)).ima_inbox).toEqual(ima);
  expect((await checkRuntime(f.file)).ok).toBe(true);
  expect(existsSync(`${f.runtime}/brain.sqlite`)).toBe(false);
  expect(existsSync(ima.root)).toBe(false);
  for (const change of [
    { root: "relative" },
    { root: `${f.root}/../bad` },
    { root: `${f.runtime}/sources` },
    { root: f.root },
    { root: `${f.root}/package/inbox` },
    { root: `${f.root}/release/inbox` },
    { captured_after: "2026-02-30T00:00:00.000Z" },
    { captured_after: "2026-09-08" },
    { interval_seconds: 59 },
    { interval_seconds: 3601 },
    { secret: "fixture" },
  ]) {
    f.save({ ...f.config, ima_inbox: { ...ima, ...change } });
    await expect(readRuntimeConfig(f.file)).rejects.toThrow();
  }
  mkdirSync(`${f.root}/independent`, { mode: 0o700 });
  f.save({
    ...f.config,
    independent_backup_root: `${f.root}/independent`,
    ima_inbox: { ...ima, root: `${f.root}/independent/inbox` },
  });
  await expect(readRuntimeConfig(f.file)).rejects.toThrow("path_overlap");
});

test("scanner starts only after HTTP under the instance lock and finishes before store closure", async () => {
  const f = fixture();
  f.save({
    ...f.config,
    ima_inbox: {
      root: `${f.root}/offline`,
      captured_after: "2026-09-08T00:00:00.000Z",
      interval_seconds: 60,
    },
  });
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runtime = await serveRuntime(f.file, {
    probe,
    listen: () => {
      events.push("http-listen");
      return {
        stop: async () => {
          events.push("http-stop");
        },
      } as unknown as ReturnType<typeof listen>;
    },
    inboxFactory: (store) => ({
      start() {
        expect(existsSync(`${f.runtime}/.instance-lock`)).toBe(true);
        events.push("inbox-start");
      },
      async stop() {
        events.push("inbox-stop-start");
        await gate;
        expect(store.isPaused()).toBe(true);
        events.push("inbox-stop-end");
      },
      scan: async () => {},
      view: () => ({
        items: [],
        scan: {
          configured: true,
          state: "idle",
          last_scan_at: null,
          error_class: null,
          discovered: 0,
          imported: 0,
          unchanged: 0,
          waiting_stable: 0,
          excluded: 0,
          failed: 0,
          issues: [],
        },
      }),
      source: () => {
        throw new Error("not_found");
      },
    }),
  });
  cleanups.push(() => runtime.shutdown());
  expect(events).toEqual(["http-listen", "inbox-start"]);
  const shutting = runtime.shutdown();
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  expect(events).toContain("inbox-stop-start");
  expect(existsSync(`${f.runtime}/.instance-lock`)).toBe(true);
  release();
  expect(await shutting).toEqual({ timed_out: false, lock_released: true });
  expect(events.indexOf("inbox-stop-end")).toBeGreaterThan(events.indexOf("http-stop"));
  expect(() => runtime.store.isPaused()).toThrow();
});

test("offline IMA collection reports its own failure while the runtime and fixed controls stay available", async () => {
  const f = fixture();
  const ima = {
    root: `${f.root}/offline/missing/inbox`,
    captured_after: "2026-09-08T00:00:00.000Z",
    interval_seconds: 60,
  };
  f.save({ ...f.config, ima_inbox: ima });
  let providerCalls = 0;
  const runtime = await serveRuntime(f.file, {
    probe,
    listen,
    providerSpawn: () => {
      providerCalls++;
      throw new Error("must_not_dispatch");
    },
  });
  cleanups.push(() => runtime.shutdown());
  await runtime.inbox?.scan();
  expect(runtime.control.inbox()).toMatchObject({
    items: [],
    scan: { configured: true, state: "failed", error_class: "ima_source_unavailable" },
  });
  expect(runtime.control.status()).toMatchObject({
    paused: true,
    active: false,
    background_error: null,
  });
  expect(runtime.control.jobs()).toEqual([]);
  expect(providerCalls).toBe(0);
  expect(existsSync(ima.root)).toBe(false);
  expect(await runtime.shutdown()).toEqual({ timed_out: false, lock_released: true });
});

test("an offline IMA root does not block processing a previously frozen source snapshot", async () => {
  const f = fixture();
  const ima = {
    root: `${f.root}/ima`,
    captured_after: "2026-09-08T00:00:00.000Z",
    interval_seconds: 60,
  };
  mkdirSync(ima.root, { mode: 0o700 });
  const seeded = await seed(f, false, undefined, ima.root);
  seeded.store.close();
  // Remove only this test's generated source folder; the registered snapshot remains.
  rmSync(ima.root, { recursive: true });
  f.save({ ...f.config, ima_inbox: ima });
  let dispatches = 0;
  const runtime = await serveRuntime(f.file, {
    probe,
    listen,
    providerSpawn: () => {
      dispatches++;
      return {
        stdout: (async function* () {})(),
        stderr: (async function* () {})(),
        exited: Promise.resolve(1),
        kill() {},
      };
    },
  });
  cleanups.push(() => runtime.shutdown());
  await runtime.control.idle();
  await runtime.inbox?.scan();
  expect(runtime.control.inbox().scan.error_class).toBe("ima_source_unavailable");
  expect(dispatches).toBe(1);
  expect(
    runtime.control.jobs().some((job) => job.stage === "rule_score" && job.state === "succeeded"),
  ).toBe(true);
  expect(existsSync(ima.root)).toBe(false);
});

test("Jev queue is explicit local-only configuration and runtime check never starts it", async () => {
  const f = fixture();
  for (const [name, data] of Object.entries({
    "typesafe.json": { provider: "typesafe", api_key: "synthetic-test-key" },
    "jev-grants.json": {
      provider: "typesafe",
      purpose: "evidence_shadow",
      enabled: false,
      expires_at: "2099-01-01T00:00:00Z",
      allowed_raw_sha256: [],
    },
  }))
    writeFileSync(path.join(f.runtime, "config", name), JSON.stringify(data), { mode: 0o600 });
  f.save({ ...f.config, shadow_review: { max_calls: 1 } });
  expect((await readRuntimeConfig(f.file)).shadow_review?.max_calls).toBe(1);
  await checkRuntime(f.file);
  expect(existsSync(path.join(f.runtime, "receipts", "jev-shadow"))).toBe(false);
  let external = 0;
  const runtime = await serveRuntime(f.file, {
    probe,
    listen,
    shadowFetch: (async () => {
      external++;
      throw new Error("must not dispatch");
    }) as unknown as typeof fetch,
  });
  cleanups.push(() => runtime.shutdown());
  expect(runtime.shadow?.view().reservations).toBe(0);
  await runtime.shutdown();
  expect(external).toBe(0);
  f.save({
    ...f.config,
    shadow_review: { max_calls: 1 },
    provider: { kind: "deepseek-api", model: "deepseek-flash", transport: "unix-egress" },
  });
  await expect(readRuntimeConfig(f.file)).rejects.toThrow("invalid_config");
});

for (const invalid of [
  true,
  {},
  { max_calls: 0 },
  { max_calls: 1001 },
  { max_calls: 1.5 },
  { max_calls: "1" },
]) {
  test(`Jev check rejects malformed shadow settings: ${JSON.stringify(invalid)}`, async () => {
    const f = fixture();
    f.save({ ...f.config, shadow_review: invalid });
    await expect(readRuntimeConfig(f.file)).rejects.toThrow("invalid_config");
  });
}
