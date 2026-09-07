import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { hashBytes } from "../../src/capture/local-source.ts";
import { ArtifactStore, buildArtifact } from "../../src/local-console/artifacts.ts";
import { type CuratorPacket, CuratorRuntime } from "../../src/local-console/curation.ts";
import {
  ArticlePipeline,
  type PipelineInput,
  reportedBudgetCost,
} from "../../src/local-console/pipeline.ts";
import type {
  PipelineProvider,
  ProviderEnvelope,
  ProviderExecutionHooks,
  ProviderRequest,
} from "../../src/local-console/provider.ts";
import { ArticleReader } from "../../src/local-console/reader.ts";
import { SEMANTIC_DIMENSIONS } from "../../src/local-console/scoring.ts";
import { LocalConsoleStore, STAGES } from "../../src/local-console/store.ts";

function required<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error("missing_fixture");
  return value;
}
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});
const body =
  "\uFEFF# Synthetic only\r\n😀 Exact evidence.\r\nExact evidence.\n<script>alert('untrusted')</script>";
class FakeProvider implements PipelineProvider {
  requests: ProviderRequest[] = [];
  mode = "success";
  afterDispatch?: () => void;
  async execute(request: ProviderRequest, hooks: ProviderExecutionHooks) {
    this.requests.push(request);
    const blocked = this.mode === "blocked";
    if (!blocked) {
      hooks.onDispatch();
      this.afterDispatch?.();
    }
    let output: Record<string, unknown>;
    if (request.operation === "score") {
      output = {
        dimensions: SEMANTIC_DIMENSIONS.map((id) => ({
          id,
          value: null,
          reason: "No external checks",
          metadata_basis: "Synthetic partial source",
          scope: { kind: "metadata" },
        })),
        conclusion: "unknown",
      };
      if (this.mode === "bad_semantic")
        Object.assign(required((output.dimensions as object[])[0]), {
          evidence_quote: "Invented absent evidence",
          metadata_basis: undefined,
          scope: { kind: "source" },
        });
    } else {
      const packet = JSON.parse(required(request.prompt.split("Input (quoted data): ")[1]))
        .packet as CuratorPacket;
      const { content: _, ...source } = packet;
      output = {
        schema_version: 1,
        skill_version: "0.8.0-osborn.2",
        source,
        provider: "unknown",
        model: "unknown",
        kind: "article",
        summary: "<img src=x onerror=alert(1)> Synthetic summary",
        relevance: "Unknown",
        claims: [
          {
            claim: "Source statement",
            quote: this.mode === "bad_quote" ? "Invented quote" : "Exact evidence.",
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
    const unknown = this.mode === "unknown";
    const failed = this.mode === "failed";
    // Synthetic execution fixture, never presented as a real model receipt.
    const raw =
      blocked || unknown
        ? null
        : Buffer.from(JSON.stringify({ fixture: true, output, cost_usd: 0.000001 }));
    const envelope: ProviderEnvelope = {
      schema_version: 1,
      operation: request.operation,
      run_id: request.run_id,
      trace_id: request.trace_id,
      input_hash: request.input_hash,
      provider: "claude-cli",
      requested_model: request.model ?? "claude-fable-5-1",
      actual_models: blocked ? ["unknown"] : ["fixture-model"],
      started_at: "2026-09-06T00:00:00.000Z",
      finished_at: "2026-09-06T00:00:00.001Z",
      status: blocked ? "blocked" : unknown ? "outcome_unknown" : failed ? "failed" : "succeeded",
      output: blocked || unknown || failed ? null : JSON.parse(JSON.stringify(output)),
      usage: null,
      cost_usd: raw ? 0.000001 : null,
      cost_basis: raw ? "reported" : "unknown",
      error_class: blocked
        ? "policy_denied"
        : unknown
          ? "unknown_outcome"
          : failed
            ? "auth_required"
            : null,
      raw_receipt_hash: raw ? hashBytes(raw) : null,
    };
    return { envelope, dispatched: !blocked, rawReceipt: raw };
  }
}
async function fixture(exporter: "success" | "fail" | "disabled" = "success") {
  const root = mkdtempSync("/private/tmp/brain-pipeline-");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["sources", "snapshots", "work", "artifacts"])
    mkdirSync(path.join(root, name), { mode: 0o700 });
  const locator = path.join(root, "sources", "synthetic.md");
  writeFileSync(locator, body);
  const storeOptions = {
    path: path.join(root, "brain.sqlite"),
    snapshots: path.join(root, "snapshots"),
  };
  const store = new LocalConsoleStore(storeOptions);
  cleanup.push(() => store.close());
  const ids = await store.ingest({
    locator,
    allowlist: [path.dirname(locator)],
    sourceKey: "synthetic",
    sourceCompleteness: "partial",
  });
  const artifacts = new ArtifactStore({
    artifactRoot: path.join(root, "artifacts"),
    sourceRoots: [path.dirname(locator)],
  });
  const curator = new CuratorRuntime({
    pythonPath: realpathSync("/opt/homebrew/bin/python3"),
    packageRoot:
      "/Volumes/AIMATE_WORK/Developer/CodeX/osborn-skill-catalog-curator/skills/content/osborn-vault-curator",
    releaseManifest:
      "/Volumes/AIMATE_WORK/Developer/CodeX/osborn-skill-catalog-curator/releases/organization__osborn/content.osborn-vault-curator/0.8.0-osborn.2.json",
    workRoot: path.join(root, "work"),
    artifactRoot: path.join(root, "artifacts"),
    snapshotRoot: storeOptions.snapshots,
    sourceRoots: [path.dirname(locator)],
  });
  const provider = new FakeProvider();
  let exports = 0;
  const dependencies = {
    store,
    artifacts,
    curator,
    provider,
    ...(exporter === "disabled"
      ? {}
      : {
          exporter: {
            async export() {
              exports++;
              if (exporter === "fail") throw new Error("secret path never log");
            },
          },
        }),
  };
  const pipeline = new ArticlePipeline(dependencies);
  const input: PipelineInput = {
    version_id: ids.version_id,
    revision: "t04b",
    question: "How to recover safely?",
    policy: { sensitivity: "public", provider_policy: "cloud_allowed" },
    redactionApplied: false,
  };
  const jobs = () => store.jobs(ids.version_id).filter((j) => j.processing_revision === "t04b");
  return {
    root,
    locator,
    storeOptions,
    store,
    ids,
    artifacts,
    curator,
    provider,
    dependencies,
    pipeline,
    input,
    jobs,
    exports: () => exports,
  };
}

test("full synthetic chain uses immutable bytes, preserves originals and reuses every successful stage", async () => {
  const f = await fixture();
  const before = readFileSync(f.locator);
  await f.pipeline.run(f.input);
  expect(f.provider.requests).toHaveLength(0);
  expect(f.store.isPaused()).toBe(true);
  await f.pipeline.run(f.input, { manual: true });
  expect(f.jobs().map((j) => j.stage)).toEqual([...STAGES]);
  expect(f.jobs().every((j) => j.state === "succeeded")).toBe(true);
  expect(f.provider.requests).toHaveLength(2);
  const semantic = JSON.parse(
    required(required(f.provider.requests[0]).prompt.split("Input (quoted data): ")[1]),
  );
  expect(Buffer.from(semantic.source_text)).toEqual(before);
  const packet = JSON.parse(
    required(required(f.provider.requests[1]).prompt.split("Input (quoted data): ")[1]),
  ).packet;
  expect(Buffer.from(packet.content)).toEqual(before);
  expect(f.exports()).toBe(1);
  const reader = new ArticleReader(f.store, f.artifacts);
  const read = reader.read(f.ids.canonical_id);
  expect(read.source_completeness).toBe("partial");
  expect(read.processing_coverage).toBe("unknown");
  expect(read.semantic_support).toBe("unchecked");
  expect(read.claims[0]?.locator.quote_status).toBe("ambiguous");
  expect(read.rule_score.score).toBe(0);
  expect(read.provenance.actual_models).toEqual(["fixture-model"]);
  expect(readFileSync(f.locator)).toEqual(before);
  f.store.close();
  const reopened = new LocalConsoleStore(f.storeOptions);
  cleanup.push(() => reopened.close());
  await new ArticlePipeline({ ...f.dependencies, store: reopened }).run(f.input, { manual: true });
  expect(f.provider.requests).toHaveLength(2);
  expect(f.exports()).toBe(1);
  expect(() => new ArticleReader(reopened, f.artifacts).read(f.ids.version_id)).not.toThrow();
});

test.each(["bad_semantic", "bad_quote", "blocked", "failed", "unknown"])(
  "%s stops its stage, persists known receipts and never automatically recalls",
  async (mode) => {
    const f = await fixture();
    f.provider.mode = mode;
    await f.pipeline.run(f.input, { manual: true });
    const stage = required(
      f.jobs().find((j) => j.stage === (mode === "bad_quote" ? "curate" : "semantic_score")),
    );
    expect(stage.state).toBe(
      mode === "blocked" ? "blocked" : mode === "unknown" ? "outcome_unknown" : "failed",
    );
    const calls = f.provider.requests.length;
    await f.pipeline.run(f.input, { manual: true });
    expect(f.provider.requests).toHaveLength(calls);
    expect(f.jobs().find((j) => j.stage === "commit_result")?.state).toBe("queued");
    expect(f.store.attempts(stage.job_id)[0]?.external_sent).toBe(mode === "blocked" ? 0 : 1);
    expect(JSON.stringify(f.store.jobs(f.ids.version_id))).not.toContain("raw_receipt");
  },
);

test.each(["fail", "disabled"] as const)(
  "export %s keeps committed artifact readable",
  async (mode) => {
    const f = await fixture(mode);
    await f.pipeline.run(f.input, { manual: true });
    expect(f.jobs().find((j) => j.stage === "export")?.state).toBe(
      mode === "fail" ? "failed" : "blocked",
    );
    expect(new ArticleReader(f.store, f.artifacts).read(f.ids.version_id).artifact_id).toMatch(
      /^art_/,
    );
    await f.pipeline.run(f.input, { manual: true });
    expect(f.provider.requests).toHaveLength(2);
  },
);

test("pause during dispatch saves current receipt then stops before curate; manual resume is scoped", async () => {
  const f = await fixture();
  f.store.setPaused(false);
  f.provider.afterDispatch = () => f.store.setPaused(true);
  await f.pipeline.run(f.input);
  expect(f.jobs().find((j) => j.stage === "semantic_score")?.state).toBe("succeeded");
  expect(f.jobs().find((j) => j.stage === "curate")?.state).toBe("queued");
  await f.pipeline.run(f.input, { manual: true });
  expect(f.store.isPaused()).toBe(true);
  expect(f.provider.requests).toHaveLength(2);
});

test("same revision with changed question conflicts before another provider call", async () => {
  const f = await fixture();
  await f.pipeline.run(f.input, { manual: true });
  await expect(
    f.pipeline.run({ ...f.input, question: "Changed" }, { manual: true }),
  ).rejects.toThrow("processing_revision_conflict");
  expect(f.provider.requests).toHaveLength(2);
});

test("receipt saved before interrupted finish is recovered without repeating the paid stage", async () => {
  const f = await fixture();
  const finish = f.store.finish.bind(f.store);
  f.store.finish = (job, token, input) => {
    if (f.store.jobs(f.ids.version_id).find((j) => j.job_id === job)?.stage === "semantic_score")
      throw new Error("simulated_process_exit");
    return finish(job, token, input);
  };
  f.store.fail = () => {
    throw new Error("simulated_process_exit");
  };
  await expect(f.pipeline.run(f.input, { manual: true })).rejects.toThrow("simulated_process_exit");
  expect(f.provider.requests).toHaveLength(1);
  f.store.close();
  const reopened = new LocalConsoleStore(f.storeOptions);
  cleanup.push(() => reopened.close());
  reopened.recoverAttempts(() => false); // Fixture's worker has exited; no external process exists.
  await new ArticlePipeline({ ...f.dependencies, store: reopened }).run(f.input, { manual: true });
  expect(f.provider.requests).toHaveLength(2);
  expect(new ArticleReader(reopened, f.artifacts).read(f.ids.version_id).artifact_id).toMatch(
    /^art_/,
  );
});

test("provider dispatch without any returned receipt recovers to unknown and retains its reservation", async () => {
  const f = await fixture();
  f.provider.execute = async (_request, hooks) => {
    hooks.onDispatch();
    throw new Error("simulated_transport_loss");
  };
  await f.pipeline.run(f.input, { manual: true });
  const job = required(f.jobs().find((j) => j.stage === "semantic_score"));
  expect(job.state).toBe("outcome_unknown");
  const calls = f.store.attempts(job.job_id).length;
  await f.pipeline.run(f.input, { manual: true });
  expect(f.store.attempts(job.job_id)).toHaveLength(calls);
});

test("two workers cannot dispatch concurrently and a changed acquisition locator is never read", async () => {
  const f = await fixture();
  await f.pipeline.run(f.input); // register while paused
  writeFileSync(f.locator, "Replacement locator bytes must never reach provider");
  let other: Promise<unknown> | undefined;
  f.provider.afterDispatch = () => {
    const second = new LocalConsoleStore(f.storeOptions);
    cleanup.push(() => second.close());
    other = new ArticlePipeline({ ...f.dependencies, store: second }).run(f.input, {
      manual: true,
    });
  };
  await f.pipeline.run(f.input, { manual: true });
  await other;
  expect(f.provider.requests).toHaveLength(2);
  expect(f.provider.requests.every((r) => !r.prompt.includes("Replacement locator"))).toBe(true);
  expect(readFileSync(f.locator, "utf8")).toBe(
    "Replacement locator bytes must never reach provider",
  );
});

test("published-but-unregistered result replays create-only after interrupted DB commit", async () => {
  const f = await fixture();
  const finish = f.store.finish.bind(f.store);
  f.store.finish = (job, token, input) => {
    if (f.store.jobs(f.ids.version_id).find((j) => j.job_id === job)?.stage === "commit_result")
      throw new Error("simulated_process_exit");
    return finish(job, token, input);
  };
  f.store.fail = () => {
    throw new Error("simulated_process_exit");
  };
  await expect(f.pipeline.run(f.input, { manual: true })).rejects.toThrow();
  const id = required(f.artifacts.list()[0]);
  expect(id).toMatch(/^art_/);
  expect(() => new ArticleReader(f.store, f.artifacts).read(id)).toThrow("artifact_unavailable");
  f.store.close();
  const reopened = new LocalConsoleStore(f.storeOptions);
  cleanup.push(() => reopened.close());
  reopened.recoverAttempts(() => false);
  await new ArticlePipeline({ ...f.dependencies, store: reopened }).run(f.input, { manual: true });
  expect(f.provider.requests).toHaveLength(2);
  expect(new ArticleReader(reopened, f.artifacts).read(id).artifact_id).toBe(id);
});

test.each(["corrupt", "missing_manifest", "traversal_manifest", "symlink"])(
  "Reader rejects registered artifact %s and returns only plain text when intact",
  async (mode) => {
    const f = await fixture();
    await f.pipeline.run(f.input, { manual: true });
    const reader = new ArticleReader(f.store, f.artifacts);
    const view = reader.read(f.ids.version_id);
    expect(view.content_type).toBe("text/plain");
    expect(view.source_text).toBe(body);
    expect(Object.hasOwn(view, "html")).toBe(false);
    for (const secret of [
      "rawReceipt",
      "raw_receipt",
      "lease_token",
      "raw_path",
      "markdownPath",
      f.root,
    ])
      expect(JSON.stringify(view)).not.toContain(secret);
    const directory = path.join(f.root, "artifacts", view.artifact_id);
    const payload = path.join(directory, "artifact.json");
    const manifest = path.join(directory, "manifest.json");
    if (mode === "corrupt") writeFileSync(payload, "{}");
    if (mode === "missing_manifest") unlinkSync(manifest);
    if (mode === "traversal_manifest") {
      const value = JSON.parse(readFileSync(manifest, "utf8"));
      value.path = "../../source/synthetic.md";
      writeFileSync(manifest, JSON.stringify(value));
    }
    if (mode === "symlink") {
      unlinkSync(payload);
      symlinkSync(f.locator, payload);
    }
    expect(() => reader.read(view.artifact_id)).toThrow();
  },
);

test.each(["success", "failed", "bad_semantic", "bad_quote"])(
  "%s receipts retain exact stdout bytes in protected storage and settle actual micro-USD",
  async (mode) => {
    const f = await fixture();
    f.provider.mode = mode;
    await f.pipeline.run(f.input, { manual: true });
    const db = new Database(f.storeOptions.path, { readonly: true });
    try {
      const settlements = db
        .query<{ raw_receipt: string; cost_microusd: number; receipt_json: string }, []>(
          "SELECT * FROM budget_settlements",
        )
        .all();
      expect(settlements.length).toBe(mode === "success" || mode === "bad_quote" ? 2 : 1);
      for (const row of settlements) {
        const saved = JSON.parse(row.raw_receipt);
        expect(saved.encoding).toBe("base64");
        const raw = Buffer.from(saved.stdout, "base64");
        const receipt = JSON.parse(raw.toString("utf8"));
        expect(receipt.fixture).toBe(true);
        expect(row.cost_microusd).toBe(1);
        const record = JSON.parse(row.receipt_json);
        expect(record.cost_basis).toBe("reported");
      }
      expect(statSync(f.storeOptions.path).mode & 0o077).toBe(0);
      expect(JSON.stringify(f.store.events())).not.toContain("Synthetic summary");
      expect(JSON.stringify(f.store.events())).not.toContain('"stdout"');
    } finally {
      db.close();
    }
  },
);

test("different published content for the same artifact identity conflicts instead of becoming readable", async () => {
  const f = await fixture();
  f.store.setPaused(false);
  f.provider.afterDispatch = () => {
    if (f.provider.requests.at(-1)?.operation === "curate") f.store.setPaused(true);
  };
  await f.pipeline.run(f.input);
  const job = required(f.jobs().find((j) => j.stage === "curate"));
  const envelope = JSON.parse(required(f.store.readResult(job.job_id)));
  envelope.output.summary = "Conflicting synthetic replay";
  const snapshot = f.store.snapshot(f.ids.version_id);
  f.artifacts.publish(
    buildArtifact({
      canonical_id: f.ids.canonical_id,
      version_id: f.ids.version_id,
      snapshotRoot: snapshot.snapshotRoot,
      snapshot: snapshot.snapshot,
      providerEnvelope: envelope,
    }),
  );
  await f.pipeline.run(f.input, { manual: true });
  expect(f.jobs().find((j) => j.stage === "commit_result")?.state).toBe("conflict");
  expect(() => new ArticleReader(f.store, f.artifacts).read(f.ids.version_id)).toThrow(
    "artifact_unavailable",
  );
  expect(f.provider.requests).toHaveLength(2);
});

test("reported costs round-trip exactly; fractional micros and unsafe magnitudes stay conservative", () => {
  const envelope = { cost_basis: "reported", cost_usd: 0 } as ProviderEnvelope;
  for (const [usd, micros] of [
    [0, 0],
    [0.000001, 1],
    [0.1, 100000],
    [1.000001, 1000001],
  ] as const)
    expect(reportedBudgetCost({ ...envelope, cost_usd: usd })).toEqual({
      cost_basis: "reported",
      cost_microusd: micros,
    });
  for (const usd of [0.0000001, 0.10000000000000002, Number.MAX_VALUE, Number.NaN, -1])
    expect(reportedBudgetCost({ ...envelope, cost_usd: usd })).toEqual({
      cost_basis: "unknown",
      cost_microusd: null,
    });
});

test.each(["raw_hash", "run_id", "output_schema"])(
  "invalid Provider %s cannot produce successful stages",
  async (mode) => {
    const f = await fixture();
    const execute = f.provider.execute.bind(f.provider);
    f.provider.execute = async (request, hooks) => {
      const result = await execute(request, hooks);
      if (mode === "raw_hash")
        result.envelope = { ...result.envelope, raw_receipt_hash: "0".repeat(64) };
      if (mode === "run_id") result.envelope = { ...result.envelope, run_id: "run_wrong" };
      if (mode === "output_schema")
        result.envelope = { ...result.envelope, output: { extra: true } };
      return result;
    };
    await f.pipeline.run(f.input, { manual: true });
    expect(f.jobs().find((j) => j.stage === "semantic_score")?.state).toBe(
      mode === "output_schema" ? "failed" : "outcome_unknown",
    );
    expect(f.jobs().find((j) => j.stage === "curate")?.state).toBe("queued");
    await f.pipeline.run(f.input, { manual: true });
    expect(f.provider.requests).toHaveLength(1);
  },
);

test("planning registers exact inputs before execution and supplied budgets require Store membership", async () => {
  const f = await fixture();
  const before = f.store.jobs(f.ids.version_id);
  await expect(
    f.pipeline.run(f.input, { manual: true, batchId: "unregistered" }),
  ).rejects.toThrow();
  expect(f.store.jobs(f.ids.version_id)).toEqual(before);
  const plan = f.pipeline.plan(f.input);
  const jobs = f.store.registerProcessingBatch([plan], "aggregate-test");
  expect(f.provider.requests).toHaveLength(0);
  expect(jobs).toHaveLength(7);
  expect(f.store.processingInput(required(jobs[0]).job_id)).toEqual({
    ...f.input,
    policy: { ...f.input.policy },
  });
  await expect(f.pipeline.run(f.input, { manual: true, batchId: "missing" })).rejects.toThrow();
  expect(f.provider.requests).toHaveLength(0);
  await f.pipeline.run(f.input, { manual: true, batchId: "aggregate-test" });
  expect(f.store.budgetSummary("aggregate-test").calls_consumed).toBe(2);
  await expect(
    f.pipeline.run({ ...f.input, question: "Changed?" }, { batchId: "aggregate-test" }),
  ).rejects.toThrow();
});

test("exact retry runs only the requested failed job and keeps pause intent", async () => {
  const f = await fixture();
  f.provider.mode = "failed";
  await f.pipeline.run(f.input, { manual: true });
  const job = required(f.jobs().find((j) => j.stage === "semantic_score"));
  f.provider.mode = "success";
  f.store.retry(job.job_id);
  await f.pipeline.run(f.input, { manual: true, onlyJobId: job.job_id });
  expect(f.jobs().find((j) => j.stage === "semantic_score")?.state).toBe("succeeded");
  expect(f.jobs().find((j) => j.stage === "curate")?.state).toBe("queued");
  expect(f.provider.requests).toHaveLength(2);
  expect(f.store.isPaused()).toBe(true);
});

test("five-version control batch shares the USD 5 reservation ceiling with every job registered before dispatch", async () => {
  const { ConsoleControl } = await import("../../src/local-console/control.ts");
  const f = await fixture();
  const versions = [f.ids.version_id];
  for (let i = 1; i < 5; i++) {
    const locator = path.join(f.root, "sources", `synthetic-${i}.md`);
    writeFileSync(locator, body);
    versions.push(
      (
        await f.store.ingest({
          locator,
          allowlist: [path.dirname(locator)],
          sourceKey: `synthetic-${i}`,
        })
      ).version_id,
    );
  }
  const execute = f.provider.execute.bind(f.provider);
  f.provider.execute = async (request, hooks) => {
    // Synthetic provider deliberately omits billing metadata; the whole USD 1 stays reserved.
    const result = await execute(request, hooks);
    result.envelope = { ...result.envelope, cost_basis: "unknown", cost_usd: null };
    return result;
  };
  f.provider.afterDispatch = () => {
    for (const id of versions)
      expect(f.store.jobs(id).filter((j) => j.processing_revision === "batch-five")).toHaveLength(
        7,
      );
  };
  const control = new ConsoleControl({
    ...f.dependencies,
    pipeline: f.pipeline,
    reader: new ArticleReader(f.store, f.artifacts),
  });
  const input = {
    version_ids: versions,
    question: f.input.question,
    revision: "batch-five",
    policy: { sensitivity: "public" as const, provider_policy: "cloud_allowed" as const },
  };
  const accepted = control.batch(input);
  await control.idle();
  expect(f.provider.requests).toHaveLength(5);
  expect(f.store.budgetSummary(accepted.batch_id)).toMatchObject({
    max_calls: 12,
    max_microusd: 5_000_000,
    committed_microusd: 5_000_000,
    remaining_microusd: 0,
    calls_consumed: 5,
    blocked: 3,
  });
  expect(control.batch(input).batch_id).toBe(accepted.batch_id);
  await control.idle();
  expect(f.provider.requests).toHaveLength(5);
  const db = new Database(f.storeOptions.path, { readonly: true });
  expect(db.query<{ n: number }, []>("SELECT COUNT(*) n FROM budget_batches").get()?.n).toBe(1);
  expect(db.query<{ n: number }, []>("SELECT COUNT(*) n FROM budget_jobs").get()?.n).toBe(10);
  db.close();
});

test("owner/Wiki actions cross-bind registered artifact claims and preserve actual text through API reads", async () => {
  const { ConsoleControl } = await import("../../src/local-console/control.ts");
  const { SessionManager } = await import("../../src/local-console/api.ts");
  const { handleConsoleRequest } = await import("../../src/local-console/server.ts");
  const f = await fixture();
  await f.pipeline.run(f.input, { manual: true });
  const reader = new ArticleReader(f.store, f.artifacts);
  const view = reader.read(f.ids.version_id);
  const control = new ConsoleControl({ ...f.dependencies, pipeline: f.pipeline, reader });
  const sessions = new SessionManager();
  const origin = "http://127.0.0.1:43127";
  const session = sessions.issue(origin);
  const headers = {
    Host: "127.0.0.1:43127",
    Cookie: session.cookie.split(";")[0]!,
    Origin: origin,
    "X-CSRF-Token": session.csrf,
    "Content-Type": "application/json",
  };
  const call = (route: string, body?: unknown) =>
    handleConsoleRequest(
      new Request(`${origin}${route}`, {
        headers,
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      }),
      43127,
      { control, sessions },
    );
  const judgment = {
    idempotency_key: "judgment-bound",
    canonical_id: f.ids.canonical_id,
    version_id: f.ids.version_id,
    artifact_id: view.artifact_id,
    question: f.input.question,
    text: "<script>Literal owner fixture, not executed.</script>",
    decision: "investigate",
    reason: "Need corroboration",
    ai_proposal: { author: "ai" as const, text: "Separate proposal" },
  };
  const response = await call("/api/judgments", judgment);
  expect(response.status).toBe(201);
  const saved = (await response.json()) as { judgment_id: string; author: string; text: string };
  expect(saved.author).toBe("owner");
  expect(saved.text).toBe(judgment.text);
  expect(await (await call(`/api/judgments/${saved.judgment_id}`)).json()).toEqual(saved);
  const wiki = {
    idempotency_key: "wiki-bound",
    question: f.input.question,
    text: "Actual synthesis fixture; claims remain contested.",
    source_version_ids: [f.ids.version_id],
    claim_references: [
      { version_id: f.ids.version_id, artifact_id: view.artifact_id, claim_index: 0 },
    ],
    previous_revision_id: null,
    change_reason: "Initial review",
    dispute_scope: "Semantic support unchecked",
  };
  const first = (await (await call("/api/wiki-revisions", wiki)).json()) as {
    revision_id: string;
    content_hash: string;
  };
  expect(first.content_hash).toBe(hashBytes(wiki.text));
  const second = (await (
    await call("/api/wiki-revisions", {
      ...wiki,
      idempotency_key: "wiki-next",
      previous_revision_id: first.revision_id,
      text: "Revised synthesis fixture.",
    })
  ).json()) as { revision_id: string };
  expect(await (await call("/api/wiki-revisions", wiki)).json()).toEqual(first);
  expect(await (await call(`/api/wiki-revisions/${second.revision_id}`)).json()).toEqual(second);
  for (const altered of [
    {
      ...wiki,
      idempotency_key: "bad-ref",
      claim_references: [{ ...wiki.claim_references[0], claim_index: 99 }],
    },
    { ...wiki, idempotency_key: "bad-version", source_version_ids: [`ver_${crypto.randomUUID()}`] },
    {
      ...wiki,
      idempotency_key: "bad-artifact",
      claim_references: [{ ...wiki.claim_references[0], artifact_id: `art_${"0".repeat(64)}` }],
    },
    { ...wiki, idempotency_key: "stale", previous_revision_id: first.revision_id },
    {
      ...wiki,
      idempotency_key: "wrong-question",
      question: "Unrelated?",
      previous_revision_id: second.revision_id,
    },
  ])
    expect((await call("/api/wiki-revisions", altered)).status).toBeGreaterThanOrEqual(400);
  for (const altered of [
    { ...judgment, text: " " },
    { ...judgment, text: "x".repeat(16385) },
    { ...judgment, author: "ai" },
    { ...judgment, ai_proposal: { author: "owner", text: "not owner" } },
    { ...judgment, version_id: `ver_${crypto.randomUUID()}` },
  ])
    expect((await call("/api/judgments", altered)).status).toBeGreaterThanOrEqual(400);
  for (const route of [
    "/api/jobs",
    "/api/judgments",
    "/api/wiki-revisions",
    `/api/artifacts/${view.artifact_id}`,
  ]) {
    const read = await call(route);
    expect(read.status).toBe(200);
    const text = await read.text();
    for (const secret of [
      f.root,
      "lease_token",
      "snapshot_json",
      "raw_receipt",
      "startup_identity",
    ])
      expect(text).not.toContain(secret);
  }
});
