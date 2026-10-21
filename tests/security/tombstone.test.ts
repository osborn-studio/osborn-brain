import { afterEach, expect, test } from "bun:test";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  BRAIN_NAMESPACE,
  type LedgerRecord,
  ledgerHash,
  subjectOf,
  verifyWatermark,
} from "../../src/security/ledger-client.ts";
import {
  canonicalJson,
  GENESIS,
  localHash,
  TombstoneLog,
} from "../../src/security/tombstone-log.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const op = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});
const log = () => {
  const root = temporaryDirectory("brain-tombstone-");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return new TombstoneLog(path.join(root, "tombstones.log"));
};

test("canonical JSON and the local hash have a pinned test vector", () => {
  expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: "é" } })).toBe(
    '{"a":{"c":"é","d":[2,{"y":2,"z":1}]},"b":1}',
  );
  const hash = localHash({
    op_id: op(1),
    user: A,
    key_version: 2,
    at: "2026-10-21T00:00:00.000Z",
    prev_local_hash: GENESIS,
  });
  expect(hash).toMatch(/^[a-f0-9]{64}$/);
  // Independent computation of the same bytes.
  const expected = new Bun.CryptoHasher("sha256")
    .update(
      `{"at":"2026-10-21T00:00:00.000Z","key_version":2,"op_id":"${op(1)}","prev_local_hash":"${GENESIS}","user":"${A}"}`,
    )
    .digest("hex");
  expect(hash).toBe(expected);
});

test("two consecutive erasures form a continuous chain; confirmations never enter the hash", () => {
  const l = log();
  const one = l.append({ op_id: op(1), user: A, key_version: 1, at: "2026-10-21T00:00:00.000Z" });
  const two = l.append({ op_id: op(2), user: B, key_version: 3, at: "2026-10-21T00:01:00.000Z" });
  expect(one.prev_local_hash).toBe(GENESIS);
  expect(two.prev_local_hash).toBe(one.local_hash);
  l.confirm(op(1), 7, "h".repeat(64));
  l.confirm(op(2), 9, "i".repeat(64));
  const { entries, confirmations } = l.read();
  expect(entries.map((e) => e.op_id)).toEqual([op(1), op(2)]);
  expect(confirmations.get(op(2))).toEqual({
    confirm_for: op(2),
    seq: 9,
    ledger_hash: "i".repeat(64),
  });
  expect(l.head()).toBe(two.local_hash);
  expect(l.users()).toEqual(new Set([A, B]));
  expect(l.has(C)).toBe(false);
});

test("appends and confirmations are idempotent; conflicting content is refused", () => {
  const l = log();
  const input = { op_id: op(1), user: A, key_version: 1, at: "2026-10-21T00:00:00.000Z" };
  const first = l.append(input);
  expect(l.append(input)).toEqual(first);
  expect(() => l.append({ ...input, key_version: 2 })).toThrow("tombstone_conflict");
  l.confirm(op(1), 7, "h".repeat(64));
  const before = l.contents();
  l.confirm(op(1), 7, "h".repeat(64));
  expect(l.contents()).toBe(before);
  expect(() => l.confirm(op(1), 8, "h".repeat(64))).toThrow("tombstone_conflict");
  expect(() => l.confirm(op(9), 1, "h".repeat(64))).toThrow("tombstone_confirm_unknown");
});

test("a tampered, reordered or truncated-in-the-middle chain is detected", () => {
  const l = log();
  l.append({ op_id: op(1), user: A, key_version: 1, at: "2026-10-21T00:00:00.000Z" });
  l.append({ op_id: op(2), user: B, key_version: 1, at: "2026-10-21T00:01:00.000Z" });
  const text = readFileSync(l.file, "utf8");
  const lines = text.trim().split("\n");
  writeFileSync(l.file, `${lines[0]?.replace(A, C)}\n${lines[1]}\n`);
  expect(() => l.read()).toThrow("tombstone_chain_broken");
  writeFileSync(l.file, `${lines[1]}\n${lines[0]}\n`);
  expect(() => l.read()).toThrow("tombstone_chain_broken");
  writeFileSync(l.file, `${lines[1]}\n`);
  expect(() => l.read()).toThrow("tombstone_chain_broken");
  writeFileSync(l.file, text);
  appendFileSync(l.file, "garbage\n");
  expect(() => l.read()).toThrow("tombstone_chain_broken");
});

// ---- watermark ---------------------------------------------------------------------------

const subject = (user: string) => subjectOf("k".repeat(40), user);
function ledgerFor(l: TombstoneLog, extra: { pa?: number } = {}): LedgerRecord[] {
  const records: LedgerRecord[] = [];
  let prev = "p".repeat(64);
  let seq = 0;
  const push = (namespace: string, op_id: string, user: string, log_head_hash: string) => {
    seq += 1;
    const base = {
      seq,
      namespace,
      op_id,
      subject: subject(user),
      prev_head_hash: prev,
      log_head_hash,
      created_at: "2026-10-21T00:00:00.123456Z",
    };
    const hash = ledgerHash(base);
    records.push({ ...base, hash, receipt: `receipt-${seq}` });
    prev = hash;
  };
  if (extra.pa) push("pa", op(900), C, "z".repeat(64));
  for (const entry of l.read().entries)
    push(BRAIN_NAMESPACE, entry.op_id, entry.user, entry.local_hash);
  return records;
}
function confirmed(l: TombstoneLog, ledger: LedgerRecord[]) {
  for (const record of ledger)
    if (record.namespace === BRAIN_NAMESPACE) l.confirm(record.op_id, record.seq, record.hash);
}
const check = (l: TombstoneLog, ledger: LedgerRecord[], keyUsers: string[] = []) =>
  verifyWatermark({ log: l, ledger, keyUsers, subject });

test("watermark: consistent local log and ledger pass, with PA entries interleaved", () => {
  const l = log();
  l.append({ op_id: op(1), user: A, key_version: 1, at: "t1" });
  const mid = ledgerFor(l, { pa: 1 });
  l.append({ op_id: op(2), user: B, key_version: 1, at: "t2" });
  const ledger = ledgerFor(l, { pa: 1 });
  expect(mid.length).toBeLessThan(ledger.length);
  confirmed(l, ledger);
  expect(check(l, ledger, [C])).toEqual({ local_entries: 2, ledger_entries: 2 });
  expect(check(log(), [], [A])).toEqual({ local_entries: 0, ledger_entries: 0 });
});

test("watermark: an older local log (restored host) is refused", () => {
  const l = log();
  l.append({ op_id: op(1), user: A, key_version: 1, at: "t1" });
  const ledger1 = ledgerFor(l);
  confirmed(l, ledger1);
  l.append({ op_id: op(2), user: B, key_version: 1, at: "t2" });
  const ledger2 = ledgerFor(l);
  const older = log();
  older.append({ op_id: op(1), user: A, key_version: 1, at: "t1" });
  confirmed(older, ledger1);
  expect(() => check(older, ledger2)).toThrow("watermark_local_behind");
});

test("watermark: a ledger that lost a confirmed entry, a broken chain or unequal heads are refused", () => {
  const l = log();
  l.append({ op_id: op(1), user: A, key_version: 1, at: "t1" });
  l.append({ op_id: op(2), user: B, key_version: 1, at: "t2" });
  const ledger = ledgerFor(l);
  confirmed(l, ledger);
  expect(() => check(l, ledger.slice(0, 1))).toThrow("watermark_ledger_missing");
  const rehash = (r: LedgerRecord) => ({ ...r, hash: ledgerHash(r) });
  const broken = ledger.map((r, i) =>
    i === 1 ? rehash({ ...r, prev_head_hash: "x".repeat(64) }) : r,
  );
  expect(() => check(l, broken)).toThrow("watermark_chain_broken");
  const forged = ledger.map((r, i) =>
    i === 1 ? rehash({ ...r, log_head_hash: "y".repeat(64) }) : r,
  );
  // A record edited without recomputing the chain hash is itself a broken chain.
  expect(() =>
    check(
      l,
      ledger.map((r, i) => (i === 1 ? { ...r, subject: "z".repeat(64) } : r)),
    ),
  ).toThrow("watermark_chain_broken");
  expect(() => check(l, forged)).toThrow("watermark_local_behind");
  // An in-flight (unconfirmed) local entry is tolerated; the heads are compared on confirmed ones.
  const inflight = log();
  inflight.append({ op_id: op(1), user: A, key_version: 1, at: "t1" });
  const first = ledgerFor(inflight);
  confirmed(inflight, first);
  inflight.append({ op_id: op(5), user: B, key_version: 1, at: "t5" });
  expect(check(inflight, first)).toMatchObject({ local_entries: 2, ledger_entries: 1 });
});

test("watermark: an erased user with a key on this host is refused", () => {
  const l = log();
  l.append({ op_id: op(1), user: A, key_version: 1, at: "t1" });
  const ledger = ledgerFor(l);
  confirmed(l, ledger);
  expect(() => check(l, ledger, [B, A])).toThrow("watermark_erased_user_has_key");
  // A user erased in the ledger only (local log lacks it) is caught by the other check first.
  expect(() => check(log(), ledger, [A])).toThrow("watermark_local_behind");
});
