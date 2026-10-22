import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { hashBytes } from "../../src/capture/local-source.ts";
import type { PaSource } from "../../src/cloud-machine/projection.ts";
import { PaTransportError, type paMachineRequest } from "../../src/cloud-machine/transport.ts";
import {
  MachineJournal,
  type MachineProcessorContext,
  MachineWorker,
} from "../../src/cloud-machine/worker.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";

const owner = "22222222-2222-4222-8222-222222222222",
  job = "11111111-1111-4111-8111-111111111111";
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});
function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "brain-machine-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const snapshots = path.join(root, "sources");
  mkdirSync(snapshots);
  const database = path.join(root, "brain.sqlite");
  const store = new LocalConsoleStore({ path: database, snapshots });
  cleanups.push(() => store.close());
  store.setPaused(false);
  const source: PaSource = {
    job_id: job,
    user_id: owner,
    attempt: 1,
    bound: null,
    body: "Synthetic source",
    pins: {
      saved_id: job,
      item_id: job,
      revision_id: job,
      body_hash: hashBytes("Synthetic source"),
      capture_epoch: 1,
      workspace_id: null,
    },
    model: "deepseek-flash",
    recipe: "pa-brain-machine/1",
    job: {
      id: job,
      user_id: owner,
      state: "claimed",
      expires_at: "2099-01-01T00:00:00Z",
      revoked_at: null,
    },
  };
  const calls: Record<string, unknown>[] = [];
  let claimed = false,
    lostClaim = false,
    lostPublish = false,
    lostAck = false,
    revoked = false;
  let events: Record<string, unknown>[] = [];
  const request: typeof paMachineRequest = async (input) => {
    calls.push(structuredClone(input));
    if (input.action === "start")
      return { ok: true, job_id: job, execution_id: input.execution_id };
    if (input.action === "claim") {
      if (lostClaim) {
        lostClaim = false;
        throw new PaTransportError("transport_outcome_unknown");
      }
      if (claimed) return { ok: true, job: null };
      claimed = true;
      return { ok: true, ...source };
    }
    if (input.action === "job") {
      if (revoked) throw new PaTransportError("BRAIN_SOURCE_OR_GRANT_HELD");
      return { ok: true, ...source };
    }
    if (input.action === "publish") {
      if (lostPublish) {
        lostPublish = false;
        throw new PaTransportError("transport_outcome_unknown");
      }
      return { ok: true, job_id: job, receipt_id: owner, digest: input.digest };
    }
    if (input.action === "report")
      return { ok: true, job_id: job, state: "failed", error_code: input.error_code };
    if (["feedback_outbox", "feedback_pending"].includes(String(input.action)))
      return { ok: true, events };
    if (input.action === "feedback_replay") return { ok: true, events: [] };
    if (input.action === "feedback_ack") {
      if (lostAck) {
        lostAck = false;
        throw new PaTransportError("transport_outcome_unknown");
      }
      return { ok: true, event_id: input.event_id, receipt_id: input.receipt_id };
    }
    throw new Error("unexpected test action");
  };
  let processes = 0;
  const process = async (s: PaSource, context: MachineProcessorContext) => {
    processes++;
    await context.checkGrant();
    await context.publish({
      job_id: s.job_id,
      pins: s.pins,
      summary: "Synthetic derived analysis",
    });
  };
  const options = { owner, store, request, process };
  return {
    root,
    database,
    snapshots,
    source,
    store,
    calls,
    options,
    worker: new MachineWorker(options),
    processes: () => processes,
    loseClaim: () => {
      lostClaim = true;
    },
    losePublish: () => {
      lostPublish = true;
    },
    loseAck: () => {
      lostAck = true;
    },
    revoke: () => {
      revoked = true;
    },
    feedback: () => {
      events = [{ event_id: owner, job_id: job, user_id: owner, revision: 1, value: "useful" }];
    },
  };
}
test("paused worker makes no requests; successful result has durable packet and verified receipt", async () => {
  const f = fixture();
  f.store.setPaused(true);
  expect(await f.worker.tick()).toBe("paused");
  expect(f.calls).toHaveLength(0);
  f.store.setPaused(false);
  expect(await f.worker.tick()).toBe("published");
  expect(f.processes()).toBe(1);
  expect(f.worker.journal.get("publication_receipt", job)?.receipt_id).toBe(owner);
  expect(await f.worker.tick()).toBe("limit");
  expect(f.processes()).toBe(1);
});
test("lost claim response reuses its persisted request ID after reconstruction", async () => {
  const f = fixture();
  f.loseClaim();
  await expect(f.worker.tick()).rejects.toThrow("transport_outcome_unknown");
  const restarted = new MachineWorker(f.options);
  expect(await restarted.tick()).toBe("published");
  const claims = f.calls.filter((c) => c.action === "claim");
  expect(claims[0]).toEqual(claims[1]);
  expect(f.processes()).toBe(1);
});
test("lost publication reply retries identical packet with zero additional processing", async () => {
  const f = fixture();
  f.losePublish();
  await expect(f.worker.tick()).rejects.toThrow("transport_outcome_unknown");
  expect(await new MachineWorker(f.options).tick()).toBe("published");
  const sends = f.calls.filter((c) => c.action === "publish");
  expect(sends).toHaveLength(2);
  expect(sends[0]).toEqual(sends[1]);
  expect(f.processes()).toBe(1);
});
test("interrupted processing without a durable packet reports unknown outcome, never invokes processor again", async () => {
  const f = fixture();
  let calls = 0;
  const options = {
    ...f.options,
    process: async () => {
      calls++;
      throw new Error("crash");
    },
  };
  await expect(new MachineWorker(options).tick()).rejects.toThrow("crash");
  expect(await new MachineWorker(options).tick()).toBe("held");
  expect(calls).toBe(1);
  expect(f.calls.find((c) => c.action === "report")?.error_code).toBe("outcome_unknown");
});
test("revocation before provider gate prevents processing; pause at provider gate prevents external work", async () => {
  const f = fixture();
  f.revoke();
  expect(await f.worker.tick()).toBe("held");
  expect(f.processes()).toBe(0);
  const g = fixture();
  let dispatched = false;
  const worker = new MachineWorker({
    ...g.options,
    process: async (_, context) => {
      g.store.setPaused(true);
      await context.checkGrant();
      dispatched = true;
    },
  });
  await expect(worker.tick()).rejects.toThrow("processing_paused");
  expect(dispatched).toBe(false);
});
test("feedback is durably recorded before acknowledgement; lost reply preserves receipt ID", async () => {
  const f = fixture();
  await f.worker.tick();
  f.feedback();
  f.loseAck();
  expect(await f.worker.tick()).toBe("limit");
  const saved = f.worker.journal.get("feedback", owner);
  expect(saved?.value).toBe("useful");
  await new MachineWorker(f.options).tick();
  const acks = f.calls.filter((c) => c.action === "feedback_ack");
  expect(acks[0]).toEqual(acks[1]);
  expect(f.store.listJudgments()).toHaveLength(0);
});
test("idle polling never grows the journal (the per-tenant claim cursor is overwritten in place)", async () => {
  const f = fixture();
  const worker = new MachineWorker({
    ...f.options,
    request: async () => ({ ok: true, job: null }),
  });
  const before = f.store.events().length;
  for (let n = 0; n < 100; n++) expect(await worker.tick()).toBe("empty");
  expect(f.store.events().length - before).toBe(0);
  expect(f.store.claimCursors()).toHaveLength(1);
  expect(f.store.claimCursor(owner)?.state).toBe("idle");
});
test("PA execution CAS blocks a second paid invocation after restoring a pre-start Brain backup", async () => {
  const f = fixture();
  let image: Buffer | undefined, execution: unknown;
  const request: typeof paMachineRequest = async (input) => {
    if (input.action === "job" && !image) image = f.store.serializeForBackup(f.database);
    if (input.action === "start") {
      if (execution && execution !== input.execution_id)
        throw new PaTransportError("BRAIN_START_CONFLICT");
      execution = input.execution_id;
      return { ok: true, job_id: job, execution_id: execution };
    }
    return f.options.request(input);
  };
  await new MachineWorker({ ...f.options, request }).tick();
  expect(f.processes()).toBe(1);
  if (!image) throw new Error("fixture snapshot missing");
  const restoredPath = path.join(f.root, "rewound.sqlite");
  writeFileSync(restoredPath, image);
  const restored = new LocalConsoleStore({ path: restoredPath, snapshots: f.snapshots });
  cleanups.push(() => restored.close());
  expect(await new MachineWorker({ ...f.options, store: restored, request }).tick()).toBe("held");
  expect(f.processes()).toBe(1);
  expect(new MachineJournal(restored).get("source", job)?.body).toBeUndefined();
});
test("shutdown fences new provider work after an accepted tick", async () => {
  const f = fixture();
  let sent = false;
  const worker = new MachineWorker({
    ...f.options,
    process: async (_, context) => {
      worker.beginDrain();
      context.assertLive();
      sent = true;
    },
  });
  await expect(worker.tick()).rejects.toThrow("processing_paused");
  expect(sent).toBe(false);
  expect(await worker.tick()).toBe("paused");
});
test("wrong publication receipt is never counted as delivered", async () => {
  const f = fixture();
  const worker = new MachineWorker({
    ...f.options,
    request: async (input) =>
      input.action === "publish"
        ? { ok: true, job_id: job, digest: "wrong", receipt_id: owner }
        : f.options.request(input),
  });
  await expect(worker.tick()).rejects.toThrow("receipt_invalid");
  expect(worker.journal.get("publication_receipt", job)).toBeNull();
});
test("terminal PA publication errors hold once instead of replaying forever", async () => {
  for (const code of ["BRAIN_INVALID_ANALYSIS", "BRAIN_PUBLICATION_CONFLICT", "digest_conflict"]) {
    const f = fixture();
    let attempts = 0;
    const worker = new MachineWorker({
      ...f.options,
      maxJobs: 3,
      request: async (input) => {
        if (input.action === "publish") {
          attempts++;
          throw new PaTransportError(code);
        }
        return f.options.request(input);
      },
    });
    expect(await worker.tick()).toBe("held");
    expect(await worker.tick()).toBe("paused");
    expect(f.store.isPaused()).toBe(true);
    expect(f.processes()).toBe(1);
    expect(attempts).toBe(1);
    expect(worker.journal.states()[0]?.reason).toBe(code);
  }
});
test("a running recovery that PA already revoked or published terminates on report conflict", async () => {
  const f = fixture();
  const options = {
    ...f.options,
    process: async () => {
      throw new Error("interrupted");
    },
    request: async (input: Record<string, unknown>) => {
      if (input.action === "report") throw new PaTransportError("BRAIN_REPORT_CONFLICT");
      return f.options.request(input);
    },
  };
  await expect(new MachineWorker(options).tick()).rejects.toThrow("interrupted");
  const restored = new MachineWorker(options);
  expect(await restored.tick()).toBe("held");
  expect(await restored.tick()).toBe("limit");
});
test("paid contract rejection commits its held state and global pause atomically", async () => {
  const f = fixture();
  const original = f.store.setPaused.bind(f.store);
  f.store.setPaused = () => {
    throw new Error("pause_write_failed");
  };
  const worker = new MachineWorker({
    ...f.options,
    maxJobs: 3,
    request: async (input) => {
      if (input.action === "publish") throw new PaTransportError("digest_conflict");
      return f.options.request(input);
    },
  });
  await expect(worker.tick()).rejects.toThrow("pause_write_failed");
  expect(worker.journal.states()[0]?.phase).toBe("running");
  f.store.setPaused = original;
  expect(await worker.tick()).toBe("held");
  expect(f.store.isPaused()).toBe(true);
  expect(f.processes()).toBe(1);
});
test("operator can abandon an unknown active state only when paused and idle, with a durable reason", async () => {
  const f = fixture();
  const crashing = new MachineWorker({
    ...f.options,
    process: async () => {
      throw new Error("crash");
    },
  });
  await expect(crashing.tick()).rejects.toThrow("crash");
  const state = f.worker.journal.states()[0];
  if (!state) throw new Error("fixture");
  expect(() => f.worker.abandon(state.id)).toThrow("control_busy");
  f.store.setPaused(true);
  f.worker.abandon(state.id);
  expect(f.worker.journal.states()[0]?.reason).toBe("operator_abandoned");
  f.store.setPaused(false);
  expect(await f.worker.tick()).toBe("limit");
});
test("known output validation failures hold just that job without a global pause", async () => {
  const f = fixture();
  const worker = new MachineWorker({
    ...f.options,
    process: async () => {
      throw new Error("processing_validation_failed");
    },
  });
  expect(await worker.tick()).toBe("held");
  expect(f.store.isPaused()).toBe(false);
  expect(f.calls.find((c) => c.action === "report")?.error_code).toBe("validation");
});
test("journal participates in the same SQLite recovery image, preserving dispatch and publication identities", async () => {
  const f = fixture();
  f.losePublish();
  await expect(f.worker.tick()).rejects.toThrow();
  const image = f.store.serializeForBackup(f.database);
  const restoredPath = path.join(f.root, "restored.sqlite");
  writeFileSync(restoredPath, image);
  const restored = new LocalConsoleStore({ path: restoredPath, snapshots: f.snapshots });
  cleanups.push(() => restored.close());
  const before = f.worker.journal.get("publication2", job);
  expect(before?.user_id).toBe(owner);
  const journal = new MachineJournal(restored);
  expect(journal.get("publication2", job)).toEqual(before);
  expect(journal.states()[0]?.phase).toBe("running");
  expect(() => journal.put("publication2", job, { changed: true })).toThrow("journal_conflict");
});

test("pending feedback works without local article journal and survives lost ACK across restart", async () => {
  const f = fixture();
  f.feedback();
  f.loseAck();
  const worker = new MachineWorker({ ...f.options, pendingFeedback: true });
  worker.setClaimsStopped(true);
  expect(await worker.tick()).toBe("paused");
  expect(f.calls.map((c) => c.action)).toEqual([
    "feedback_pending",
    "feedback_ack",
    "feedback_replay",
  ]);
  const restarted = new MachineWorker({ ...f.options, pendingFeedback: true });
  expect(restarted.claimsStopped()).toBe(true);
  await restarted.tick();
  const acks = f.calls.filter((c) => c.action === "feedback_ack");
  expect(acks[0]).toEqual(acks[1]);
  expect(f.processes()).toBe(0);
});
test("admission stop during execution finishes publication and retains feedback", async () => {
  const f = fixture();
  const worker = new MachineWorker({
    ...f.options,
    process: async (s, c) => {
      worker.setClaimsStopped(true);
      await f.options.process(s, c);
    },
  });
  expect(await worker.tick()).toBe("published");
  f.feedback();
  expect(await worker.tick()).toBe("paused");
  expect(f.calls.some((c) => c.action === "feedback_ack")).toBe(true);
  expect(f.processes()).toBe(1);
});
test("pending feedback rejects foreign owners before persisting or acknowledging", async () => {
  const f = fixture();
  const worker = new MachineWorker({
    ...f.options,
    pendingFeedback: true,
    request: async (input) => {
      if (input.action === "feedback_pending")
        return {
          ok: true,
          events: [{ event_id: owner, job_id: job, user_id: job, revision: 1, value: "useful" }],
        };
      return f.options.request(input);
    },
  });
  worker.setClaimsStopped(true);
  await worker.tick();
  expect(worker.journal.get("feedback", owner)).toBeNull();
  expect(f.calls.filter((c) => c.action !== "feedback_replay")).toHaveLength(0);
});

test("budget refusal holds the current job and durably stops claims without pausing feedback", async () => {
  const f = fixture();
  const worker = new MachineWorker({
    ...f.options,
    process: async () => {
      throw new Error("budget_exhausted");
    },
  });
  expect(await worker.tick()).toBe("held");
  expect(worker.claimsStopped()).toBe(true);
  expect(f.store.isPaused()).toBe(false);
  expect(f.calls.find((c) => c.action === "report")?.error_code).toBe("quota");
  expect(await new MachineWorker(f.options).tick()).toBe("paused");
});

test("admission stop still recovers a durable publication after restart without another model call", async () => {
  const f = fixture();
  f.losePublish();
  await expect(f.worker.tick()).rejects.toThrow();
  f.worker.setClaimsStopped(true);
  expect(await new MachineWorker(f.options).tick()).toBe("published");
  expect(f.processes()).toBe(1);
});
test("a failed feedback ACK does not block another event in the same page", async () => {
  const f = fixture();
  const second = "33333333-3333-4333-8333-333333333333";
  const worker = new MachineWorker({
    ...f.options,
    pendingFeedback: true,
    request: async (input) => {
      if (input.action === "feedback_pending")
        return {
          ok: true,
          events: [owner, second].map((event_id) => ({
            event_id,
            job_id: job,
            user_id: owner,
            revision: event_id === owner ? 1 : 2,
            value: "useful",
          })),
        };
      if (input.action === "feedback_ack" && input.event_id === owner) throw new Error("offline");
      return f.options.request(input);
    },
  });
  worker.setClaimsStopped(true);
  await worker.tick();
  expect(f.calls.some((c) => c.action === "feedback_ack" && c.event_id === second)).toBe(true);
});
test("replay restores already acknowledged feedback into an empty recovered journal", async () => {
  const f = fixture();
  const worker = new MachineWorker({
    ...f.options,
    pendingFeedback: true,
    request: async (input) => {
      if (input.action === "feedback_replay")
        return {
          ok: true,
          events: [
            {
              event_id: owner,
              job_id: job,
              user_id: owner,
              revision: 1,
              value: "useful",
              receipt_id: job,
            },
          ],
        };
      return f.options.request(input);
    },
  });
  worker.setClaimsStopped(true);
  await worker.tick();
  expect(worker.journal.get("feedback", owner)?.value).toBe("useful");
  expect(worker.journal.get("feedback_receipt", owner)?.receipt_id).toBe(job);
  expect(f.calls.some((c) => c.action === "feedback_ack")).toBe(false);
});

test("startup reconciliation cannot be cleared by ordinary resume or a stale startup token", () => {
  const f = fixture();
  let calls = 0;
  const w = new MachineWorker({
    ...f.options,
    budgetReconcile: () => {
      calls++;
    },
  });
  w.requireBudgetReconciliation();
  expect(() => w.setClaimsStopped(false)).toThrow("budget_reconciliation_required");
  expect(() => w.reconcileBudget("old", 0, 0, "proof")).toThrow("budget_reconciliation_conflict");
  w.reconcileBudget(w.status().budget_reconciliation!, 0, 0, "proof");
  expect(calls).toBe(1);
  expect(w.claimsStopped()).toBe(true);
  w.setClaimsStopped(false);
  expect(w.claimsStopped()).toBe(false);
});
test("replay quarantines a bad receipt and advances past it without saving its decision", async () => {
  const f = fixture();
  const worker = new MachineWorker({
    ...f.options,
    pendingFeedback: true,
    request: async (input) => {
      if (input.action === "feedback_replay")
        return {
          ok: true,
          events: [
            {
              event_id: owner,
              job_id: job,
              user_id: owner,
              revision: 1,
              value: "useful",
              receipt_id: "bad",
            },
          ],
        };
      return f.options.request(input);
    },
  });
  worker.setClaimsStopped(true);
  await worker.tick();
  expect(worker.journal.get("feedback", owner)).toBeNull();
  expect(worker.journal.get("feedback_replay_error", owner)?.reason).toBe("requires_review");
  expect(f.store.latestBridgeRecord("cloud_feedback_replay", owner)?.after_event_id).toBe(owner);
});
test("status exposes the latest runner health for operators", () => {
  const f = fixture();
  expect(f.worker.status().runner).toBeNull();
  const health = {
    state: "retrying" as const,
    reason: "pa_unavailable",
    since: "2026-10-06T09:00:00.000Z",
    attempts: 2,
    next_attempt_at: "2026-10-06T09:03:00.000Z",
    last_success_at: null,
  };
  f.worker.reportRunner(health);
  expect(f.worker.status().runner).toEqual(health);
});

test("a drained runtime can request a fresh budget reconciliation (before a budget migration)", () => {
  const f = fixture();
  let marks = 0;
  let calls = 0;
  const w = new MachineWorker({
    ...f.options,
    budgetReconcile: () => {
      calls++;
    },
    budgetMarkReconciliationRequired: () => {
      marks++;
    },
  });
  w.requireBudgetReconciliation();
  w.reconcileBudget(w.status().budget_reconciliation!, 0, 0, "startup");
  w.setClaimsStopped(false);
  // Paid work happened in this startup; the operator now drains and asks to reconcile again.
  expect(() => w.requestBudgetReconciliation()).toThrow("budget_reconciliation_conflict");
  w.setClaimsStopped(true);
  w.requestBudgetReconciliation();
  expect(marks).toBe(1);
  const startup = w.status().budget_reconciliation!;
  expect(startup).toBeTruthy();
  expect(() => w.setClaimsStopped(false)).toThrow("budget_reconciliation_required");
  w.reconcileBudget(startup, 0, 0, "provider-usage");
  expect(calls).toBe(2);
});

test("claim reports the configured model to PA, and omits it when none is configured", async () => {
  const f = fixture();
  expect(await new MachineWorker({ ...f.options, model: "deepseek-flash" }).tick()).toBe(
    "published",
  );
  const claim = f.calls.find((c) => c.action === "claim");
  expect(claim).toEqual({
    action: "claim",
    request_id: expect.any(String),
    user_id: owner,
    model: "deepseek-flash",
  });
  const g = fixture();
  expect(await g.worker.tick()).toBe("published");
  expect(Object.keys(g.calls.find((c) => c.action === "claim") ?? {}).sort()).toEqual([
    "action",
    "request_id",
    "user_id",
  ]);
});
