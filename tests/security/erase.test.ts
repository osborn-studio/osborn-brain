import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { EraseError, LAST_STEP, verifyDestroyReceipt } from "../../src/security/erase.ts";
import { SpoolEscrow } from "../../src/security/escrow-spool.ts";
import { verifyWatermark } from "../../src/security/ledger-client.ts";
import { acquireOperationLock, OperationLocked } from "../../src/security/ops-lock.ts";
import { A, B, eraseHarness, opId } from "../fixtures/erase-harness.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});
const harness = () => eraseHarness((fn) => cleanups.push(fn));
const ctx = (h: ReturnType<typeof harness>) => ({
  log: h.tombstones,
  ledger: h.ledger.records,
  keyUsers: h.keys.users().filter((u) => h.keys.exists(u)),
  subject: h.ledger.client.subject,
});

test("erase runs steps 0-4 once: keys gone, Mac receipt verified, tombstone confirmed, PA receipt carries aborted jobs", async () => {
  const h = harness();
  h.request(A, 1);
  expect(h.ops.isErasing(A)).toBe(false);
  const op = await h.runner.erase(A);
  expect(op.steps.map((s) => s.step)).toEqual([0, 1, 2, 3, 4]);
  expect(h.keys.exists(A)).toBe(false);
  expect(h.keys.exists(B)).toBe(true);
  expect(h.fenceLog).toEqual([A]);
  expect(h.escrow.state.ops.get(opId(1))?.user).toBe(A);
  expect(h.escrow.state.tombstoneSyncs).toBe(1);
  // One tombstone, local and ledger, linked by the local hash; the confirmation is a separate line.
  const local = h.tombstones.read();
  expect(local.entries).toHaveLength(1);
  expect(h.ledger.records).toHaveLength(1);
  expect(h.ledger.records[0]?.log_head_hash).toBe(local.entries[0]?.local_hash);
  expect(local.confirmations.get(opId(1))?.seq).toBe(1);
  expect(h.pa.state.receipts).toHaveLength(1);
  expect(h.pa.state.receipts[0]).toMatchObject({
    action: "erase_receipt",
    op_id: opId(1),
    user_id: A,
    seq: 1,
    aborted_jobs: [{ job_id: opId(500), attempt: 1 }],
  });
  expect(h.ops.isErasing(A)).toBe(false);
  expect(h.ops.completedUsers()).toEqual(new Set([A]));
  // An erased user can never get a key again, and the watermark verifies.
  expect(h.keys.current(A)).toBeNull();
  expect(() => h.keys.create(A)).toThrow("seal_user_erased");
  expect(verifyWatermark(ctx(h))).toEqual({ local_entries: 1, ledger_entries: 1 });
  expect(existsSync(path.join(h.keys.dir, A))).toBe(false);
});

test("two consecutive erasures chain their tombstones", async () => {
  const h = harness();
  h.request(A, 1);
  h.request(B, 2);
  await h.runner.erase(A);
  await h.runner.erase(B);
  const entries = h.tombstones.read().entries;
  expect(entries[1]?.prev_local_hash).toBe(entries[0]?.local_hash);
  expect(h.ledger.records[1]?.prev_head_hash).toBe(h.ledger.records[0]?.hash);
  expect(verifyWatermark(ctx(h))).toEqual({ local_entries: 2, ledger_entries: 2 });
});

for (const step of [0, 1, 2, 3, 4]) {
  for (const edge of ["before", "after"] as const) {
    test(`a crash ${edge} step ${step} resumes to a single consistent erase`, async () => {
      const h = harness();
      h.request(A, 1);
      h.setCheckpoint((point) => {
        if (point === `${edge}_${step}`) throw new Error("crash");
      });
      await expect(h.runner.erase(A)).rejects.toThrow("crash");
      // Whatever step it died at, the tenant stays fenced until the op is finished.
      // Until step 4 is recorded the tenant stays fenced.
      expect(h.ops.isErasing(A)).toBe(!(edge === "after" && step === 4));
      h.setCheckpoint(undefined);
      const finished = await h.runner.resume(opId(1));
      expect(finished.steps.map((s) => s.step)).toEqual([0, 1, 2, 3, 4]);
      expect(h.keys.exists(A)).toBe(false);
      expect(h.ledger.records.filter((r) => r.namespace === "brain")).toHaveLength(1);
      expect(h.tombstones.read().entries).toHaveLength(1);
      expect(h.pa.state.accepted.size).toBe(1);
      expect(h.ops.isErasing(A)).toBe(false);
      expect(verifyWatermark(ctx(h))).toEqual({ local_entries: 1, ledger_entries: 1 });
      // Re-running a finished op changes nothing.
      const again = await h.runner.resume(opId(1));
      expect(again.steps).toHaveLength(5);
      expect(h.pa.state.receipts.length).toBeGreaterThanOrEqual(1);
    });
  }
}

test("lost confirmations: Mac reply, ledger append reply and PA reply are all replayed safely", async () => {
  const h = harness();
  h.request(A, 1);
  h.escrow.state.loseResponseOnce = true;
  h.ledger.faults.loseAppendResponse = 1;
  h.pa.state.loseReplyOnce = true;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await h.runner.erase(A);
      break;
    } catch {
      /* the next run continues */
    }
  }
  const op = h.ops.get(opId(1));
  expect(op?.steps.map((s) => s.step)).toEqual([0, 1, 2, 3, 4]);
  expect(h.ledger.records.filter((r) => r.namespace === "brain")).toHaveLength(1);
  expect(h.escrow.state.receipts.size).toBe(1);
  expect(h.pa.state.accepted.size).toBe(1);
  expect(h.pa.state.receipts.length).toBe(2); // second delivery is the identical tuple
  expect(h.pa.state.receipts[0]).toEqual(h.pa.state.receipts[1] as Record<string, unknown>);
  expect(verifyWatermark(ctx(h))).toEqual({ local_entries: 1, ledger_entries: 1 });
});

test("an unreachable Mac leaves the erase pending at step 2 with the tenant fenced; it completes later", async () => {
  const h = harness();
  h.request(A, 1);
  h.escrow.state.unreachable = true;
  await expect(h.runner.erase(A)).rejects.toThrow("escrow_pending");
  const op = h.ops.get(opId(1));
  expect(op?.steps.map((s) => s.step)).toEqual([0, 1]);
  expect(h.keys.exists(A)).toBe(false); // the host key is already gone
  expect(h.ops.isErasing(A)).toBe(true);
  expect(h.ledger.records).toHaveLength(0);
  h.escrow.state.unreachable = false;
  const done = await h.runner.resume(opId(1));
  expect(done.steps).toHaveLength(5);
  expect(h.ops.isErasing(A)).toBe(false);
});

test("a forged, replayed-for-another-op or mismatched Mac receipt is refused", async () => {
  for (const tamper of [
    (r: any) => ({ ...r, signature: Buffer.from("not a signature").toString("base64") }),
    (r: any) => ({ ...r, challenge: opId(42) }),
    (r: any) => ({ ...r, user: B }),
    (r: any) => ({ ...r, destroyed_at: "2030-01-01T00:00:00.000Z" }),
    (r: any) => ({ ...r, key_version: 9 }),
  ]) {
    const h = harness();
    h.request(A, 1);
    h.escrow.state.tamper = tamper;
    await expect(h.runner.erase(A)).rejects.toThrow("escrow_receipt_invalid");
    expect(h.ledger.records).toHaveLength(0);
    expect(h.ops.get(opId(1))?.steps.map((s) => s.step)).toEqual([0, 1]);
  }
});

test("a ledger head that moves under the append is retried with the fresh head", async () => {
  const h = harness();
  h.request(A, 1);
  h.ledger.faults.raceBeforeAppend = 2;
  await h.runner.erase(A);
  expect(h.ledger.records.filter((r) => r.namespace === "brain")).toHaveLength(1);
  expect(h.ledger.records.filter((r) => r.namespace === "pa")).toHaveLength(2);
  expect(verifyWatermark(ctx(h)).ledger_entries).toBe(1);
});

test("an unavailable ledger stops at step 3 and later converges", async () => {
  const h = harness();
  h.request(A, 1);
  h.ledger.faults.unavailable = 1;
  await expect(h.runner.erase(A)).rejects.toThrow("ledger_unavailable");
  expect(h.pa.state.receipts).toHaveLength(0);
  expect(h.ops.get(opId(1))?.steps.map((s) => s.step)).toEqual([0, 1, 2]);
  await h.runner.resume(opId(1));
  expect(h.ledger.records.filter((r) => r.namespace === "brain")).toHaveLength(1);
});

test("PA refusing the receipt keeps the op open", async () => {
  const h = harness();
  h.request(A, 1);
  h.pa.state.refuse = true;
  await expect(h.runner.erase(A)).rejects.toThrow();
  expect(h.ops.isErasing(A)).toBe(true);
  h.pa.state.refuse = false;
  await h.runner.resume(opId(1));
  expect(h.ops.isErasing(A)).toBe(false);
});

test("erase needs PA's pending op; a tenant that never had a key still erases; unknown ops are refused", async () => {
  const h = harness();
  await expect(h.runner.erase(A)).rejects.toThrow("erase_not_requested");
  const never = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  h.request(never, 3);
  const op = await h.runner.erase(never);
  expect(op.key_version).toBe(1);
  expect(op.steps.map((s) => s.step)).toEqual([0, 1, 2, 3, 4]);
  expect(h.ledger.records.filter((r) => r.namespace === "brain")).toHaveLength(1);
  await expect(h.runner.resume(opId(77))).rejects.toThrow("erase_unknown_op");
  await expect(h.runner.erase("not-a-user")).rejects.toThrow(EraseError);
  expect(h.ops.all()).toHaveLength(1);
  expect(h.keys.exists(A)).toBe(true);
});

test("erase shares the operation lock with key creation, import and remove-owner", async () => {
  const h = harness();
  h.request(A, 1);
  const lock = acquireOperationLock(h.keys.lockFile);
  await expect(h.runner.erase(A)).rejects.toThrow(OperationLocked);
  expect(h.ops.get(opId(1))?.steps).toEqual([]);
  lock.release();
  await h.runner.resume(opId(1));
  expect(LAST_STEP).toBe(4);
});

test("the Mac's Python receipt (backup_pull.py destroy-user-key) verifies on the host", async () => {
  const h = harness();
  const keyFile = path.join(h.root, "cert", "key.pem");
  const run = Bun.spawnSync(
    [
      "python3",
      path.join(import.meta.dir, "../../ops/cloud/backup_pull.py"),
      "destroy-user-key",
      "--op-id",
      opId(1),
      "--user",
      A,
      "--key-version",
      "2",
      "--challenge",
      opId(1001),
      "--key",
      keyFile,
      "--keys",
      path.join(h.root, "mac-keys"),
    ],
    { env: { ...process.env, BRAIN_NO_TMUTIL: "1" } },
  );
  expect(run.exitCode).toBe(0);
  const { status, ...receipt } = JSON.parse(run.stdout.toString());
  expect(status).toBe("key_destroyed");
  const request = { op_id: opId(1), user: A, key_version: 2, challenge: opId(1001) };
  expect(() => verifyDestroyReceipt(receipt, request, h.certPem)).not.toThrow();
  expect(() =>
    verifyDestroyReceipt(
      { ...receipt, challenge: opId(5) },
      { ...request, challenge: opId(5) },
      h.certPem,
    ),
  ).toThrow("escrow_receipt_invalid");
});

test("an erase whose Mac registration failed re-registers before any destructive step", async () => {
  const h = harness();
  h.request(A, 1);
  h.escrow.state.registerFailures = 1;
  await expect(h.runner.erase(A)).rejects.toThrow("spool unavailable");
  expect(h.ops.get(opId(1))?.steps).toEqual([]); // saved, but nothing destroyed
  expect(h.keys.exists(A)).toBe(true);
  expect(h.escrow.state.ops.has(opId(1))).toBe(false);
  await h.runner.erase(A); // begin() returns the saved op; resume registers it first
  expect(h.escrow.state.ops.get(opId(1))?.user).toBe(A);
  expect(h.keys.exists(A)).toBe(false);
});

test("the Mac's copy of the operation carries the aborted tasks before its keys are destroyed", async () => {
  const h = harness();
  h.request(A, 1);
  let atDestroy: unknown;
  const original = h.escrow.channel.destroyUserKey;
  h.escrow.channel.destroyUserKey = async (request) => {
    atDestroy = structuredClone(h.escrow.state.ops.get(request.op_id));
    return original(request);
  };
  await h.runner.erase(A);
  expect(
    (atDestroy as { steps: { step: number; data: { aborted_jobs: unknown[] } }[] }).steps[0]?.data
      .aborted_jobs,
  ).toEqual([{ job_id: opId(500), attempt: 1 }]);
});

test("nothing is destroyed until the Mac has acknowledged the exact operation record", async () => {
  const h = harness();
  h.request(A, 1);
  h.escrow.state.macOffline = true;
  await expect(h.runner.erase(A)).rejects.toThrow("escrow_pending");
  expect(h.ops.get(opId(1))?.steps.map((s) => s.step)).toEqual([0]);
  expect(h.keys.exists(A)).toBe(true); // keys untouched while the Mac holds no copy
  expect(h.ops.isErasing(A)).toBe(true);
  h.escrow.state.macOffline = false;
  const done = await h.runner.resume(opId(1));
  expect(done.steps.map((s) => s.step)).toEqual([0, 1, 2, 3, 4]);
});

test("the spool escrow confirms only the acknowledgement of the identical record", async () => {
  const root = temporaryDirectory("brain-spool-");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const spool = new SpoolEscrow(root, 0);
  const op = {
    op_id: opId(1),
    user: A,
    key_version: 1,
    challenge: opId(2),
    created_at: "t",
    steps: [],
  };
  await spool.registerOp(op);
  await expect(spool.confirmOp(op)).rejects.toThrow("escrow_pending");
  mkdirSync(path.join(root, "acks"), { recursive: true });
  const sha = createHash("sha256")
    .update(readFileSync(path.join(root, "ops", `${op.op_id}.json`)))
    .digest("hex");
  writeFileSync(path.join(root, "acks", `${op.op_id}.json`), JSON.stringify({ sha256: sha }));
  await spool.confirmOp(op);
  // The record changed after the ack (aborted tasks recorded): the old ack no longer counts.
  const changed = { ...op, steps: [{ step: 0 as const, at: "t", data: {} }] };
  await spool.registerOp(changed);
  await expect(spool.confirmOp(changed)).rejects.toThrow("escrow_pending");
});
