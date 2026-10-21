import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type DestroyReceipt, EraseError, type EraseOp, type EscrowChannel } from "./erase.ts";
import { fsyncDirectory } from "./key-store.ts";

/**
 * The host's side of the Mac escrow channel: a spool directory the Mac pull agent reads through
 * its existing TAT fetcher (`backup_pull.py serve-escrow`). The host writes a request, the Mac
 * destroys its copy of the key and answers with a signed receipt. No Mac credential or inbound
 * connection exists on the host; an unanswered request leaves the erase at step 2 (resumable).
 *   <spool>/ops/<op_id>.json          the erase_op (Mac keeps its own copy)
 *   <spool>/requests/<op_id>.json     destroy request
 *   <spool>/receipts/<op_id>.json     signed receipt written back by the Mac
 *   <spool>/tombstones.log            current local tombstone log for the Mac copy
 */
function atomicWrite(file: string, content: string) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, content, { mode: 0o600 });
  renameSync(temp, file);
  fsyncDirectory(path.dirname(file));
}
export class SpoolEscrow implements EscrowChannel {
  constructor(
    readonly spool: string,
    /** How long a call waits for the Mac before leaving the step pending. */
    readonly waitMs = 0,
    readonly poll: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}
  async registerOp(op: EraseOp) {
    atomicWrite(path.join(this.spool, "ops", `${op.op_id}.json`), JSON.stringify(op));
  }
  /** The Mac writes `acks/<op_id>.json {sha256}` after copying the operation (serve-escrow). */
  async confirmOp(op: EraseOp) {
    const ack = path.join(this.spool, "acks", `${op.op_id}.json`);
    const wanted = createHash("sha256").update(JSON.stringify(op)).digest("hex");
    for (let waited = 0; ; waited += 1000) {
      try {
        if (JSON.parse(readFileSync(ack, "utf8")).sha256 === wanted) return;
      } catch {}
      if (waited >= this.waitMs) throw new EraseError("escrow_pending", 1);
      await this.poll(1000);
    }
  }
  async destroyUserKey(request: Pick<EraseOp, "op_id" | "user" | "key_version" | "challenge">) {
    const receipt = path.join(this.spool, "receipts", `${request.op_id}.json`);
    const requestFile = path.join(this.spool, "requests", `${request.op_id}.json`);
    if (!existsSync(requestFile)) atomicWrite(requestFile, JSON.stringify(request));
    for (let waited = 0; ; waited += 1000) {
      if (existsSync(receipt)) return JSON.parse(readFileSync(receipt, "utf8")) as DestroyReceipt;
      if (waited >= this.waitMs) throw new EraseError("escrow_pending", 2);
      await this.poll(1000);
    }
  }
  async syncTombstones(content: string) {
    atomicWrite(path.join(this.spool, "tombstones.log"), content);
  }
}
