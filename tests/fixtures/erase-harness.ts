import { spawnSync } from "node:child_process";
import { createSign } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import {
  type DestroyReceipt,
  destroyMessage,
  EraseError,
  type EraseOp,
  EraseOpStore,
  EraseRunner,
  type EscrowChannel,
  type FenceResult,
} from "../../src/security/erase.ts";
import { FileKeyStore } from "../../src/security/key-store.ts";
import type { LedgerClient, LedgerRecord } from "../../src/security/ledger-client.ts";
import { TombstoneLog } from "../../src/security/tombstone-log.ts";
import { fakeLedger } from "./fake-ledger.ts";
import { temporaryDirectory } from "./temporary-directory.ts";

export const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const opId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** A self-signed certificate + key (the backup certificate pair of the owner's Mac). */
export function testCertificate(dir: string) {
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  const made = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "2",
      "-subj",
      "/CN=brain-test",
    ],
    { timeout: 60_000 },
  );
  if (made.status !== 0) throw new Error("openssl_unavailable");
  return { keyPem: readFileSync(key, "utf8"), certPem: readFileSync(cert, "utf8") };
}

/** The Mac as the host sees it: destroys on request, signs, optionally loses a response. */
export function fakeEscrow(keyPem: string) {
  const state = {
    ops: new Map<string, EraseOp>(),
    receipts: new Map<string, DestroyReceipt>(),
    destroyCalls: 0,
    tombstoneSyncs: 0,
    loseResponseOnce: false,
    registerFailures: 0,
    macOffline: false,
    unreachable: false,
    tamper: null as null | ((r: DestroyReceipt) => DestroyReceipt),
  };
  const channel: EscrowChannel = {
    async registerOp(op) {
      if (state.registerFailures > 0) {
        state.registerFailures -= 1;
        throw new Error("spool unavailable");
      }
      state.ops.set(op.op_id, structuredClone(op));
    },
    async confirmOp(op) {
      // The Mac acknowledges only what it really holds: the identical record.
      if (state.macOffline || JSON.stringify(state.ops.get(op.op_id)) !== JSON.stringify(op))
        throw new EraseError("escrow_pending", 1);
    },
    async destroyUserKey(request) {
      state.destroyCalls += 1;
      if (state.unreachable) throw new EraseError("escrow_pending", 2);
      let receipt = state.receipts.get(request.op_id);
      if (!receipt) {
        const body = { ...request, destroyed_at: "2026-10-21T01:02:03.000Z" };
        const { op_id, user, key_version, challenge, destroyed_at } = body;
        const signature = createSign("sha256")
          .update(destroyMessage({ op_id, user, key_version, challenge, destroyed_at }))
          .sign(keyPem)
          .toString("base64");
        receipt = { op_id, user, key_version, challenge, destroyed_at, signature };
        state.receipts.set(request.op_id, receipt);
      }
      if (state.loseResponseOnce) {
        state.loseResponseOnce = false;
        throw new Error("response lost");
      }
      return state.tamper ? state.tamper(receipt) : receipt;
    },
    async syncTombstones() {
      state.tombstoneSyncs += 1;
    },
  };
  return { channel, state };
}

/**
 * A real ledger behind the fake's shape: every record the client returns is captured in `records`
 * so the fake PA can check the receipt tuple against what the ledger really answered.
 */
function adoptLedger(inner: LedgerClient): ReturnType<typeof fakeLedger> {
  const records: LedgerRecord[] = [];
  const keep = (record: LedgerRecord) => {
    if (!records.some((r) => r.seq === record.seq)) records.push(record);
    return record;
  };
  const client: LedgerClient = {
    subject: inner.subject,
    head: () => inner.head(),
    append: async (input) => keep(await inner.append(input)),
    chain: async (since) => (await inner.chain(since)).map(keep),
  };
  const unsupported = () => {
    throw new Error("fault injection belongs to the fake ledger");
  };
  return {
    client,
    records,
    faults: { loseAppendResponse: 0, raceBeforeAppend: 0, unavailable: 0 },
    push: unsupported,
  };
}

/** PA's erase channel: lists pending ops and accepts the exact receipt tuple (also as a replay). */
export function fakePa(ledger: ReturnType<typeof fakeLedger>) {
  const state = {
    pending: [] as { op_id: string; user_id: string; challenge: string }[],
    receipts: [] as Record<string, unknown>[],
    accepted: new Map<string, string>(),
    loseReplyOnce: false,
    refuse: false,
  };
  const request = async (input: Record<string, unknown>) => {
    if (input.action === "erase_pending") return { ok: true, ops: state.pending };
    if (input.action !== "erase_receipt") throw new Error("unexpected");
    state.receipts.push(structuredClone(input));
    const tuple = JSON.stringify(input);
    const entry = ledger.records.find((r) => r.seq === input.seq);
    if (
      state.refuse ||
      !entry ||
      entry.op_id !== input.op_id ||
      entry.log_head_hash !== input.log_head_hash ||
      entry.receipt !== input.receipt ||
      entry.subject !== ledger.client.subject(String(input.user_id))
    )
      throw Object.assign(new Error("refused"), { code: "BRAIN_ERASE_REFUSED" });
    const prior = state.accepted.get(String(input.op_id));
    if (prior && prior !== tuple) throw new Error("tuple differs");
    state.accepted.set(String(input.op_id), tuple);
    if (state.loseReplyOnce) {
      state.loseReplyOnce = false;
      throw new Error("reply lost");
    }
    return { ok: true, user_id: input.user_id, ...(prior ? { replayed: true } : {}) };
  };
  return { state, request };
}

export function eraseHarness(
  cleanup: (fn: () => void) => void,
  options: { keysDir?: string; ledgerClient?: LedgerClient } = {},
) {
  const root = temporaryDirectory("brain-erase-");
  cleanup(() => rmSync(root, { recursive: true, force: true }));
  const certDir = path.join(root, "cert");
  mkdirSync(certDir);
  const { keyPem, certPem } = testCertificate(certDir);
  const ops = new EraseOpStore(path.join(root, "erase-ops"));
  const tombstones = new TombstoneLog(path.join(root, "tombstones.log"));
  const ledger = options.ledgerClient ? adoptLedger(options.ledgerClient) : fakeLedger();
  const escrow = fakeEscrow(keyPem);
  const pa = fakePa(ledger);
  const keys = new FileKeyStore({
    dir: options.keysDir ?? path.join(root, "user-keys"),
    allowCreate: true,
    isErased: (user) =>
      tombstones.has(user) || ops.completedUsers().has(user) || ops.isErasing(user),
  });
  const fenceLog: string[] = [];
  const fence = async (user: string): Promise<FenceResult> => {
    fenceLog.push(user);
    return {
      aborted_jobs: [{ job_id: opId(500), attempt: 1 }],
    };
  };
  let checkpoint: ((point: string) => void) | undefined;
  const runner = new EraseRunner({
    ops,
    keys,
    tombstones,
    ledger: ledger.client,
    escrow: escrow.channel,
    certificatePem: certPem,
    fence,
    request: pa.request,
    now: () => new Date("2026-10-21T00:00:00.000Z"),
    checkpoint: (point) => checkpoint?.(point),
  });
  keys.current(A);
  keys.current(B);
  const request = (user: string, n: number) =>
    pa.state.pending.push({ op_id: opId(n), user_id: user, challenge: opId(n + 1000) });
  return {
    root,
    ops,
    keys,
    tombstones,
    ledger,
    escrow,
    pa,
    runner,
    fenceLog,
    certPem,
    keyPem,
    request,
    setCheckpoint: (fn: ((point: string) => void) | undefined) => {
      checkpoint = fn;
    },
  };
}
