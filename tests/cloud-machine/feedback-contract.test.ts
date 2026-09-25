import { afterEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PaTransportError } from "../../src/cloud-machine/transport.ts";
import { MachineWorker } from "../../src/cloud-machine/worker.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";

// Two-sided contract check: this fake keeps the guarantees of PA's
// brain_machine_feedback_pending / feedback_ack SQL (migrations 20260923180000 and
// 20260925010000) so the worker is exercised against real inbox semantics rather
// than a stub that never drains. Pending = not yet receipted, created order, 20 per
// page; ACK persists exactly one receipt per event and conflicts on a different one;
// replay = receipted events strictly after a cursor, event_id order, 20 per page.
const owner = "22222222-2222-4222-8222-222222222222";
const job = "11111111-1111-4111-8111-111111111111";
const eventId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
interface Event {
  event_id: string;
  user_id: string;
  job_id: string;
  revision: number;
  value: "useful" | "not_useful" | "needs_correction";
  created: number;
}
class FakePa {
  events = new Map<string, Event>();
  receipts = new Map<string, string>();
  calls: Record<string, unknown>[] = [];
  /** Receipt persisted, reply lost: PA committed although Brain never heard. */
  loseReplyAfterPersist = new Set<string>();
  /** Transport failed before PA saw the ACK: nothing persisted. */
  loseBeforePersist = new Set<string>();
  /** Replay is a recovery path; disable it to test the delivery path on its own. */
  replayEnabled = true;
  add(count: number, from = 1) {
    for (let n = from; n < from + count; n++)
      this.events.set(eventId(n), {
        event_id: eventId(n),
        user_id: owner,
        job_id: job,
        revision: n,
        value: "useful",
        created: n,
      });
  }
  page(kind: "pending" | "replay", after: string | null) {
    const rows = [...this.events.values()].filter((e) =>
      kind === "pending"
        ? !this.receipts.has(e.event_id)
        : this.receipts.has(e.event_id) && (after === null || e.event_id > after),
    );
    rows.sort((a, b) =>
      kind === "pending"
        ? a.created - b.created || a.event_id.localeCompare(b.event_id)
        : a.event_id.localeCompare(b.event_id),
    );
    return rows
      .slice(0, 20)
      .map(({ created, ...e }) =>
        kind === "pending"
          ? { ...e, created_at: new Date(created).toISOString() }
          : { ...e, receipt_id: this.receipts.get(e.event_id) },
      );
  }
  request = async (input: Record<string, unknown>) => {
    this.calls.push(structuredClone(input));
    const action = input.action;
    if (action === "claim") return { ok: true, job: null };
    if (action === "feedback_pending") return { ok: true, events: this.page("pending", null) };
    if (action === "feedback_replay")
      return {
        ok: true,
        events: this.replayEnabled
          ? this.page("replay", input.after_event_id as string | null)
          : [],
      };
    if (action === "feedback_ack") {
      const id = String(input.event_id);
      const event = this.events.get(id);
      if (!event || event.job_id !== input.job_id)
        throw new PaTransportError("BRAIN_INVALID_INPUT");
      if (this.loseBeforePersist.delete(id))
        throw new PaTransportError("transport_outcome_unknown");
      const existing = this.receipts.get(id);
      if (existing !== undefined && existing !== input.receipt_id)
        throw new PaTransportError("BRAIN_RECEIPT_CONFLICT");
      if (existing === undefined) this.receipts.set(id, String(input.receipt_id));
      if (this.loseReplyAfterPersist.delete(id))
        throw new PaTransportError("transport_outcome_unknown");
      return { ok: true, event_id: id, receipt_id: input.receipt_id };
    }
    throw new Error(`unexpected action ${String(action)}`);
  };
  acks() {
    return this.calls.filter((c) => c.action === "feedback_ack");
  }
  replays() {
    return this.calls.filter((c) => c.action === "feedback_replay").map((c) => c.after_event_id);
  }
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});
function workspace() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "brain-feedback-contract-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const snapshots = path.join(root, "sources");
  mkdirSync(snapshots);
  const database = path.join(root, "brain.sqlite");
  let store: LocalConsoleStore | null = null;
  const open = (pa: FakePa) => {
    if (store) throw new Error("store still open");
    store = new LocalConsoleStore({ path: database, snapshots });
    store.setPaused(false);
    const worker = new MachineWorker({
      owner,
      store,
      request: pa.request,
      process: async () => {
        throw new Error("no processing in feedback contract tests");
      },
      pendingFeedback: true,
    });
    worker.setClaimsStopped(true);
    return worker;
  };
  const close = () => {
    store?.close();
    store = null;
  };
  cleanups.push(close);
  const backup = path.join(root, "backup.sqlite");
  return {
    open,
    close,
    current: () => {
      if (!store) throw new Error("store closed");
      return store;
    },
    // A backup or restore is only meaningful on a closed, checkpointed database.
    snapshot: () => {
      close();
      copyFileSync(database, backup);
    },
    restore: () => {
      close();
      for (const suffix of ["-wal", "-shm"])
        if (existsSync(database + suffix)) rmSync(database + suffix);
      copyFileSync(backup, database);
    },
  };
}
const localReceipts = (worker: MachineWorker, ids: string[]) =>
  Object.fromEntries(
    ids.map((id) => [id, worker.journal.get("feedback_receipt", id)?.receipt_id ?? null]),
  );
const paReceipts = (pa: FakePa, ids: string[]) =>
  Object.fromEntries(ids.map((id) => [id, pa.receipts.get(id) ?? null]));

test("the pending inbox drains across pages in PA order; every event is acknowledged once with its deterministic receipt", async () => {
  const pa = new FakePa();
  pa.add(45);
  const ids = [...pa.events.keys()];
  const ws = workspace();
  const worker = ws.open(pa);
  for (let i = 0; i < 4; i++) expect(await worker.tick()).toBe("paused");
  expect(pa.calls.filter((c) => c.action === "feedback_pending")).toHaveLength(4);
  expect(pa.receipts.size).toBe(45);
  expect(pa.acks()).toHaveLength(45);
  expect(new Set(pa.acks().map((c) => c.event_id)).size).toBe(45);
  expect(localReceipts(worker, ids)).toEqual(paReceipts(pa, ids));
  for (const id of ids)
    expect(worker.journal.get("feedback", id)?.revision).toBe(pa.events.get(id)?.revision);
  // Acknowledged events are never re-delivered as pending.
  expect(pa.page("pending", null)).toEqual([]);
});

test("a lost ACK reply, whether before or after PA persisted the receipt, converges on one identical receipt with no conflict", async () => {
  const pa = new FakePa();
  pa.add(3);
  pa.loseReplyAfterPersist.add(eventId(1));
  pa.loseBeforePersist.add(eventId(2));
  pa.replayEnabled = false;
  const ids = [...pa.events.keys()];
  const ws = workspace();
  const worker = ws.open(pa);
  await worker.tick();
  // Event 1 is receipted at PA already; event 2 is still pending and returns first.
  expect(pa.page("pending", null).map((e) => e.event_id)).toEqual([eventId(2)]);
  await worker.tick();
  expect(pa.page("pending", null)).toEqual([]);
  const retried = pa.acks().filter((c) => c.event_id === eventId(2));
  expect(retried).toHaveLength(2);
  expect(retried[0]).toEqual(retried[1]);
  expect(pa.acks().filter((c) => c.event_id === eventId(1))).toHaveLength(1);
  expect(localReceipts(worker, ids)).toEqual(paReceipts(pa, ids));
  for (const id of ids) expect(worker.journal.get("feedback", id)?.value).toBe("useful");
});

test("restoring an older Brain backup after acknowledgements loses no feedback: replay rebuilds it without new ACKs and the cursor resets", async () => {
  const pa = new FakePa();
  pa.add(45);
  const ids = [...pa.events.keys()];
  const ws = workspace();
  let worker = ws.open(pa);
  await worker.tick(); // events 1-20 acknowledged; first replay round already advanced the cursor to 20
  ws.snapshot();
  worker = ws.open(pa);
  await worker.tick();
  await worker.tick(); // 21-45 acknowledged by the newer state
  expect(pa.receipts.size).toBe(45);
  ws.restore();
  worker = ws.open(pa);
  expect(Object.values(localReceipts(worker, ids)).filter(Boolean)).toHaveLength(20);
  const acksBefore = pa.acks().length;
  pa.calls = [];
  for (let i = 0; i < 11; i++) expect(await worker.tick()).toBe("paused");
  expect(acksBefore).toBe(45);
  expect(pa.acks()).toHaveLength(0);
  expect(localReceipts(worker, ids)).toEqual(paReceipts(pa, ids));
  for (const id of ids) {
    expect(worker.journal.get("feedback", id)?.revision).toBe(pa.events.get(id)?.revision);
    expect(worker.journal.get("feedback_replay_error", id)).toBeNull();
  }
  // Replay pages continued from the restored cursor, strictly increasing, then reset for a new round.
  expect(pa.replays()).toEqual([eventId(20), eventId(40), eventId(45)]);
  expect(
    ws.current().latestBridgeRecord("cloud_feedback_replay", owner)?.after_event_id,
  ).toBeNull();
});

test("a replayed receipt that conflicts with a stale local receipt is quarantined while the rest of the page is restored", async () => {
  const pa = new FakePa();
  pa.add(3);
  const other = "33333333-3333-4333-8333-333333333333";
  for (const id of pa.events.keys()) pa.receipts.set(id, `${id.slice(0, 24)}aaaaaaaaaaaa`);
  const ws = workspace();
  const worker = ws.open(pa);
  worker.journal.put("feedback_receipt", eventId(2), {
    event_id: eventId(2),
    receipt_id: other,
    job_id: job,
  });
  await worker.tick();
  expect(pa.acks()).toHaveLength(0);
  expect(worker.journal.get("feedback_replay_error", eventId(2))?.reason).toBe("requires_review");
  expect(worker.journal.get("feedback_receipt", eventId(2))?.receipt_id).toBe(other);
  for (const n of [1, 3]) {
    expect(worker.journal.get("feedback", eventId(n))?.revision).toBe(n);
    expect(worker.journal.get("feedback_receipt", eventId(n))?.receipt_id).toBe(
      pa.receipts.get(eventId(n)),
    );
  }
  expect(ws.current().latestBridgeRecord("cloud_feedback_replay", owner)?.after_event_id).toBe(
    eventId(3),
  );
});
