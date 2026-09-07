import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ConsoleControl } from "../../src/local-console/control.ts";
import { ArticlePipeline } from "../../src/local-console/pipeline.ts";
import type { ArticleReader } from "../../src/local-console/reader.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});
async function fixture() {
  const root = mkdtempSync("/private/tmp/brain-control-");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["sources", "snapshots"]) mkdirSync(path.join(root, name));
  const options = {
    path: path.join(root, "brain.sqlite"),
    snapshots: path.join(root, "snapshots"),
  };
  const store = new LocalConsoleStore(options);
  cleanup.push(() => store.close());
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) {
    const locator = path.join(root, "sources", `${i}.md`);
    writeFileSync(locator, `# Synthetic ${i}\nEvidence only.`);
    ids.push(
      (await store.ingest({ locator, allowlist: [path.dirname(locator)], sourceKey: `test:${i}` }))
        .version_id,
    );
  }
  // Provider boundary is deliberately gated; no receipt or model result is invented.
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const visits: string[] = [];
  const provider: import("../../src/local-console/provider.ts").PipelineProvider = {
    async execute(request) {
      visits.push(request.version_id);
      entered();
      await gate;
      throw new Error("/private/secret credential-value");
    },
  };
  const pipeline = new ArticlePipeline({
    store,
    provider,
    curator: {} as never,
    artifacts: {} as never,
  });
  const reader = {
    read() {
      throw new Error("/private/secret credential-value");
    },
  } as unknown as ArticleReader;
  const control = new ConsoleControl({ store, pipeline, reader });
  const input = {
    version_ids: ids,
    question: "What is supported?",
    revision: "control-one",
    policy: { sensitivity: "public" as const, provider_policy: "cloud_allowed" as const },
  };
  return {
    root,
    store,
    options,
    ids,
    input,
    control,
    pipeline,
    provider,
    reader,
    release,
    started,
    visits,
  };
}

test("batch pre-registers all jobs under one fixed budget and continues without a client", async () => {
  const f = await fixture();
  const accepted = f.control.batch(f.input);
  expect(accepted.job_ids).toHaveLength(14);
  const summary = f.store.budgetSummary(accepted.batch_id);
  expect(summary.max_calls).toBe(12);
  expect(summary.max_microusd).toBe(5_000_000);
  for (const version of f.ids) {
    const jobs = f.store.jobs(version).filter((j) => j.processing_revision === f.input.revision);
    expect(jobs).toHaveLength(7);
    for (const job of jobs) expect(f.store.jobBudget(job.job_id)).toBe(accepted.batch_id);
  }
  await f.started;
  expect(f.visits).toHaveLength(1);
  f.release();
  await f.control.idle();
  expect(f.visits).toEqual(f.ids);
  expect(f.store.budgetSummary(accepted.batch_id).calls_consumed).toBe(2);
  expect(f.control.jobs().every((job) => !JSON.stringify(job).includes(f.root))).toBe(true);
  // JSON object member order does not change the registered request or its budget.
  expect(
    f.control.batch({
      ...f.input,
      policy: { provider_policy: "cloud_allowed", sensitivity: "public" },
    }).batch_id,
  ).toBe(accepted.batch_id);
  await f.control.idle();
  expect(f.visits).toEqual(f.ids);
});

test("pause survives an active call and restart; resume uses persisted exact public inputs", async () => {
  const f = await fixture();
  f.control.batch(f.input);
  await f.started;
  f.control.pause();
  f.release();
  await f.control.idle();
  expect(f.visits).toHaveLength(1);
  expect(f.store.isPaused()).toBe(true);
  const secondRule = f.store
    .jobs(f.ids[1]!)
    .find((j) => j.processing_revision === f.input.revision && j.stage === "rule_score");
  expect(secondRule?.state).toBe("queued");
  f.store.close();
  const reopened = new LocalConsoleStore(f.options);
  cleanup.push(() => reopened.close());
  const pipeline = new ArticlePipeline({
    store: reopened,
    provider: f.provider,
    curator: {} as never,
    artifacts: {} as never,
  });
  const next = new ConsoleControl({ store: reopened, pipeline, reader: f.reader });
  expect(next.status().paused).toBe(true);
  // The fixture awaited the worker drain and closed its connection. Production must
  // provide equivalent liveness evidence through T07 startup recovery.
  reopened.recoverAttempts(() => false);
  next.resume();
  await next.idle();
  expect(f.visits).toEqual(f.ids);
  expect(reopened.isPaused()).toBe(false);
});

test("invalid batch inputs and late registration conflicts create no partial jobs or budgets", async () => {
  const f = await fixture();
  const before = f.store.listJobs(100);
  for (const input of [
    { ...f.input, version_ids: [] },
    { ...f.input, version_ids: Array(6).fill(f.ids[0]) },
    { ...f.input, version_ids: [f.ids[0], f.ids[0]] },
    { ...f.input, output_directory: "/tmp" },
    { ...f.input, max_calls: 99 },
    { ...f.input, policy: { sensitivity: "internal", provider_policy: "cloud_allowed" } },
    { ...f.input, version_ids: [f.ids[0], `ver_${crypto.randomUUID()}`] },
  ])
    expect(() => f.control.batch(input as typeof f.input)).toThrow();
  expect(f.store.listJobs(100)).toEqual(before);
  expect(f.store.isPaused()).toBe(true);
  const second = f.pipeline.plan({
    version_id: f.ids[1]!,
    revision: f.input.revision,
    policy: f.input.policy,
    redactionApplied: false,
    question: "Different",
  });
  f.store.registerProcessingBatch([second]);
  expect(() => f.control.batch(f.input)).toThrow();
  expect(f.store.jobs(f.ids[0]!).filter((j) => j.processing_revision === f.input.revision)).toEqual(
    [],
  );
});

test("retry targets exactly one persisted job and never clears pause", async () => {
  const f = await fixture();
  f.control.batch(f.input);
  await f.started;
  f.control.pause();
  f.release();
  await f.control.idle();
  const job = f.control.jobs().find((j) => j.stage === "semantic_score" && j.state === "failed")!;
  const otherBefore = f.store.jobs(f.ids[1]!);
  f.control.retry(job.job_id);
  await f.control.idle();
  expect(f.visits).toEqual([f.ids[0]!, f.ids[0]!]);
  expect(f.store.jobs(f.ids[1]!)).toEqual(otherBefore);
  expect(f.store.isPaused()).toBe(true);
  expect(() => f.control.retry("../../secret")).toThrow();
  const queued = f.control.jobs().find((j) => j.stage === "curate")!;
  expect(() => f.control.retry(queued.job_id)).toThrow();
});

test("optional fixed backup capability preserves existing ConsoleControl constructor and pause state", async () => {
  const f = await fixture();
  const { FixedBackupControl } = await import("../../src/local-console/backup-control.ts");
  const root = path.join(f.root, "backups");
  mkdirSync(root, { mode: 0o700 });
  const backupControl = new FixedBackupControl({
    store: f.store,
    databasePath: f.options.path,
    snapshotRoot: f.options.snapshots,
    artifactRoot: path.join(f.root, "artifacts"),
    internalBackupRoot: root,
    restoreCandidateRoot: path.join(f.root, "candidate"),
  });
  const options = { store: f.store, pipeline: f.pipeline, reader: f.reader, backupControl };
  const control = new ConsoleControl(options);
  expect(f.control.backupControl).toBeUndefined();
  expect(control.backupControl).toBe(backupControl);
  expect(control.status().backup?.independent.configured).toBe(false);
  const paused = f.store.isPaused();
  backupControl.execute("internal", "create", {});
  expect(control.status().backup?.internal.state).toBe("running");
  await backupControl.idle();
  expect(control.status().backup?.internal.state).toBe("succeeded");
  expect(f.store.isPaused()).toBe(paused);
  expect(f.visits).toEqual([]);
});
