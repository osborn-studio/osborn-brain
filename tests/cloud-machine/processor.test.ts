import { afterEach, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { hashBytes } from "../../src/capture/local-source.ts";
import { MachineBudget } from "../../src/cloud-machine/budget.ts";
import { machineProcessor } from "../../src/cloud-machine/processor.ts";
import { MachineJournal } from "../../src/cloud-machine/worker.ts";
import { machineFixture } from "../fixtures/machine-pipeline.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanup.splice(0).reverse()) clean();
});
const setup = (body?: string) =>
  machineFixture((fn) => cleanup.push(fn), body === undefined ? {} : { body });
test("actual pipeline and Curator produce all seven stages only after PA publication acknowledgement", async () => {
  const f = setup();
  let analysis: Record<string, unknown> | undefined,
    gates = 0;
  await machineProcessor(f.options)(f.source, {
    assertLive: () => {},
    checkGrant: async () => {
      gates++;
    },
    publish: async (value) => {
      analysis = value;
    },
  });
  expect(f.dispatches()).toBe(2);
  expect(gates).toBeGreaterThanOrEqual(7);
  expect(analysis?.review_status).toBe("unreviewed");
  expect(analysis?.dimensions).toHaveLength(8);
  expect(analysis?.cost_usd).toBeNull();
  expect(analysis?.pins).toEqual(f.source.pins);
  const jobs = f.store
    .listJobs(50)
    .filter((j) => j.processing_revision === `pa_${f.source.job_id}`);
  expect(jobs).toHaveLength(7);
  expect(jobs.every((j) => j.state === "succeeded")).toBe(true);
  expect(existsSync(path.join(f.options.intakeRoot, `${f.source.job_id}.md`))).toBe(false);
  const first = jobs[0];
  if (!first) throw new Error("fixture");
  expect(f.store.sourceAccessAllowed(first.version_id)).toBe(false);
  expect(f.store.listJudgments()).toHaveLength(0);
});
test("withdrawal after a paid response blocks further dispatch and publication", async () => {
  const f = setup();
  let published = false;
  await expect(
    machineProcessor(f.options)(f.source, {
      assertLive: () => {},
      checkGrant: async () => {
        if (f.dispatches()) throw new Error("withdrawn");
      },
      publish: async () => {
        published = true;
      },
    }),
  ).rejects.toThrow();
  expect(f.dispatches()).toBe(1);
  expect(published).toBe(false);
  expect(f.store.listJobs(50).some((j) => j.state === "outcome_unknown")).toBe(true);
});

test("cloud pipeline excludes generated appendices from both paid prompts while retaining original PA pins and quote bytes", async () => {
  const prefix = "# Synthetic article\r\n😀 Exact evidence.\r\n";
  const f = setup(
    prefix +
      "<!-- BATCH-20-ENTITIES-START -->\nPRIVATE_APPENDIX_SENTINEL\n<!-- BATCH-20-ENTITIES-END -->",
  );
  let published: Record<string, unknown> | undefined;
  await machineProcessor(f.options)(f.source, {
    assertLive() {},
    checkGrant: async () => {},
    publish: async (value) => {
      published = value;
    },
  });
  expect(f.prompts).toHaveLength(2);
  for (const prompt of f.prompts) expect(prompt).not.toContain("PRIVATE_APPENDIX_SENTINEL");
  expect(published?.pins).toEqual(f.source.pins);
  const claims = published?.claims as { quote: string; byte_start: number; byte_end: number }[];
  for (const claim of claims)
    expect(Buffer.from(f.source.body).subarray(claim.byte_start, claim.byte_end).toString()).toBe(
      claim.quote,
    );
  expect(f.store.listJudgments()).toHaveLength(0);
});

test("excluded appendix quotes cannot be smuggled through a provider response", async () => {
  const f = setup(
    "# Synthetic\n正文\n<!-- BATCH-20-ENTITIES-START -->\nExact evidence.\n<!-- BATCH-20-ENTITIES-END -->",
  );
  let published = false;
  await expect(
    machineProcessor(f.options)(f.source, {
      assertLive() {},
      checkGrant: async () => {},
      publish: async () => {
        published = true;
      },
    }),
  ).rejects.toThrow("processing_validation_failed");
  expect(published).toBe(false);
  expect(f.dispatches()).toBe(2);
});

test("malformed appendices stop before any paid dispatch", async () => {
  const f = setup("正文\n<!-- BATCH-20-ENTITIES-START -->\n未结束");
  await expect(
    machineProcessor(f.options)(f.source, {
      assertLive() {},
      checkGrant: async () => {},
      publish: async () => {
        throw new Error("must not publish");
      },
    }),
  ).rejects.toThrow();
  expect(f.dispatches()).toBe(0);
});

test("a body quote repeated in excluded appendix remains valid and points to original body", async () => {
  const f = setup(
    "😀 Exact evidence.\n<!-- BATCH-20-ENTITIES-START -->\nExact evidence.\n<!-- BATCH-20-ENTITIES-END -->",
  );
  let published: Record<string, unknown> | undefined;
  await machineProcessor(f.options)(f.source, {
    assertLive() {},
    checkGrant: async () => {},
    publish: async (value) => {
      published = value;
    },
  });
  expect(published?.pins).toEqual(f.source.pins);
  expect(f.dispatches()).toBe(2);
});

test("successive distinct cloud articles publish without reopening a previous source grant", async () => {
  const f = setup();
  const second = structuredClone(f.source);
  const id = "22222222-2222-4222-8222-222222222222";
  second.job_id = id;
  second.job.id = id;
  second.body = "# Second synthetic article\nExact evidence.\n";
  second.pins = {
    ...second.pins,
    saved_id: id,
    item_id: id,
    revision_id: id,
    body_hash: hashBytes(second.body),
  };
  new MachineJournal(f.store).put("source", id, second as unknown as Record<string, unknown>);
  const published: string[] = [];
  const artifactIds: string[] = [];
  for (const source of [f.source, second]) {
    await machineProcessor(f.options)(source, {
      assertLive() {},
      checkGrant: async () => {},
      publish: async (analysis) => {
        published.push(String(analysis.job_id));
        const committed = f.store
          .listJobs(100)
          .find(
            (j) => j.processing_revision === `pa_${source.job_id}` && j.stage === "commit_result",
          );
        if (!committed) throw new Error("fixture_commit_missing");
        const artifactId = f.store.readResult(committed.job_id);
        if (!artifactId) throw new Error("fixture_artifact_missing");
        for (const lookup of [artifactId, committed.version_id, committed.canonical_id])
          expect(f.store.resolveArtifact(lookup).artifact_id).toBe(artifactId);
        artifactIds.push(artifactId);
      },
    });
    const job = f.store.listJobs(100).find((j) => j.processing_revision === `pa_${source.job_id}`);
    if (!job) throw new Error("fixture_job_missing");
    expect(f.store.sourceAccessAllowed(job.version_id)).toBe(false);
    const artifactId = artifactIds.at(-1);
    if (!artifactId) throw new Error("fixture_artifact_missing");
    expect(() => f.options.reader.read(artifactId)).toThrow("source_access_blocked");
  }
  expect(published).toEqual([f.source.job_id, second.job_id]);
  expect(f.dispatches()).toBe(4);
  expect(
    f.store
      .listJobs(100)
      .filter((j) => j.processing_revision.startsWith("pa_"))
      .every((j) => j.state === "succeeded"),
  ).toBe(true);
  expect(() => f.options.reader.read(`art_${"f".repeat(64)}`)).toThrow("artifact_unavailable");
});

test("real pipeline budget refusal reaches the worker boundary with zero provider dispatches", async () => {
  const f = setup();
  const budget = new MachineBudget(f.store, {
    id: "synthetic",
    model: "deepseek-flash",
    limit_micro_cny: 1,
    input_micro_cny_per_million: 1000000,
    output_micro_cny_per_million: 1000000,
    input_token_ceiling: 1000,
    tariff_version: "synthetic",
    tariff_source: "https://synthetic.test",
  });
  await expect(
    machineProcessor({ ...f.options, budget })(f.source, {
      assertLive() {},
      async checkGrant() {},
      async publish() {
        throw new Error("unexpected");
      },
    }),
  ).rejects.toThrow("budget_exhausted");
  expect(f.dispatches()).toBe(0);
  expect(budget.status().committed_micro_cny).toBe(0);
});

test("every paid call of a task lands in that tenant's per-attempt usage statement", async () => {
  const f = setup();
  const user = f.source.user_id;
  const budget = new MachineBudget(
    f.store,
    {
      id: "synthetic-tenant",
      model: "deepseek-flash",
      limit_micro_cny: 100000000,
      input_micro_cny_per_million: 1000000,
      output_micro_cny_per_million: 1000000,
      input_token_ceiling: 1000,
      tariff_version: "synthetic",
      tariff_source: "https://synthetic.test",
    },
    user,
  );
  const other = new MachineBudget(
    f.store,
    {
      id: "synthetic-other",
      model: "deepseek-flash",
      limit_micro_cny: 100000000,
      input_micro_cny_per_million: 1000000,
      output_micro_cny_per_million: 1000000,
      input_token_ceiling: 1000,
      tariff_version: "synthetic",
      tariff_source: "https://synthetic.test",
    },
    "99999999-9999-4999-8999-999999999999",
  );
  await machineProcessor({
    ...f.options,
    budgets: (u) => (u === user ? budget : other),
  })(f.source, { assertLive() {}, async checkGrant() {}, async publish() {} });
  const usage = budget.jobUsage({ job_id: f.source.job_id, attempt: f.source.attempt }, "basis");
  expect(usage?.calls).toHaveLength(2);
  expect(usage?.total_micro_cny).toBe(budget.status().committed_micro_cny);
  expect(other.status().committed_micro_cny).toBe(0);
  expect(other.jobUsage({ job_id: f.source.job_id, attempt: 1 }, "basis")).toBeNull();
});

test("a second PA attempt of the same job runs as a fresh local batch with its own usage", async () => {
  const f = setup();
  const user = f.source.user_id;
  const budget = new MachineBudget(
    f.store,
    {
      id: "synthetic-attempts",
      model: "deepseek-flash",
      limit_micro_cny: 100000000,
      input_micro_cny_per_million: 1000000,
      output_micro_cny_per_million: 1000000,
      input_token_ceiling: 1000,
      tariff_version: "synthetic",
      tariff_source: "https://synthetic.test",
    },
    user,
  );
  const publish = async () => {};
  const context = { assertLive() {}, async checkGrant() {}, publish };
  // Attempt 1 fails after its provider calls (a stage stays failed in the local ledger).
  let calls = 0;
  const failing = {
    ...f.options,
    provider: {
      execute: async () => {
        calls += 1;
        throw new Error("provider down");
      },
    },
  };
  await expect(
    machineProcessor({ ...failing, budgets: () => budget })(f.source, context),
  ).rejects.toThrow();
  expect(calls).toBeGreaterThan(0);
  // PA re-queues the job as attempt 2: new revision, new provider calls, separate accounting.
  const second = { ...structuredClone(f.source), attempt: 2 };
  await machineProcessor({ ...f.options, budgets: () => budget })(second, context);
  expect(f.dispatches()).toBe(2);
  const revisions = new Set(f.store.listJobs(100).map((j) => j.processing_revision));
  expect(revisions.has(`pa_${f.source.job_id}`)).toBe(true);
  expect(revisions.has(`pa_${f.source.job_id}_a2`)).toBe(true);
  expect(budget.jobUsage({ job_id: f.source.job_id, attempt: 2 }, "b")?.calls).toHaveLength(2);
  expect(
    f.store
      .listJobs(100)
      .filter((j) => j.processing_revision.endsWith("_a2"))
      .every((j) => j.state === "succeeded"),
  ).toBe(true);
});
