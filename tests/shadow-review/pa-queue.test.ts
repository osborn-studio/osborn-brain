import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { hashBytes, snapshotLocalSource } from "../../src/capture/local-source.ts";
import type { PaSource } from "../../src/cloud-machine/projection.ts";
import { ArtifactStore, buildArtifact } from "../../src/local-console/artifacts.ts";
import { MODEL } from "../../src/shadow-review/jev.ts";
import { type QueueOptions, ShadowQueue } from "../../src/shadow-review/queue.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const roots: string[] = [];
const queues: ShadowQueue[] = [];
afterEach(async () => {
  for (const q of queues.splice(0)) {
    await q.stop();
    q.close();
  }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
async function evidenceFixture() {
  const root = temporaryDirectory("brain-artifact-");
  roots.push(root);
  for (const name of ["sources", "snapshots", "artifacts"])
    mkdirSync(path.join(root, name), { mode: 0o700 });
  const locator = path.join(root, "sources", "synthetic.md");
  const bytes = Buffer.from("# Synthetic\n😀证据\n证据\n");
  writeFileSync(locator, bytes);
  const snapshotRoot = path.join(root, "snapshots");
  const snapshot = await snapshotLocalSource({
    locator,
    allowlist: [path.dirname(locator)],
    sourceKey: "fixture",
    snapshots: snapshotRoot,
    sourceCompleteness: "partial",
  });
  const source = {
    source_id: hashBytes("synthetic-private-markdown-path"),
    content_hash: snapshot.raw_sha256,
    filename: `${snapshot.raw_sha256}.md`,
  };
  const result = {
    schema_version: 1,
    skill_version: "0.8.0-osborn.2",
    source,
    provider: "unknown",
    model: "unknown",
    kind: "article",
    summary: "Synthetic claim",
    relevance: "unknown",
    claims: [{ claim: "The source says this", quote: "证据", epistemic_type: "source_claim" }],
    topics: [],
    projects: [],
    entities: [],
    concept_candidates: [],
    next_actions: [],
    related_notes: [],
    review_queue: [],
  };
  // Synthetic Provider envelope, never a claimed live model receipt.
  const provider = {
    schema_version: 1,
    operation: "curate",
    run_id: "run_synthetic",
    trace_id: "trc_synthetic",
    input_hash: hashBytes("synthetic prompt"),
    provider: "deepseek-api",
    requested_model: "deepseek-flash",
    actual_models: ["deepseek-flash"],
    started_at: "2026-09-06T00:00:00.000Z",
    finished_at: "2026-09-06T00:00:00.000Z",
    status: "succeeded",
    output: result,
    usage: null,
    cost_usd: null,
    cost_basis: "unknown",
    error_class: null,
    raw_receipt_hash: hashBytes("synthetic fixture receipt"),
  };
  const input = {
    canonical_id: "cnt_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    version_id: "ver_01234567-89ab-4cde-8fab-0123456789ab",
    snapshotRoot,
    snapshot,
    providerEnvelope: provider,
    processing_coverage: 1 as const,
  };
  const artifact = buildArtifact(input);
  const store = new ArtifactStore({
    artifactRoot: path.join(root, "artifacts"),
    sourceRoots: [path.dirname(locator), snapshotRoot],
  });
  return { root, bytes, input, artifact, store };
}
const owner = "22222222-2222-4222-8222-222222222222",
  id = "11111111-1111-4111-8111-111111111111",
  other = "33333333-3333-4333-8333-333333333333";
async function setup() {
  const f = await evidenceFixture();
  let artifact = f.artifact;
  let source: PaSource = {
    job_id: id,
    user_id: owner,
    attempt: 1,
    bound: null,
    pins: {
      saved_id: id,
      item_id: id,
      revision_id: id,
      body_hash: hashBytes(f.bytes),
      capture_epoch: 1,
      workspace_id: null,
    },
    body: f.bytes.toString(),
    model: "deepseek-flash",
    recipe: "pa-brain-machine/1",
    job: {
      id,
      user_id: owner,
      state: "claimed",
      expires_at: "2099-01-01T00:00:00Z",
      revoked_at: null,
    },
  };
  let revoked = false,
    recovery = true,
    calls = 0,
    checks = 0;
  const opts: QueueOptions = {
    root: path.join(f.root, "queue"),
    maxCalls: 3,
    grant: () => ({
      provider: "typesafe",
      purpose: "evidence_shadow",
      enabled: true,
      expires_at: "2099-01-01T00:00:00Z",
      allowed_raw_sha256: [hashBytes(f.bytes)],
    }),
    apiKey: () => "synthetic",
    pa: {
      owner,
      resolve: () => ({
        source,
        artifact,
        policy: { sensitivity: "public", provider_policy: "cloud_allowed" },
      }),
      assertRecoveryReady: () => {
        if (!recovery) throw new Error("recovery_held");
      },
      request: async () => {
        checks++;
        if (revoked) throw new Error("revoked");
        return {
          ok: true,
          grant: {
            protocol: "pa-brain-jev-grant/1",
            id,
            job_id: id,
            owner,
            pins: source.pins,
            provider: "typesafe",
            purpose: "evidence_shadow",
            model: MODEL,
            expires_at: new Date(Date.now() + 60000).toISOString(),
            checked_at: new Date().toISOString(),
          },
        };
      },
    },
    fetch: (async () => {
      calls++;
      return Response.json({
        model: MODEL,
        answers: {
          q0: {
            type: "choice",
            choice: "insufficient",
            confidence: 1,
            probabilities: { supported: 0, contradicted: 0, insufficient: 1 },
          },
        },
      });
    }) as unknown as typeof fetch,
  };
  const open = (o = opts) => {
    const q = new ShadowQueue(o);
    queues.push(q);
    return q;
  };
  const q = open();
  const enqueue = (queue = q, grant = id) => queue.enqueuePa(id, f.artifact.artifact_id, grant);
  return {
    f,
    q,
    opts,
    open,
    enqueue,
    calls: () => calls,
    checks: () => checks,
    revoke: () => {
      revoked = true;
    },
    hold: () => {
      recovery = false;
    },
    ready: () => {
      recovery = true;
    },
    changeSource: () => {
      source = { ...source, pins: { ...source.pins, capture_epoch: 2 } };
    },
    changeArtifact: () => {
      artifact = buildArtifact({ ...f.input, processing_coverage: 0.5 });
    },
  };
}
test("PA queue persists bindings across reopen and rechecks remote grant before one dispatch", async () => {
  const f = await setup();
  f.enqueue();
  const reopened = f.open();
  await reopened.runNext();
  await f.q.runNext();
  expect(f.calls()).toBe(1);
  expect(f.checks()).toBe(1);
  expect(reopened.view().reservations).toBe(1);
  const db = new Database(path.join(f.opts.root, "queue.sqlite"), { readonly: true });
  const row = db.query("SELECT binding,binding_hash,payload FROM shadow_pa_jobs").get() as {
    binding: string;
    binding_hash: string;
    payload: string;
  };
  db.close();
  expect(row.binding).toBe("");
  expect(row.payload).toBe("");
  expect(row.binding_hash.length).toBe(64);
  f.enqueue(reopened);
  expect(() => f.enqueue(reopened, other)).toThrow("shadow_binding_conflict");
  await reopened.runNext();
  expect(f.calls()).toBe(1);
});
for (const change of ["revoke", "changeSource", "changeArtifact"] as const)
  test(`PA queue rejects ${change} after enqueue without provider receipt or spend`, async () => {
    const f = await setup();
    f.enqueue();
    f[change]();
    await f.open().runNext();
    expect(f.calls()).toBe(0);
    expect(f.q.view().reservations).toBe(0);
    expect(f.q.view().counts).toEqual([{ state: "blocked", count: 1 }]);
    expect(
      readdirSync(path.join(f.opts.root, "receipts")).every(
        (d) => readdirSync(path.join(f.opts.root, "receipts", d)).length === 0,
      ),
    ).toBe(true);
  });
test("recovery gate holds persisted tasks without spending and rechecks after release", async () => {
  const f = await setup();
  f.enqueue();
  f.hold();
  await f.open().runNext();
  expect(f.calls()).toBe(0);
  expect(f.q.view().reservations).toBe(0);
  expect(f.q.view().counts).toEqual([{ state: "pending", count: 1 }]);
  f.ready();
  f.revoke();
  await f.q.runNext();
  expect(f.calls()).toBe(0);
  expect(f.checks()).toBe(1);
});
test("persistent mode denies local downgrade, owner change, and unbound enqueue", async () => {
  const f = await setup();
  f.enqueue();
  const { pa, ...local } = f.opts;
  expect(() => new ShadowQueue(local)).toThrow("shadow_queue_mode_mismatch");
  if (!pa) throw new Error();
  expect(() => new ShadowQueue({ ...f.opts, pa: { ...pa, owner: other } })).toThrow(
    "shadow_queue_mode_mismatch",
  );
  expect(() =>
    f.q.enqueue({
      artifact: f.f.artifact,
      document: f.f.bytes.toString(),
      policy: { sensitivity: "public", provider_policy: "cloud_allowed" },
    }),
  ).toThrow("shadow_pa_binding_required");
});
test("changed stored claim text fails exact artifact binding before remote check", async () => {
  const f = await setup();
  f.enqueue();
  const db = new Database(path.join(f.opts.root, "queue.sqlite"));
  const row = db.query("SELECT payload FROM shadow_pa_jobs").get() as { payload: string };
  const input = JSON.parse(row.payload);
  input.claims[0].text = "unapproved claim";
  db.query("UPDATE shadow_pa_jobs SET payload=?").run(JSON.stringify(input));
  db.close();
  await f.q.runNext();
  expect(f.checks()).toBe(0);
  expect(f.calls()).toBe(0);
  expect(f.q.view().reservations).toBe(0);
});
test("abandoned PA running reservation blocks further dispatch across reopen", async () => {
  const f = await setup();
  f.enqueue();
  const db = new Database(path.join(f.opts.root, "queue.sqlite"));
  db.exec("UPDATE shadow_pa_jobs SET state='running',reserved=1");
  db.close();
  await f.open().runNext();
  expect(f.calls()).toBe(0);
  expect(f.checks()).toBe(0);
  expect(f.q.view().reservations).toBe(1);
});

test("recovery hold arriving during PA check prevents final dispatch and refunds", async () => {
  const f = await setup();
  const pa = f.opts.pa;
  if (!pa?.request) throw new Error();
  const request = pa.request;
  const q = f.open({
    ...f.opts,
    pa: {
      ...pa,
      request: async (body) => {
        const result = await request(body);
        f.hold();
        return result;
      },
    },
  });
  f.enqueue(q);
  await q.runNext();
  expect(f.calls()).toBe(0);
  expect(q.view().reservations).toBe(0);
  expect(q.view().counts).toEqual([{ state: "blocked", count: 1 }]);
});

test("legacy local queues upgrade without losing reservations and cannot become PA queues", async () => {
  const f = await setup();
  const root = path.join(f.f.root, "legacy");
  mkdirSync(root, { mode: 0o700 });
  const file = path.join(root, "queue.sqlite");
  writeFileSync(file, "", { mode: 0o600 });
  const db = new Database(file);
  db.exec(
    "CREATE TABLE shadow_jobs(id TEXT PRIMARY KEY, raw_hash TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL, reserved INTEGER NOT NULL DEFAULT 0, receipt TEXT,error TEXT); INSERT INTO shadow_jobs VALUES ('old','hash','','failed',1,NULL,NULL)",
  );
  db.close();
  expect(() => new ShadowQueue({ ...f.opts, root })).toThrow("shadow_queue_mode_mismatch");
  const { pa, ...local } = f.opts;
  const q = f.open({ ...local, root });
  expect(q.view().reservations).toBe(1);
  expect(() => new ShadowQueue({ ...f.opts, root })).toThrow("shadow_queue_mode_mismatch");
});

test("old local worker table exposes no PA payloads", async () => {
  const f = await setup();
  f.enqueue();
  const db = new Database(path.join(f.opts.root, "queue.sqlite"), { readonly: true });
  expect(db.query("SELECT * FROM shadow_jobs WHERE state='pending'").all()).toEqual([]);
  expect(db.query("SELECT count(*) AS n FROM shadow_pa_jobs").get()).toEqual({ n: 1 });
  db.close();
});
test("another artifact cannot create a second review under the same PA job", async () => {
  const f = await setup();
  f.enqueue();
  const replacement = buildArtifact({
    ...f.f.input,
    canonical_id: "cnt_01ARZ3NDEKTSV4RRFFQ69G5FAW",
  });
  const pa = f.opts.pa;
  if (!pa) throw new Error();
  const q = f.open({
    ...f.opts,
    pa: { ...pa, resolve: (job, art) => ({ ...pa.resolve(job, art), artifact: replacement }) },
  });
  expect(() => q.enqueuePa(id, replacement.artifact_id, id)).toThrow("shadow_binding_conflict");
  expect(q.view().counts).toEqual([{ state: "pending", count: 1 }]);
});
test("resolver policy changes and body hash mismatches deny before remote check", async () => {
  for (const kind of ["policy", "body"]) {
    const f = await setup();
    f.enqueue();
    const pa = f.opts.pa;
    if (!pa) throw new Error();
    const q = f.open({
      ...f.opts,
      pa: {
        ...pa,
        resolve: (job, art) => {
          const e = pa.resolve(job, art);
          return kind === "policy"
            ? { ...e, policy: { sensitivity: "internal", provider_policy: "local_only" } }
            : { ...e, source: { ...e.source, body: "Wrong body" } };
        },
      },
    });
    await q.runNext();
    expect(f.calls()).toBe(0);
    expect(f.checks()).toBe(0);
    expect(q.view().reservations).toBe(0);
  }
});

test("corrupt binding hash cannot become a receipt path", async () => {
  const f = await setup();
  f.enqueue();
  const db = new Database(path.join(f.opts.root, "queue.sqlite"));
  db.query("UPDATE shadow_pa_jobs SET binding_hash=?").run("../../escape");
  db.close();
  await f.q.runNext();
  expect(f.calls()).toBe(0);
  expect(f.checks()).toBe(0);
  expect(f.q.view().reservations).toBe(0);
  expect(readdirSync(path.join(f.opts.root, "receipts"))).toEqual([]);
});

for (const stage of ["rejected", "unknown", "dispatched"] as const) {
  test(`PA relay ${stage} keeps durable budget semantics after reopen`, async () => {
    const f = await setup();
    const { fetch: _fetch, ...base } = f.opts;
    let calls = 0;
    const opts = {
      ...base,
      transport: {
        dispatch: async (_url: string, _init: RequestInit, notAfter: number) => {
          calls++;
          expect(notAfter).toBeGreaterThan(Date.now());
          expect(notAfter).toBeLessThanOrEqual(Date.now() + 5000);
          return { response: new Response(null, { status: 502 }), stage };
        },
      },
    };
    const q = f.open(opts);
    f.enqueue(q);
    await q.runNext();
    await f.open(opts).runNext();
    expect(calls).toBe(1);
    expect(q.view().reservations).toBe(stage === "rejected" ? 0 : 1);
    expect(q.view().counts).toEqual([
      {
        state: stage === "rejected" ? "blocked" : stage === "unknown" ? "running" : "failed",
        count: 1,
      },
    ]);
  });
}
