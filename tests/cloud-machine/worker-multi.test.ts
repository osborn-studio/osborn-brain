import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { hashBytes } from "../../src/capture/local-source.ts";
import { JOURNAL_CAPACITY } from "../../src/cloud-machine/owners.ts";
import { machineDigest, type PaSource } from "../../src/cloud-machine/projection.ts";
import {
  PaTransportError,
  type paMachineRequest,
  usageDigest,
} from "../../src/cloud-machine/transport.ts";
import {
  type BudgetHooks,
  type MachineProcessorContext,
  MachineWorker,
  type OwnerOptions,
} from "../../src/cloud-machine/worker.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const jobId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});

interface FakeJob {
  user: string;
  id: string;
  attempt?: number;
  bound?: { micro_cny: number; version: string };
}
/** A tenant-aware fake PA: queues per user, strict about user_id, records every call. */
function fixture(options: { owners?: OwnerOptions[]; queue?: FakeJob[]; model?: boolean } = {}) {
  const root = temporaryDirectory("brain-multi-");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "sources"));
  const database = path.join(root, "brain.sqlite");
  const store = new LocalConsoleStore({ path: database, snapshots: path.join(root, "sources") });
  cleanups.push(() => store.close());
  store.setPaused(false);
  const queue = [...(options.queue ?? [])];
  const calls: Record<string, unknown>[] = [];
  const claimed = new Map<string, FakeJob>();
  const bodyOf = (j: FakeJob) => `Synthetic source ${j.id}`;
  const sourceOf = (j: FakeJob, user = j.user) => ({
    ok: true,
    user_id: user,
    attempt: j.attempt ?? 1,
    job_id: j.id,
    body: bodyOf(j),
    model: "deepseek-flash",
    recipe: "pa-brain-machine/1",
    pins: {
      saved_id: j.id,
      item_id: j.id,
      revision_id: j.id,
      body_hash: hashBytes(bodyOf(j)),
      capture_epoch: 1,
      workspace_id: null,
    },
    job: {
      id: j.id,
      user_id: j.user,
      state: "claimed",
      expires_at: "2099-01-01T00:00:00Z",
      revoked_at: null,
      ...(j.bound ? { bound_micro_cny: j.bound.micro_cny, bound_version: j.bound.version } : {}),
    },
  });
  const hooks = {
    foreignClaimFor: null as string | null,
    lose: new Set<string>(),
    feedback: {} as Record<string, unknown[]>,
    replay: {} as Record<string, unknown[]>,
    raise: null as null | ((input: Record<string, unknown>) => Record<string, unknown>),
  };
  const request: typeof paMachineRequest = async (input) => {
    calls.push(structuredClone(input));
    const user = input.user_id as string | undefined;
    switch (input.action) {
      case "claim": {
        if (hooks.lose.delete(String(user)))
          throw new PaTransportError("transport_outcome_unknown");
        const at = queue.findIndex((j) => j.user === user);
        if (at < 0) return { ok: true, user_id: user, job: null };
        const [next] = queue.splice(at, 1) as [FakeJob];
        claimed.set(next.id, next);
        // A misbehaving PA answering with another tenant's job.
        if (hooks.foreignClaimFor === user) return sourceOf(next, user);
        return sourceOf(next);
      }
      case "job": {
        const j = claimed.get(String(input.job_id));
        if (!j || j.user !== user) throw new PaTransportError("BRAIN_NOT_FOUND");
        return sourceOf(j);
      }
      case "start":
        return { ok: true, user_id: user, job_id: input.job_id, execution_id: input.execution_id };
      case "publish":
        return {
          ok: true,
          user_id: user,
          job_id: input.job_id,
          receipt_id: jobId(900),
          digest: input.digest,
        };
      case "report":
        if (input.error_code === "bound_exceeded" && hooks.raise) return hooks.raise(input);
        return {
          ok: true,
          user_id: user,
          job_id: input.job_id,
          state: "failed",
          error_code: input.error_code,
        };
      case "feedback_pending":
      case "feedback_outbox":
        return { ok: true, user_id: user, events: hooks.feedback[String(user)] ?? [] };
      case "feedback_replay":
        return { ok: true, user_id: user, events: hooks.replay[String(user)] ?? [] };
      case "feedback_ack":
        return {
          ok: true,
          user_id: user,
          event_id: input.event_id,
          receipt_id: input.receipt_id,
        };
      case "usage_report":
        return { ok: true, user_id: user };
      default:
        throw new Error(`unexpected ${String(input.action)}`);
    }
  };
  const processed: string[] = [];
  const process = async (s: PaSource, context: MachineProcessorContext) => {
    processed.push(`${s.user_id}:${s.job_id}`);
    await context.checkGrant();
    await context.publish({ job_id: s.job_id, pins: s.pins, summary: "Synthetic" });
  };
  const owners = options.owners ?? [
    { user: A, maxJobs: 5 },
    { user: B, maxJobs: 5 },
  ];
  const make = (extra: Record<string, unknown> = {}) =>
    new MachineWorker({ owners, store, request, process, ...extra });
  return {
    root,
    store,
    queue,
    calls,
    hooks,
    processed,
    owners,
    request,
    process,
    worker: make(),
    make,
    claims: () => calls.filter((c) => c.action === "claim").map((c) => c.user_id as string),
  };
}

test("every operation names its tenant and claims rotate fairly between tenants", async () => {
  const f = fixture({
    queue: [
      { user: A, id: jobId(1) },
      { user: A, id: jobId(2) },
      { user: A, id: jobId(3) },
      { user: B, id: jobId(4) },
    ],
  });
  const results = [];
  for (let n = 0; n < 4; n++) results.push(await f.worker.tick());
  expect(results).toEqual(["published", "published", "published", "published"]);
  // A first (configuration order), then B as the least recently polled even though A still has work.
  expect(f.processed).toEqual([
    `${A}:${jobId(1)}`,
    `${B}:${jobId(4)}`,
    `${A}:${jobId(2)}`,
    `${A}:${jobId(3)}`,
  ]);
  for (const call of f.calls) expect(call.user_id).toMatch(/^[ab]{8}-/);
  // One tick polls each eligible tenant at most once and works on the first real job.
  expect(await f.worker.tick()).toBe("empty");
  expect(
    f.calls
      .filter((c) => c.action === "claim")
      .slice(-2)
      .map((c) => c.user_id)
      .sort(),
  ).toEqual([A, B]);
});

test("a claim reply whose job belongs to another tenant is a validation hold, reported with its attempt, never processed", async () => {
  const f = fixture({ queue: [{ user: A, id: jobId(7) }] });
  const worker = f.make({
    request: (async (input: Record<string, unknown>) => {
      const reply = await f.request(input as never);
      if (input.action === "claim" && reply.job_id)
        return { ...reply, job: { ...(reply.job as object), user_id: B } };
      return reply;
    }) as typeof paMachineRequest,
  });
  expect(await worker.tick()).toBe("held");
  expect(f.processed).toHaveLength(0);
  const report = f.calls.find((c) => c.action === "report");
  expect(report).toMatchObject({ user_id: A, attempt: 1, error_code: "invalid_source" });
  expect(worker.journal.states()[0]).toMatchObject({
    phase: "held",
    reason: "invalid_source",
    user: A,
  });
  expect(f.store.claimCursor(A)?.state).toBe("idle");
});

test("an echo that names a different user is rejected by source validation", async () => {
  const f = fixture({ queue: [{ user: A, id: jobId(8) }] });
  const worker = f.make({
    request: (async (input: Record<string, unknown>) => {
      const reply = await f.request(input as never);
      return input.action === "claim" && reply.job_id ? { ...reply, user_id: B } : reply;
    }) as typeof paMachineRequest,
  });
  expect(await worker.tick()).toBe("held");
  expect(f.processed).toHaveLength(0);
});

test("an unanswered claim keeps its tenant and request id; the other tenants are served meanwhile", async () => {
  const f = fixture({
    queue: [
      { user: A, id: jobId(1) },
      { user: B, id: jobId(2) },
    ],
  });
  f.hooks.lose.add(A);
  // A's reply is lost; B is served in the same tick instead of waiting behind A.
  expect(await f.worker.tick()).toBe("published");
  expect(f.processed).toEqual([`${B}:${jobId(2)}`]);
  expect(f.store.claimCursor(A)?.state).toBe("claiming");
  const lostRequest = f.calls.find((c) => c.action === "claim" && c.user_id === A);
  const restarted = f.make();
  expect(await restarted.tick()).toBe("published");
  const retried = f.calls.filter((c) => c.action === "claim" && c.user_id === A);
  expect(retried).toHaveLength(2);
  expect(retried[1]).toEqual(lostRequest as Record<string, unknown>); // the same request id
  expect(f.processed).toEqual([`${B}:${jobId(2)}`, `${A}:${jobId(1)}`]);
});

test("more than 2001 empty polls never exhaust the journal; a real job is still claimed", async () => {
  const f = fixture({
    owners: [
      { user: A, maxJobs: 5 },
      { user: B, maxJobs: 5 },
    ],
  });
  const before = f.store.events().length;
  for (let n = 0; n < 1100; n++) await f.worker.tick();
  expect(f.store.events().length).toBe(before);
  expect(f.store.claimCursors()).toHaveLength(2);
  expect(f.claims().length).toBeGreaterThan(JOURNAL_CAPACITY);
  f.queue.push({ user: B, id: jobId(5) });
  expect(await f.worker.tick()).toBe("published");
});

test("max_jobs is counted per tenant: one tenant at its ceiling does not block the other", async () => {
  const f = fixture({
    owners: [
      { user: A, maxJobs: 1 },
      { user: B, maxJobs: 2 },
    ],
    queue: [
      { user: A, id: jobId(1) },
      { user: A, id: jobId(2) },
      { user: B, id: jobId(3) },
      { user: B, id: jobId(4) },
      { user: B, id: jobId(5) },
    ],
  });
  const seen: string[] = [];
  for (let n = 0; n < 6; n++) {
    await f.worker.tick();
    seen.push(...f.processed.splice(0));
  }
  expect(seen.map((s) => s.split(":")[0])).toEqual([A, B, B]);
  expect(await f.worker.tick()).toBe("limit");
});

test("a tenant's budget refusal stops only that tenant's admission", async () => {
  const budgetOf = (user: string): BudgetHooks => ({
    status: () => ({ user }),
    canStart: () => user !== A,
    reconcile: () => {},
    markReconciliationRequired: () => {},
  });
  const f = fixture({
    owners: [
      { user: A, maxJobs: 5, budget: budgetOf(A) },
      { user: B, maxJobs: 5, budget: budgetOf(B) },
    ],
    queue: [
      { user: A, id: jobId(1) },
      { user: B, id: jobId(2) },
    ],
  });
  expect(await f.worker.tick()).toBe("published");
  expect(f.processed).toEqual([`${B}:${jobId(2)}`]);
  expect(f.worker.claimsStopped(A)).toBe(true);
  expect(f.worker.claimsStopped(B)).toBe(false);
  expect(f.worker.claimsStopped()).toBe(false); // the global switch is untouched
  expect(f.claims()).not.toContain(A);
  f.worker.setClaimsStopped(true); // the global master gate stops everyone
  expect(await f.worker.tick()).toBe("paused");
});

test("per-tenant reconciliation: resuming one tenant needs only its own reconciliation", () => {
  const reconciled: string[] = [];
  const hooks = (user: string): BudgetHooks => ({
    status: () => ({}),
    canStart: () => true,
    reconcile: () => {
      reconciled.push(user);
    },
    markReconciliationRequired: () => {},
  });
  const f = fixture({
    owners: [
      { user: A, maxJobs: 5, budget: hooks(A) },
      { user: B, maxJobs: 5, budget: hooks(B) },
    ],
  });
  f.worker.requireBudgetReconciliation();
  const tokens = f.worker.reconciliationTokens();
  expect(Object.keys(tokens).sort()).toEqual([A, B]);
  expect(() => f.worker.setClaimsStopped(false)).toThrow("budget_reconciliation_required");
  expect(() => f.worker.setClaimsStopped(false, A)).toThrow("budget_reconciliation_required");
  // An ambiguous reconcile (no tenant on a multi-owner host) is refused.
  expect(() => f.worker.reconcileBudget(tokens[A] as string, 0, 0, "proof")).toThrow();
  expect(() => f.worker.reconcileBudget(tokens[B] as string, 0, 0, "proof", A)).toThrow(
    "budget_reconciliation_conflict",
  );
  f.worker.reconcileBudget(tokens[A] as string, 0, 0, "proof", A);
  f.worker.setClaimsStopped(false, A); // A's own stop is not set; no throw
  expect(() => f.worker.setClaimsStopped(false)).toThrow("budget_reconciliation_required");
  f.worker.reconcileBudget(tokens[B] as string, 0, 0, "proof", B);
  f.worker.setClaimsStopped(false);
  expect(reconciled).toEqual([A, B]);
  expect(f.worker.status().owners.map((o) => o.user)).toEqual([A, B]);
});

test("feedback replay fails closed per page when any event belongs to another tenant", async () => {
  const f = fixture({ queue: [] });
  const event = (user: string, id: string) => ({
    event_id: id,
    job_id: jobId(1),
    user_id: user,
    revision: 1,
    value: "useful",
    receipt_id: jobId(901),
  });
  f.hooks.replay[A] = [event(A, jobId(10)), event(B, jobId(11))];
  const worker = f.make({ pendingFeedback: true });
  await worker.tick();
  // Neither event of the poisoned page is written, the cursor does not move, and it is recorded once.
  expect(worker.journal.get("feedback", jobId(10))).toBeNull();
  expect(worker.journal.get("feedback", jobId(11))).toBeNull();
  expect(f.store.latestBridgeRecord("cloud_feedback_replay", A)).toBeNull();
  const marks = f.store.bridgeRecords("cloud_feedback_validation");
  expect(marks).toHaveLength(1);
  for (let n = 0; n < 6; n++) await worker.tick();
  expect(f.store.bridgeRecords("cloud_feedback_validation")).toHaveLength(1);
  // B's own clean page still advances B's cursor independently.
  f.hooks.replay[B] = [event(B, jobId(12))];
  for (let n = 0; n < 6; n++) await worker.tick();
  expect(f.store.latestBridgeRecord("cloud_feedback_replay", B)?.after_event_id).toBe(jobId(12));
  expect(f.store.latestBridgeRecord("cloud_feedback_replay", A)).toBeNull();
});

test("a legacy claiming state becomes the tenant's claiming cursor and leaves the journal count", async () => {
  const f = fixture({ queue: [{ user: A, id: jobId(1) }] });
  const request = jobId(55);
  f.worker.journal.transition(null, { id: request, phase: "claiming", job_id: null });
  const first = f.make();
  expect(await first.tick()).toBe("published");
  const claim = f.calls.find((c) => c.action === "claim");
  expect(claim).toMatchObject({ request_id: request, user_id: A });
});

test("a full journal refuses new claims instead of hitting the hard ceiling", async () => {
  const f = fixture({ queue: [{ user: A, id: jobId(1) }] });
  f.store.bridgeTransaction(() => {
    for (let n = 0; n < JOURNAL_CAPACITY; n++)
      f.store.appendBridgeRecord("cloud_machine_state", jobId(10000 + n), {
        id: jobId(10000 + n),
        phase: "published",
        job_id: jobId(10000 + n),
        user: n % 2 ? A : B,
        attempt: 1,
      });
  });
  const worker = f.make({
    owners: [
      { user: A, maxJobs: 2000 },
      { user: B, maxJobs: 2000 },
    ],
  });
  expect(await worker.tick()).toBe("limit");
  expect(f.claims()).toHaveLength(0);
});

test("publish carries user, attempt and usage; the digest binds analysis and usage together", async () => {
  const usage = {
    calls: [{ input_tokens: 10, output_tokens: 20, cost_micro_cny: 77 }],
    total_micro_cny: 77,
    basis_version: "bound-v1",
  };
  const budget: BudgetHooks = {
    status: () => ({}),
    canStart: () => true,
    reconcile: () => {},
    markReconciliationRequired: () => {},
    usage: (ref, basis) => ({
      ...usage,
      basis_version: basis,
      calls: [{ ...usage.calls[0] }] as never,
    }),
    bound: () => ({ micro_cny: 100, version: "bound-v1" }),
  };
  const f = fixture({
    owners: [{ user: A, maxJobs: 5, budget }],
    queue: [{ user: A, id: jobId(1), bound: { micro_cny: 100, version: "bound-v1" } }],
  });
  expect(await f.worker.tick()).toBe("published");
  const claim = f.calls.find((c) => c.action === "claim");
  expect(claim).toMatchObject({ bound_micro_cny: 100, bound_version: "bound-v1" });
  const publish = f.calls.find((c) => c.action === "publish") as Record<string, unknown>;
  expect(publish).toMatchObject({ user_id: A, attempt: 1, usage });
  expect(publish.digest).toBe(machineDigest({ analysis: publish.analysis, usage }));
  expect(f.calls.find((c) => c.action === "start")).toMatchObject({ user_id: A, attempt: 1 });
});

test("a publish receipt whose usage digest differs is rejected", async () => {
  const f = fixture({ queue: [{ user: A, id: jobId(1) }] });
  const worker = f.make({
    request: (async (input: Record<string, unknown>) => {
      const reply = await f.request(input as never);
      return input.action === "publish" ? { ...reply, usage_digest: "0".repeat(64) } : reply;
    }) as typeof paMachineRequest,
  });
  await expect(worker.tick()).rejects.toThrow("receipt_invalid");
  const packet = worker.journal.get("publication2", jobId(1));
  expect(usageDigest(packet?.usage as never)).not.toBe("0".repeat(64));
});

test("a bound above the job's pinned bound is reported once and the raised attempt is claimed again", async () => {
  const budget: BudgetHooks = {
    status: () => ({}),
    canStart: () => true,
    reconcile: () => {},
    markReconciliationRequired: () => {},
    bound: () => ({ micro_cny: 500, version: "bound-v2" }),
  };
  const f = fixture({
    owners: [{ user: A, maxJobs: 5, budget }],
    queue: [{ user: A, id: jobId(1), bound: { micro_cny: 100, version: "bound-v1" } }],
  });
  const requeue = () => {
    const job: FakeJob = {
      user: A,
      id: jobId(1),
      attempt: 2,
      bound: { micro_cny: 500, version: "bound-v2" },
    };
    f.queue.push(job);
  };
  f.hooks.raise = (input) => {
    requeue();
    return { ok: true, user_id: A, job_id: input.job_id, state: "pending", attempt: 2 };
  };
  expect(await f.worker.tick()).toBe("empty");
  const report = f.calls.find((c) => c.action === "report");
  expect(report).toMatchObject({
    user_id: A,
    attempt: 1,
    error_code: "bound_exceeded",
    bound_micro_cny: 500,
    bound_version: "bound-v2",
  });
  expect(f.processed).toHaveLength(0);
  expect(await f.worker.tick()).toBe("published");
  expect(f.calls.filter((c) => c.action === "start").map((c) => c.attempt)).toEqual([2]);
  expect(f.worker.journal.get("publication_receipt", `${jobId(1)}-a2`)).not.toBeNull();
  // Only one raise per job: a second bound_exceeded would be a failed job on PA's side.
});

test("a refused raise (SPEND_LIMIT) holds the job without further reports", async () => {
  const budget: BudgetHooks = {
    status: () => ({}),
    canStart: () => true,
    reconcile: () => {},
    markReconciliationRequired: () => {},
    bound: () => ({ micro_cny: 500, version: "bound-v2" }),
  };
  const f = fixture({
    owners: [{ user: A, maxJobs: 5, budget }],
    queue: [{ user: A, id: jobId(1), bound: { micro_cny: 100, version: "bound-v1" } }],
  });
  f.hooks.raise = () => {
    throw new PaTransportError("SPEND_LIMIT");
  };
  expect(await f.worker.tick()).toBe("held");
  expect(f.worker.journal.states()[0]).toMatchObject({ phase: "held", reason: "SPEND_LIMIT" });
  expect(f.calls.filter((c) => c.action === "report")).toHaveLength(1);
});

test("usage evidence of a job that ended without publishing is reported once", async () => {
  const usage = {
    calls: [{ input_tokens: 1, output_tokens: 2, cost_micro_cny: 9 }],
    total_micro_cny: 9,
    basis_version: "b",
  };
  const budget: BudgetHooks = {
    status: () => ({}),
    canStart: () => true,
    reconcile: () => {},
    markReconciliationRequired: () => {},
    usage: () => usage,
  };
  const f = fixture({
    owners: [{ user: A, maxJobs: 5, budget }],
    queue: [
      { user: A, id: jobId(1) },
      { user: A, id: jobId(2) },
    ],
  });
  let first = true;
  const worker = f.make({
    process: async (s: PaSource, context: MachineProcessorContext) => {
      if (first) {
        first = false;
        throw new Error("processing_validation_failed");
      }
      await f.process(s, context);
    },
  });
  expect(await worker.tick()).toBe("held");
  expect(await worker.tick()).toBe("published");
  const reports = f.calls.filter((c) => c.action === "usage_report");
  expect(reports).toHaveLength(1);
  expect(reports[0]).toMatchObject({ user_id: A, job_id: jobId(1), attempt: 1, usage });
  await worker.tick();
  expect(f.calls.filter((c) => c.action === "usage_report")).toHaveLength(1);
});

test("fencing a tenant stops its local work without any PA call and lists the aborted task", async () => {
  const usage = {
    calls: [{ input_tokens: 3, output_tokens: 4, cost_micro_cny: 11 }],
    total_micro_cny: 11,
    basis_version: "b",
  };
  const budget: BudgetHooks = {
    status: () => ({}),
    canStart: () => true,
    reconcile: () => {},
    markReconciliationRequired: () => {},
    usage: () => usage,
  };
  const f = fixture({
    owners: [
      { user: A, maxJobs: 5, budget },
      { user: B, maxJobs: 5 },
    ],
    queue: [
      { user: A, id: jobId(1) },
      { user: B, id: jobId(2) },
    ],
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const inside = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const worker = f.make({
    process: async (_s: PaSource, context: MachineProcessorContext) => {
      entered();
      await gate;
      await context.checkGrant(); // throws tenant_fenced: no PA call is made
    },
  });
  const tick = worker.tick();
  await inside;
  const callsBefore = f.calls.length;
  const fencing = worker.fenceTenant(A);
  release();
  const { aborted_jobs } = await fencing;
  expect(await tick).toBe("held");
  expect(aborted_jobs).toEqual([
    { job_id: jobId(1), attempt: 1, usage, usage_digest: usageDigest(usage) },
  ]);
  expect(f.calls.slice(callsBefore).filter((c) => c.action !== "feedback_pending")).toHaveLength(0);
  expect(worker.journal.states().find((s) => s.job_id === jobId(1))).toMatchObject({
    phase: "held",
    reason: "tenant_erasing",
  });
  // The fenced tenant is skipped from now on; the other tenant keeps working.
  const next = f.make({ isErasing: (u: string) => u === A });
  expect(await next.tick()).toBe("published");
  expect(f.claims().filter((u) => u === A)).toHaveLength(1);
  expect(worker.fenced(A)).toBe(true);
});

test("an unfinished erase op skips claims and feedback for that tenant only", async () => {
  const f = fixture({
    queue: [
      { user: A, id: jobId(1) },
      { user: B, id: jobId(2) },
    ],
  });
  f.hooks.feedback[A] = [];
  const worker = f.make({ isErasing: (u: string) => u === A, pendingFeedback: true });
  expect(await worker.tick()).toBe("published");
  expect(f.processed).toEqual([`${B}:${jobId(2)}`]);
  expect(f.calls.some((c) => c.user_id === A)).toBe(false);
});

test("feedback outbox rotation advances per tenant, so every published job is eventually polled", async () => {
  const f = fixture({ queue: [] });
  const jobs = [jobId(1), jobId(2)];
  for (const user of [A, B])
    for (const [n, job] of jobs.entries()) {
      const id = jobId(300 + n + (user === B ? 10 : 0));
      f.worker.journal.transition(null, { id, phase: "published", job_id: job, user, attempt: 1 });
    }
  for (let n = 0; n < 4; n++) await f.worker.tick();
  const polled = (user: string) =>
    new Set(
      f.calls
        .filter((c) => c.action === "feedback_outbox" && c.user_id === user)
        .map((c) => c.job_id),
    );
  expect(polled(A)).toEqual(new Set(jobs));
  expect(polled(B)).toEqual(new Set(jobs));
});

test("usage of a failed last job is reported on a later idle tick, not only after a publication", async () => {
  const usage = {
    calls: [{ input_tokens: 1, output_tokens: 2, cost_micro_cny: 9 }],
    total_micro_cny: 9,
    basis_version: "b",
  };
  const budget: BudgetHooks = {
    status: () => ({}),
    canStart: () => true,
    reconcile: () => {},
    markReconciliationRequired: () => {},
    usage: () => usage,
  };
  const f = fixture({
    owners: [{ user: A, maxJobs: 1, budget }],
    queue: [{ user: A, id: jobId(1) }],
  });
  const worker = f.make({
    process: async () => {
      throw new Error("processing_validation_failed");
    },
  });
  expect(await worker.tick()).toBe("held");
  expect(f.calls.filter((c) => c.action === "usage_report")).toHaveLength(0);
  expect(await worker.tick()).toBe("limit"); // the job ceiling is reached, yet the evidence goes out
  expect(f.calls.filter((c) => c.action === "usage_report")).toHaveLength(1);
});

test("an unfinished erase stops the tenant's active job locally, without PA calls, and unblocks the others", async () => {
  const f = fixture({ queue: [{ user: B, id: jobId(2) }] });
  f.worker.journal.transition(null, {
    id: jobId(100),
    phase: "running",
    job_id: jobId(1),
    user: A,
    attempt: 1,
  });
  // A durable packet exists: a normal restart would replay the publication.
  f.worker.journal.put("publication2", jobId(1), {
    job_id: jobId(1),
    user_id: A,
    attempt: 1,
    analysis: { x: 1 },
    usage: { calls: [], total_micro_cny: 0, basis_version: "b" },
    digest: "d".repeat(64),
  });
  const worker = f.make({ isErasing: (u: string) => u === A });
  expect(await worker.tick()).toBe("published");
  expect(f.calls.filter((c) => c.action === "publish")).toHaveLength(1);
  expect(f.calls.some((c) => c.user_id === A)).toBe(false);
  expect(worker.journal.states().find((s) => s.job_id === jobId(1))).toMatchObject({
    phase: "held",
    reason: "tenant_erasing",
  });
});

test("a completed erase (suppressed tenant) never resumes its active job after a restart", async () => {
  const f = fixture({ queue: [{ user: B, id: jobId(2) }] });
  f.worker.journal.transition(null, {
    id: jobId(100),
    phase: "claimed",
    job_id: jobId(1),
    user: A,
    attempt: 1,
  });
  const restarted = f.make({ isErasing: (u: string) => u === A });
  expect(await restarted.tick()).toBe("published");
  expect(f.calls.some((c) => c.user_id === A)).toBe(false);
});

test("at the journal ceiling an unanswered claim can still resolve, while new claims are refused", async () => {
  const f = fixture({ queue: [{ user: A, id: jobId(1) }] });
  f.hooks.lose.add(A);
  await expect(f.worker.tick()).rejects.toThrow("transport_outcome_unknown"); // cursor A: claiming
  f.store.bridgeTransaction(() => {
    for (let n = 0; n < JOURNAL_CAPACITY - 1; n++)
      f.store.appendBridgeRecord("cloud_machine_state", jobId(20000 + n), {
        id: jobId(20000 + n),
        phase: "published",
        job_id: jobId(20000 + n),
        user: B,
        attempt: 1,
      });
  });
  const restarted = f.make({
    owners: [
      { user: A, maxJobs: 2000 },
      { user: B, maxJobs: 2000 },
    ],
  });
  expect(await restarted.tick()).toBe("published"); // A resolved with its request id
  expect(f.queue).toHaveLength(0);
  f.queue.push({ user: B, id: jobId(9) });
  const before = f.calls.filter((c) => c.action === "claim" && c.user_id === B).length;
  expect(await restarted.tick()).toBe("limit"); // a new claim would exceed the ceiling
  expect(f.calls.filter((c) => c.action === "claim" && c.user_id === B)).toHaveLength(before);
});

test("legacy journal records stay with the owner they belonged to when the owner list changes", async () => {
  const f = fixture({ queue: [] });
  // Two historical records written before owners[] (no user), first owner A.
  for (const n of [1, 2]) {
    f.store.appendBridgeRecord("cloud_machine_state", jobId(700 + n), {
      id: jobId(700 + n),
      phase: "published",
      job_id: jobId(700 + n),
    });
  }
  await f.worker.tick(); // binds the legacy owner (A, first at the time)
  expect(f.store.latestBridgeRecord("cloud_machine_legacy_owner", "owner")).toEqual({ user: A });
  // A is removed and B becomes first: the history must not count against B.
  f.queue.push({ user: B, id: jobId(2) });
  const later = f.make({ owners: [{ user: B, maxJobs: 1 }] });
  expect(await later.tick()).toBe("published");
  expect(f.processed.at(-1)).toBe(`${B}:${jobId(2)}`);
});

test("a fence is confirmed only after the drain hook (plaintext purge) succeeded", async () => {
  const f = fixture({ queue: [] });
  let purged = 0;
  const ok = f.make({
    drainHook: async () => {
      purged += 1;
    },
  });
  await ok.fenceTenant(A);
  expect(purged).toBe(1);
  const failing = f.make({
    drainHook: async () => {
      throw new Error("curator_busy");
    },
  });
  await expect(failing.fenceTenant(B)).rejects.toThrow("curator_busy");
});

test("a legacy publication without per-job accounting is held, never published as zero cost", async () => {
  const budget: BudgetHooks = {
    status: () => ({}),
    canStart: () => true,
    reconcile: () => {},
    markReconciliationRequired: () => {},
    usage: () => null,
  };
  const f = fixture({ owners: [{ user: A, maxJobs: 5, budget }], queue: [] });
  f.worker.journal.transition(null, {
    id: jobId(100),
    phase: "running",
    job_id: jobId(1),
    attempt: 1,
  });
  f.worker.journal.put("publication", jobId(1), {
    job_id: jobId(1),
    analysis: { s: 1 },
    digest: machineDigest({ s: 1 }),
  });
  const restarted = f.make({ owners: [{ user: A, maxJobs: 5, budget }] });
  expect(await restarted.tick()).toBe("held");
  expect(f.calls.some((c) => c.action === "publish")).toBe(false);
  expect(restarted.journal.get("publication2", jobId(1))).toBeNull();
  expect(restarted.journal.states()[0]).toMatchObject({
    phase: "held",
    reason: "legacy_usage_unknown",
  });
});

test("a budgeted owner without a per-job accounting record holds the job instead of publishing zero spend", async () => {
  const budget: BudgetHooks = {
    status: () => ({}),
    canStart: () => true,
    reconcile: () => {},
    markReconciliationRequired: () => {},
    usage: () => null,
  };
  const f = fixture({
    owners: [{ user: A, maxJobs: 5, budget }],
    queue: [{ user: A, id: jobId(1) }],
  });
  expect(await f.worker.tick()).toBe("held");
  expect(f.calls.some((c) => c.action === "publish")).toBe(false);
  expect(f.worker.journal.states()[0]).toMatchObject({ phase: "held", reason: "usage_unknown" });
});

test("one tenant's refused claim stops only that tenant; a transient failure is reported after the others had their turn", async () => {
  const refused = fixture({ queue: [{ user: B, id: jobId(2) }] });
  let askedA = 0;
  const worker = refused.make({
    request: (async (input: Record<string, unknown>) => {
      if (input.action === "claim" && input.user_id === A) {
        askedA += 1;
        throw new PaTransportError("scope_denied");
      }
      return refused.request(input as never);
    }) as typeof paMachineRequest,
  });
  expect(await worker.tick()).toBe("published");
  expect(refused.processed).toEqual([`${B}:${jobId(2)}`]);
  expect(worker.claimsStopped(A)).toBe(true);
  expect(worker.claimsStopped(B)).toBe(false);
  const next = await worker.tick();
  expect(next).toBe("empty");
  expect(askedA).toBe(1); // not asked again until an operator resumes the tenant

  const transient = fixture({ queue: [{ user: B, id: jobId(3) }] });
  const flaky = transient.make({
    request: (async (input: Record<string, unknown>) => {
      if (input.action === "claim" && input.user_id === A)
        throw new PaTransportError("transport_outcome_unknown");
      return transient.request(input as never);
    }) as typeof paMachineRequest,
  });
  expect(await flaky.tick()).toBe("published"); // B was served in the same tick
  await expect(flaky.tick()).rejects.toThrow("transport_outcome_unknown"); // nothing else to do: reported
  expect(transient.store.claimCursor(A)?.state).toBe("claiming"); // same request id on the retry
});

test("a tenant's admission stop keeps its meaning when the owner count changes", () => {
  const f = fixture({ queue: [] });
  f.worker.setClaimsStopped(true, A);
  expect(f.worker.claimsStopped(A)).toBe(true);
  expect(f.worker.claimsStopped(B)).toBe(false);
  // B is removed: A's own stop still holds, and the console's single switch shows it.
  const single = f.make({ owners: [{ user: A, maxJobs: 5 }] });
  expect(single.claimsStopped(A)).toBe(true);
  expect(single.claimsStopped()).toBe(true);
  single.setClaimsStopped(false); // the one switch resumes the one owner
  expect(single.claimsStopped()).toBe(false);
  // B comes back: A is no longer stopped, and a tenant stop never turned into a global one.
  const again = f.make();
  expect(again.claimsStopped(A)).toBe(false);
  again.setClaimsStopped(true, B);
  expect(f.make({ owners: [{ user: A, maxJobs: 5 }] }).claimsStopped(A)).toBe(false);
});
