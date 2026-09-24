import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BrainArtifact } from "../../src/local-console/artifacts.ts";
import { MODEL } from "../../src/shadow-review/jev.ts";
import {
  type ShadowArticle,
  type ShadowGrant,
  ShadowQueue,
} from "../../src/shadow-review/queue.ts";

const roots: string[] = [];
const queues: ShadowQueue[] = [];
afterEach(async () => {
  for (const q of queues.splice(0)) {
    await q.stop();
    q.close();
  }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
function article(id = "a", count = 1): ShadowArticle {
  const artifact = {
    artifact_id: id,
    raw_sha256: "a".repeat(64),
    provider_envelope: { actual_models: ["deepseek-flash"] },
    curator_result: {
      claims: Array.from({ length: count }, (_, i) => ({
        claim: `Purchase claim ${i}`,
        quote: "no purchase",
        epistemic_type: "source_claim",
      })),
    },
  } as BrainArtifact;
  return {
    document: "Synthetic evidence: no purchase has occurred.",
    policy: { sensitivity: "public", provider_policy: "cloud_allowed" },
    artifact,
  };
}
function setup(maxCalls = 3) {
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), "brain-shadow-queue-"));
  roots.push(root);
  let grant: ShadowGrant = {
    provider: "typesafe",
    purpose: "evidence_shadow",
    enabled: true,
    expires_at: "2099-01-01T00:00:00Z",
    allowed_raw_sha256: ["a".repeat(64)],
  };
  let calls = 0;
  let paused = false;
  const opts = {
    root,
    maxCalls,
    grant: () => grant,
    apiKey: () => "test",
    canDispatch: () => !paused,
    fetch: (async (_url: string, init: RequestInit) => {
      calls++;
      const body = JSON.parse(init.body as string);
      return Response.json({
        model: MODEL,
        answers: Object.fromEntries(
          Object.keys(body.questions).map((k) => [
            k,
            {
              type: "choice",
              choice: "contradicted",
              confidence: 1,
              probabilities: { supported: 0, contradicted: 1, insufficient: 0 },
            },
          ]),
        ),
      });
    }) as unknown as typeof fetch,
  };
  const q = new ShadowQueue(opts);
  queues.push(q);
  return {
    q,
    root,
    opts,
    calls: () => calls,
    revoke: () => {
      grant = { ...grant, enabled: false };
    },
    pause: () => {
      paused = true;
    },
    resume: () => {
      paused = false;
    },
  };
}
test("successful queue review is idempotent and does not invent a primary verdict", async () => {
  const f = setup();
  f.q.enqueue(article());
  f.q.enqueue(article());
  await f.q.runNext();
  await f.q.runNext();
  expect(f.calls()).toBe(1);
  expect(f.q.view().reservations).toBe(1);
  const db = new Database(path.join(f.root, "queue.sqlite"), { readonly: true });
  const row = db.query("SELECT receipt,payload FROM shadow_jobs").get() as {
    receipt: string;
    payload: string;
  };
  db.close();
  const receipt = JSON.parse(row.receipt);
  expect(receipt.decisions[0].primaryVerdict).toBeNull();
  expect(receipt.decisions[0].disagrees).toBeNull();
  expect(row.payload).toBe("");
});
test("grant is rechecked and revoked rows do not call or spend", async () => {
  const f = setup();
  f.q.enqueue(article());
  f.revoke();
  await f.q.runNext();
  expect(f.calls()).toBe(0);
  expect(f.q.view().reservations).toBe(0);
  expect(f.q.view().counts).toEqual([{ state: "blocked", count: 1 }]);
});
test("policy forbids raw sensitive or local-only material even with hash grant", async () => {
  const f = setup();
  f.q.enqueue({ ...article(), policy: { sensitivity: "internal", provider_policy: "local_only" } });
  f.q.enqueue({
    ...article(),
    policy: { sensitivity: "sensitive", provider_policy: "cloud_redacted" },
  });
  await f.q.runNext();
  expect(f.q.view().counts).toEqual([]);
  expect(f.calls()).toBe(0);
});
test("all source claims are partitioned, lifetime reservation cap persists across reopen", async () => {
  const f = setup(1);
  f.q.enqueue(article("a", 9));
  await f.q.runNext();
  await f.q.runNext();
  expect(f.calls()).toBe(1);
  expect(f.q.view().counts).toEqual([
    { state: "complete", count: 1 },
    { state: "pending", count: 1 },
  ]);
  const second = new ShadowQueue(f.opts);
  queues.push(second);
  await second.runNext();
  expect(f.calls()).toBe(1);
});
test("pause blocks dispatch without consuming budget", async () => {
  const f = setup();
  f.q.enqueue(article());
  f.pause();
  await f.q.runNext();
  expect(f.calls()).toBe(0);
  expect(f.q.view().reservations).toBe(0);
  f.resume();
  await f.q.runNext();
  expect(f.calls()).toBe(1);
});
test("two queue instances never run parallel provider calls; abandoned reservation blocks new work", async () => {
  const f = setup();
  f.q.enqueue(article("a"));
  f.q.enqueue(article("b"));
  const db = new Database(path.join(f.root, "queue.sqlite"));
  db.exec("UPDATE shadow_jobs SET state='running',reserved=1 WHERE rowid=1");
  db.close();
  const second = new ShadowQueue(f.opts);
  queues.push(second);
  await Promise.all([f.q.runNext(), second.runNext()]);
  expect(f.calls()).toBe(0);
  expect(f.q.view().reservations).toBe(1);
});
test("failed provider is terminal and never breaks main artifact or retries", async () => {
  const f = setup();
  const q = new ShadowQueue({
    ...f.opts,
    fetch: (async () => new Response("private error", { status: 429 })) as unknown as typeof fetch,
  });
  queues.push(q);
  q.enqueue(article());
  await q.runNext();
  await q.runNext();
  expect(q.view().reservations).toBe(1);
  expect(q.view().counts).toEqual([{ state: "failed", count: 1 }]);
});

test("dispatch fence denial refunds and writes no provider receipt", async () => {
  const f = setup();
  let checks = 0;
  const q = new ShadowQueue({
    ...f.opts,
    grant: () => ({
      provider: "typesafe",
      purpose: "evidence_shadow",
      enabled: ++checks < 4,
      expires_at: "2099-01-01T00:00:00Z",
      allowed_raw_sha256: ["a".repeat(64)],
    }),
  });
  queues.push(q);
  q.enqueue(article());
  await q.runNext();
  expect(f.calls()).toBe(0);
  expect(q.view().reservations).toBe(0);
  expect(q.view().counts).toEqual([{ state: "blocked", count: 1 }]);
  expect(readdirSync(path.join(f.root, "receipts"))).toEqual([]);
});
test("live two-worker contention allows only one in-flight request", async () => {
  const f = setup();
  let entered: () => void = () => {};
  const started = new Promise<void>((r) => {
    entered = r;
  });
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let calls = 0;
  const transport = (async () => {
    calls++;
    entered();
    await gate;
    return new Response("failed", { status: 429 });
  }) as unknown as typeof fetch;
  const a = new ShadowQueue({ ...f.opts, fetch: transport }),
    b = new ShadowQueue({ ...f.opts, fetch: transport });
  queues.push(a, b);
  a.enqueue(article("a"));
  a.enqueue(article("b"));
  const first = a.runNext();
  await started;
  await b.runNext();
  expect(calls).toBe(1);
  release();
  await first;
});

test("credential failure leaves pending jobs and consumes no reservation", async () => {
  const f = setup();
  const q = new ShadowQueue({
    ...f.opts,
    apiKey: () => {
      throw new Error("private");
    },
  });
  queues.push(q);
  q.enqueue(article("a"));
  q.enqueue(article("b"));
  await q.runNext();
  await q.runNext();
  expect(f.calls()).toBe(0);
  expect(q.view().reservations).toBe(0);
  expect(q.view().counts).toEqual([{ state: "pending", count: 2 }]);
});
test("revocation clears pending text even after budget exhaustion; new work is not stored", async () => {
  const f = setup(1);
  f.q.enqueue(article("a", 9));
  await f.q.runNext();
  f.q.enqueue(article("new"));
  expect(f.q.view().counts).toEqual([
    { state: "complete", count: 1 },
    { state: "pending", count: 1 },
  ]);
  f.revoke();
  await f.q.runNext();
  expect(f.q.view().counts).toEqual([
    { state: "blocked", count: 1 },
    { state: "complete", count: 1 },
  ]);
  const db = new Database(path.join(f.root, "queue.sqlite"), { readonly: true });
  expect(
    (db.query("SELECT count(*) AS n FROM shadow_jobs WHERE payload != ''").get() as { n: number })
      .n,
  ).toBe(0);
  db.close();
});
