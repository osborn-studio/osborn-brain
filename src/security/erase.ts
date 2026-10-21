import { createPublicKey, randomUUID, verify } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import type { AbortedJob } from "../cloud-machine/worker.ts";
import { USER_ID } from "./content-seal.ts";
import type { FileKeyStore } from "./key-store.ts";
import { type LedgerClient, LedgerError, type LedgerRecord } from "./ledger-client.ts";
import { acquireOperationLock } from "./ops-lock.ts";
import { canonicalJson, type TombstoneLog } from "./tombstone-log.ts";

/**
 * `erase <user>` (spec 7.4). The operation is a persisted record, `erase_op`, advanced one
 * idempotent step at a time; any step can fail and the next run (or `brain-erase resume`)
 * continues from the recorded step:
 *
 *   0 fence    online tenant fence: stop local work, drain callbacks, release memory
 *   1 keys     destroy every version of the user's host key
 *   2 escrow   the Mac destroys its escrow copy and returns a signed receipt
 *   3 ledger   local tombstone + tombstone_append (CAS) -> seq, confirmation line, Mac sync
 *   4 receipt  erase_receipt to PA (carrying the aborted jobs and their usage)
 */
export type EraseErrorCode =
  | "erase_not_requested"
  | "erase_no_key"
  | "erase_op_conflict"
  | "erase_unknown_op"
  | "escrow_pending"
  | "escrow_receipt_invalid"
  | "erase_receipt_refused"
  | "erase_fence_failed"
  | "ledger_unavailable";
export class EraseError extends Error {
  constructor(
    readonly code: EraseErrorCode,
    readonly step?: number,
  ) {
    super(code);
  }
}
export interface StepRecord {
  step: 0 | 1 | 2 | 3 | 4;
  at: string;
  /** Step 0: the tasks aborted by the fence. Step 1: destroyed key versions. Step 2: signed Mac receipt. Step 3: ledger record. Step 4: PA reply. */
  data: Record<string, unknown>;
}
export interface EraseOp {
  op_id: string;
  user: string;
  key_version: number;
  challenge: string;
  created_at: string;
  steps: StepRecord[];
}
export const LAST_STEP = 4;

export class EraseOpStore {
  constructor(readonly dir: string) {}
  #file(opId: string) {
    return path.join(this.dir, `${opId}.json`);
  }
  save(op: EraseOp) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temp = path.join(this.dir, `.${op.op_id}.${process.pid}.tmp`);
    const fd = openSync(temp, "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(op));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, this.#file(op.op_id));
    const directory = openSync(this.dir, "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  }
  get(opId: string): EraseOp | null {
    return existsSync(this.#file(opId))
      ? (JSON.parse(readFileSync(this.#file(opId), "utf8")) as EraseOp)
      : null;
  }
  all(): EraseOp[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((name) => /^[0-9a-f-]{36}\.json$/.test(name))
      .map((name) => JSON.parse(readFileSync(path.join(this.dir, name), "utf8")) as EraseOp);
  }
  /** Operations whose step 4 is not recorded: their tenant stays fenced. */
  incomplete(): EraseOp[] {
    return this.all().filter((op) => !op.steps.some((s) => s.step === LAST_STEP));
  }
  isErasing(user: string) {
    return this.incomplete().some((op) => op.user === user);
  }
  /** Users with a finished erase: they never get a key again. */
  completedUsers(): Set<string> {
    return new Set(
      this.all()
        .filter((op) => op.steps.some((s) => s.step === LAST_STEP))
        .map((op) => op.user),
    );
  }
}

/** The Mac's signed statement that it destroyed the escrow copies. */
export interface DestroyReceipt {
  op_id: string;
  user: string;
  key_version: number;
  challenge: string;
  destroyed_at: string;
  signature: string;
}
export interface EscrowChannel {
  /** The Mac keeps its own copy of the erase_op (host loss must not lose the intent). */
  registerOp(op: EraseOp): Promise<void>;
  /**
   * The Mac has durably stored exactly this operation record (challenge, key version, aborted
   * tasks and usage). Required before the first destructive step: otherwise losing the host
   * would lose the erase intent while the Mac still holds recoverable keys.
   */
  confirmOp(op: EraseOp): Promise<void>;
  destroyUserKey(
    request: Pick<EraseOp, "op_id" | "user" | "key_version" | "challenge">,
  ): Promise<DestroyReceipt>;
  /** The Mac copy of the local tombstone log follows `pull`. */
  syncTombstones(content: string): Promise<void>;
}
/** The signed message: canonical JSON of the five fields (RSA PKCS#1 v1.5 + SHA-256). */
export const destroyMessage = (r: Omit<DestroyReceipt, "signature">) =>
  Buffer.from(
    canonicalJson({
      op_id: r.op_id,
      user: r.user,
      key_version: r.key_version,
      challenge: r.challenge,
      destroyed_at: r.destroyed_at,
    }),
  );
export function verifyDestroyReceipt(
  receipt: DestroyReceipt,
  request: Pick<EraseOp, "op_id" | "user" | "key_version" | "challenge">,
  certificatePem: string,
) {
  if (
    receipt.op_id !== request.op_id ||
    receipt.user !== request.user ||
    receipt.key_version !== request.key_version ||
    receipt.challenge !== request.challenge ||
    typeof receipt.destroyed_at !== "string" ||
    typeof receipt.signature !== "string"
  )
    throw new EraseError("escrow_receipt_invalid", 2);
  let valid = false;
  try {
    valid = verify(
      "sha256",
      destroyMessage(receipt),
      createPublicKey(certificatePem),
      Buffer.from(receipt.signature, "base64"),
    );
  } catch {
    valid = false;
  }
  if (!valid) throw new EraseError("escrow_receipt_invalid", 2);
}

export interface FenceResult {
  aborted_jobs: AbortedJob[];
}
export interface EraseDeps {
  ops: EraseOpStore;
  keys: FileKeyStore;
  tombstones: TombstoneLog;
  ledger: LedgerClient;
  escrow: EscrowChannel;
  /** The backup certificate (PEM) that verifies the Mac's signature. */
  certificatePem: string;
  /** Step 0. Online: the worker's tenant fence; offline: the aborted jobs read from the stopped ledger. */
  fence: (user: string) => Promise<FenceResult>;
  /** PA request function (the erase channel is the only tenant-less operation). */
  request: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
  now?: () => Date;
  /** Fault injection at every step boundary (tests): throw to simulate a crash. */
  checkpoint?: (point: `before_${number}` | `after_${number}`) => void;
  /** Called once the erase is complete (remove residual sealed intake of the user). */
  afterComplete?: (op: EraseOp) => void;
}

export class EraseRunner {
  readonly #now: () => Date;
  constructor(readonly deps: EraseDeps) {
    this.#now = deps.now ?? (() => new Date());
  }
  /** PA's pending operation for a user (op_id and challenge are PA's, spec 5). */
  async pendingFor(user: string) {
    const reply = await this.deps.request({ action: "erase_pending" });
    const ops = Array.isArray(reply.ops)
      ? (reply.ops as { op_id: string; user_id: string; challenge: string }[])
      : [];
    return ops.find((op) => op.user_id === user) ?? null;
  }
  /** Persists the intent (host + Mac) before anything is touched. */
  async begin(user: string): Promise<EraseOp> {
    if (!USER_ID.test(user)) throw new EraseError("erase_not_requested");
    const existing = this.deps.ops.incomplete().find((op) => op.user === user);
    if (existing) return existing;
    const pending = await this.pendingFor(user);
    if (!pending) throw new EraseError("erase_not_requested");
    const done = this.deps.ops.get(pending.op_id);
    if (done) return done;
    // A tenant that never ingested anything has no key yet (keys are created lazily): the erase then
    // destroys nothing but still completes, tombstones and reports. Version 1 names that empty case.
    const version = Math.max(
      this.deps.keys.versions(user).at(-1) ?? 0,
      this.deps.keys.escrowVersions(user).at(-1) ?? 0,
      1,
    );
    const op: EraseOp = {
      op_id: pending.op_id,
      user,
      key_version: version,
      challenge: pending.challenge,
      created_at: this.#now().toISOString(),
      steps: [],
    };
    this.deps.ops.save(op);
    await this.deps.escrow.registerOp(op);
    return op;
  }
  async erase(user: string): Promise<EraseOp> {
    return this.resume((await this.begin(user)).op_id);
  }
  /** Continues from the first step not recorded. Holds the shared operation lock throughout. */
  async resume(opId: string): Promise<EraseOp> {
    const op = this.deps.ops.get(opId);
    if (!op) throw new EraseError("erase_unknown_op");
    // One operation lock for key creation, escrow sync, restore import, remove-owner and erase.
    const lock = acquireOperationLock(this.deps.keys.lockFile);
    try {
      // The Mac must hold the erase intent before anything destructive happens, also after a crash
      // between saving the op and registering it (idempotent: the spool record is rewritten).
      if (!op.steps.some((s) => s.step === 2)) await this.deps.escrow.registerOp(op);
      return await this.#advance(op);
    } finally {
      lock.release();
    }
  }
  #record(op: EraseOp, step: StepRecord["step"], data: Record<string, unknown>) {
    if (op.steps.some((s) => s.step === step)) return;
    op.steps.push({ step, at: this.#now().toISOString(), data });
    this.deps.ops.save(op);
  }
  async #advance(op: EraseOp): Promise<EraseOp> {
    const done = (n: number) => op.steps.some((s) => s.step === n);
    const point = this.deps.checkpoint;
    // ---- 0: fence --------------------------------------------------------------------------
    if (!done(0)) {
      point?.("before_0");
      let fenced: FenceResult;
      try {
        fenced = await this.deps.fence(op.user);
      } catch {
        throw new EraseError("erase_fence_failed", 0);
      }
      this.#record(op, 0, {
        aborted_jobs: fenced.aborted_jobs as unknown as Record<string, unknown>[],
      });
      // The Mac's copy must carry the aborted tasks and their usage before any key is destroyed.
      await this.deps.escrow.registerOp(op);
      point?.("after_0");
    }
    // ---- 1: destroy host keys ----------------------------------------------------------------
    if (!done(1)) {
      point?.("before_1");
      try {
        await this.deps.escrow.confirmOp(op);
      } catch (error) {
        if (error instanceof EraseError) throw error;
        throw new EraseError("escrow_pending", 1);
      }
      this.deps.keys.forget(op.user);
      const destroyed = this.deps.keys.destroyUser(op.user);
      if (this.deps.keys.exists(op.user)) throw new EraseError("erase_no_key", 1);
      this.#record(op, 1, { destroyed });
      point?.("after_1");
    }
    // ---- 2: Mac escrow destruction -----------------------------------------------------------
    if (!done(2)) {
      point?.("before_2");
      const request = {
        op_id: op.op_id,
        user: op.user,
        key_version: op.key_version,
        challenge: op.challenge,
      };
      let receipt: DestroyReceipt;
      try {
        receipt = await this.deps.escrow.destroyUserKey(request);
      } catch (error) {
        if (error instanceof EraseError) throw error;
        throw new EraseError("escrow_pending", 2);
      }
      verifyDestroyReceipt(receipt, request, this.deps.certificatePem);
      this.#record(op, 2, { receipt: receipt as unknown as Record<string, unknown> });
      point?.("after_2");
    }
    // ---- 3: tombstone ------------------------------------------------------------------------
    if (!done(3)) {
      point?.("before_3");
      const entry = this.deps.tombstones.append({
        op_id: op.op_id,
        user: op.user,
        key_version: op.key_version,
        at: op.created_at,
      });
      let record: LedgerRecord | undefined;
      for (let attempt = 0; attempt < 5 && !record; attempt++) {
        try {
          const head = await this.deps.ledger.head();
          record = await this.deps.ledger.append({
            op_id: op.op_id,
            user: op.user,
            expected_prev_head_hash: head.hash,
            log_head_hash: entry.local_hash,
          });
        } catch (error) {
          // A conflict means the chain moved (PA appends too): re-read the head and try again.
          if (!(error instanceof LedgerError) || error.code !== "LEDGER_CONFLICT") {
            throw new EraseError("ledger_unavailable", 3);
          }
        }
      }
      if (!record) throw new EraseError("ledger_unavailable", 3);
      this.deps.tombstones.confirm(op.op_id, record.seq, record.hash);
      try {
        await this.deps.escrow.syncTombstones(this.deps.tombstones.contents());
      } catch {
        // The Mac copy follows on the next pull; the ledger already holds the authoritative record.
      }
      this.#record(op, 3, { record: record as unknown as Record<string, unknown> });
      point?.("after_3");
    }
    // ---- 4: PA receipt -----------------------------------------------------------------------
    if (!done(4)) {
      point?.("before_4");
      const tombstone = op.steps.find((s) => s.step === 3)?.data.record as LedgerRecord;
      const aborted = (op.steps.find((s) => s.step === 0)?.data.aborted_jobs ?? []) as unknown[];
      const reply = await this.deps.request({
        action: "erase_receipt",
        op_id: op.op_id,
        user_id: op.user,
        seq: tombstone.seq,
        log_head_hash: tombstone.log_head_hash,
        receipt: tombstone.receipt,
        aborted_jobs: aborted,
      });
      if (reply.ok !== true) throw new EraseError("erase_receipt_refused", 4);
      this.#record(op, 4, { replayed: reply.replayed === true });
      point?.("after_4");
      this.deps.afterComplete?.(op);
    }
    return op;
  }
}
export const newChallenge = () => randomUUID();
