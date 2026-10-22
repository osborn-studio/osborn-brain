import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ConsoleControl } from "../../src/local-console/control.ts";
import { ArticlePipeline } from "../../src/local-console/pipeline.ts";
import type { ArticleReader } from "../../src/local-console/reader.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const cleanup: (() => void)[] = [];
function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("required fixture value missing");
  return value;
}
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});
async function fixture() {
  const root = temporaryDirectory("brain-control-");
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

test("cloud mode cannot submit public batches or resume its internal jobs through the local queue", async () => {
  const f = await fixture();
  const control = new ConsoleControl({
    store: f.store,
    pipeline: f.pipeline,
    reader: f.reader,
    cloudMachineMode: true,
  });
  expect(() => control.batch(f.input)).toThrow("cloud_machine_only");
  const version = required(f.ids[0]);
  const input = {
    version_id: version,
    revision: "pa_11111111-1111-4111-8111-111111111111",
    question: "Synthetic",
    policy: { sensitivity: "internal" as const, provider_policy: "cloud_allowed" as const },
    redactionApplied: false,
  };
  f.store.registerProcessingBatch([f.pipeline.plan(input)], "cloud_test_batch");
  control.resume();
  await control.idle();
  expect(f.visits).toHaveLength(0);
  expect(f.store.isPaused()).toBe(false);
});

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

for (const state of ["failed", "blocked", "outcome_unknown", "conflict", "running"] as const) {
  test(`resume skips an old revision whose first unfinished stage is ${state}, preserving downstream jobs and receipts`, async () => {
    const f = await fixture();
    const versionId = required(f.ids[0]);
    const plan = f.pipeline.plan({
      version_id: versionId,
      revision: "old-prompt",
      policy: f.input.policy,
      redactionApplied: false,
      question: f.input.question,
    });
    f.store.registerProcessingBatch(
      [{ ...plan, spec: { ...plan.spec, prompt_version: "old-prompt-version" } }],
      "cbatch_resume_old_prompt",
    );
    const rule = required(
      f.store
        .jobs(versionId)
        .find((job) => job.processing_revision === "old-prompt" && job.stage === "rule_score"),
    );
    const ruleAttempt = required(f.store.claim(rule.job_id, { manual: true }));
    f.store.saveValidatedReceipt(rule.job_id, ruleAttempt.lease_token, {
      receipt_id: "fixture-rule-receipt",
      input_hash: ruleAttempt.input_hash,
      output: "fixture deterministic rule result",
      raw_receipt: "fixture rule receipt bytes; no model call",
      validator: "fixture-rule/v1",
    });
    f.store.finish(rule.job_id, ruleAttempt.lease_token);
    const semantic = required(
      f.store
        .jobs(versionId)
        .find((job) => job.processing_revision === "old-prompt" && job.stage === "semantic_score"),
    );
    const attempt = required(f.store.claim(semantic.job_id, { manual: true }));
    if (state !== "running")
      f.store.fail(semantic.job_id, attempt.lease_token, state, "fixture_terminal_failure");
    const db = new Database(f.options.path, { readonly: true });
    cleanup.push(() => db.close());
    const beforeReceipts = db.query("SELECT * FROM receipts ORDER BY receipt_id").all();
    expect(beforeReceipts).toHaveLength(1);
    const beforeJobs = f.store.jobs(versionId);
    const beforeAttempts = beforeJobs.map((job) => f.store.attempts(job.job_id));
    const beforeBudget = f.store.budgetSummary("cbatch_resume_old_prompt");
    expect(
      beforeJobs.some(
        (job) =>
          job.processing_revision === "old-prompt" &&
          job.stage === "curate" &&
          job.state === "queued",
      ),
    ).toBe(true);
    let pipelineRequests = 0;
    const upgraded = new ConsoleControl({
      store: f.store,
      reader: f.reader,
      pipeline() {
        pipelineRequests++;
        throw new Error("processing_revision_conflict");
      },
    });
    expect(f.store.pendingControlInputs()).toEqual([]);
    upgraded.resume();
    await upgraded.idle();
    upgraded.resume();
    await upgraded.idle();
    expect(pipelineRequests).toBe(0);
    expect(upgraded.status().background_error).toBeNull();
    if (state === "failed") {
      const manual = new ConsoleControl({ store: f.store, reader: f.reader, pipeline: f.pipeline });
      const beforeEvents = f.store.events();
      expect(() => manual.retry(semantic.job_id)).toThrow("processing_revision_conflict");
      await manual.idle();
      expect(manual.status().background_error).toBeNull();
      expect(f.store.events()).toEqual(beforeEvents);
      expect(f.store.pendingControlInputs()).toEqual([]);
    }
    expect(f.store.jobs(versionId)).toEqual(beforeJobs);
    expect(beforeJobs.map((job) => f.store.attempts(job.job_id))).toEqual(beforeAttempts);
    expect(f.store.budgetSummary("cbatch_resume_old_prompt")).toEqual(beforeBudget);
    expect(db.query("SELECT * FROM receipts ORDER BY receipt_id").all()).toEqual(beforeReceipts);
    expect(f.visits).toEqual([]);
  });
}

test("resume discovery retains queued and interrupted first stages and honors an explicit retry", async () => {
  const f = await fixture();
  const versionId = required(f.ids[0]);
  const plan = f.pipeline.plan({
    version_id: versionId,
    revision: "runnable",
    policy: f.input.policy,
    redactionApplied: false,
    question: f.input.question,
  });
  f.store.registerProcessingBatch([plan], "cbatch_runnable");
  const pending = () =>
    f.store.pendingControlInputs().map((id) => f.store.processingInput(id).revision);
  expect(pending()).toEqual(["runnable"]);
  const rule = required(
    f.store
      .jobs(versionId)
      .find((job) => job.processing_revision === "runnable" && job.stage === "rule_score"),
  );
  f.store.claim(rule.job_id, { manual: true });
  f.store.recoverAttempts(() => false);
  expect(f.store.readJob(rule.job_id).state).toBe("interrupted");
  expect(pending()).toEqual(["runnable"]);
  const attempt = required(f.store.claim(rule.job_id, { manual: true }));
  f.store.fail(rule.job_id, attempt.lease_token, "failed", "fixture_failure");
  expect(pending()).toEqual([]);
  f.store.retry(rule.job_id);
  expect(pending()).toEqual(["runnable"]);
  const retried = required(f.store.claim(rule.job_id, { manual: true }));
  f.store.finish(rule.job_id, retried.lease_token, { output: "fixture deterministic rule result" });
  expect(pending()).toEqual(["runnable"]); // The queued semantic stage is now first unfinished.
  expect(f.visits).toEqual([]);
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

test("inbox control exposes unconfigured state and accepts one fixed scan without dispatching article work", async () => {
  const f = await fixture();
  expect(f.control.inbox().scan.configured).toBe(false);
  expect(f.control.inbox().items).toEqual([]);
  expect(() => f.control.scanInbox({})).toThrow("inbox_unavailable");
  let scans = 0;
  let release!: () => void;
  const work = new Promise<void>((resolve) => {
    release = resolve;
  });
  const inbox = {
    view: () => ({ ...f.control.inbox(), scan: { ...f.control.inbox().scan, configured: true } }),
    scan: () => {
      scans++;
      return work;
    },
    source: () => {
      throw new Error("not_found");
    },
  };
  const control = new ConsoleControl({
    store: f.store,
    pipeline: f.pipeline,
    reader: f.reader,
    inbox,
  });
  expect(control.inbox().scan.configured).toBe(true);
  expect(control.scanInbox({})).toEqual({ accepted: true });
  expect(scans).toBe(1);
  expect(f.visits).toHaveLength(0);
  expect(f.store.isPaused()).toBe(true);
  expect(() => control.scanInbox({ root: "/private/injected" })).toThrow("invalid_input");
  expect(() => control.inboxSource("../../private")).toThrow("invalid_read_id");
  control.beginDrain();
  expect(() => control.scanInbox({})).toThrow("control_busy");
  release();
  await work;
});

test("machine controls pass an optional, validated tenant to the worker", async () => {
  const f = await fixture();
  const seen: unknown[] = [];
  const user = "11111111-1111-4111-8111-111111111111";
  const control = new ConsoleControl({
    store: f.store,
    pipeline: () => {
      throw new Error("unused");
    },
    reader: {} as ArticleReader,
    cloudMachineMode: true,
    machineControl: {
      status: () => ({}),
      abandon: () => ({}),
      setClaimsStopped: (stopped: boolean, who?: string) => {
        seen.push(["stop", stopped, who]);
      },
      requestBudgetReconciliation: (who?: string) => {
        seen.push(["request", who]);
      },
      reconcileBudget: (startup: string, e: number, a: number, ev: string, who?: string) => {
        seen.push(["reconcile", startup, e, a, ev, who]);
        return {};
      },
    },
  });
  control.machineAdmission({ stopped: true, user });
  control.machineAdmission({ stopped: false });
  control.requestMachineBudgetReconciliation({ user });
  control.reconcileMachineBudget({ startup: user, expected: 1, accounted: 2, evidence: "x", user });
  expect(seen).toEqual([
    ["stop", true, user],
    ["stop", false, undefined],
    ["request", user],
    ["reconcile", user, 1, 2, "x", user],
  ]);
  for (const bad of ["x", 7, null, "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA"])
    expect(() => control.machineAdmission({ stopped: true, user: bad })).toThrow("invalid_input");
  expect(seen).toHaveLength(4);
});
