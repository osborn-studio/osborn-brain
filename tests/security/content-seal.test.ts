import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  ContentSeal,
  isSealedFile,
  isSealedValue,
  type KeyProvider,
  SealError,
  userOfSourceKey,
} from "../../src/security/content-seal.ts";
import { FileKeyStore, shredFile } from "../../src/security/key-store.ts";
import { acquireOperationLock, OperationLocked } from "../../src/security/ops-lock.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});
const tmp = () => {
  const root = temporaryDirectory("brain-seal-");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
const memoryKeys = (): KeyProvider & { erase(user: string): void } => {
  const keys = new Map<string, Buffer>();
  return {
    get: (user, version) => keys.get(`${user}/${version}`) ?? null,
    current(user) {
      if (!keys.has(`${user}/1`)) keys.set(`${user}/1`, randomBytes(32));
      return { version: 1, key: keys.get(`${user}/1`) as Buffer };
    },
    erase: (user) => keys.delete(`${user}/1`),
  };
};

test("a sealed value is valid JSON, decrypts only in its own table, row and user context", () => {
  const seal = new ContentSeal(memoryKeys());
  const sealed = seal.seal({ table: "receipts.output", row_id: "r1" }, A, "secret article 😀");
  expect(isSealedValue(sealed)).toBe(true);
  expect(() => JSON.parse(sealed)).not.toThrow();
  expect(sealed).not.toContain("secret");
  expect(seal.open({ table: "receipts.output", row_id: "r1" }, sealed)).toBe("secret article 😀");
  expect(ContentSeal.ownerOf(sealed)).toEqual({ user_id: A, key_version: 1 });
  // AAD binds table, row id, user and key version.
  for (const wrong of [
    { table: "receipts.raw_receipt", row_id: "r1" },
    { table: "receipts.output", row_id: "r2" },
  ])
    expect(() => seal.open(wrong, sealed)).toThrow("seal_invalid");
  const moved = JSON.parse(sealed);
  expect(() =>
    seal.open({ table: "receipts.output", row_id: "r1" }, JSON.stringify({ ...moved, user_id: B })),
  ).toThrow(SealError);
  expect(() =>
    seal.open(
      { table: "receipts.output", row_id: "r1" },
      JSON.stringify({ ...moved, key_version: 2 }),
    ),
  ).toThrow("seal_key_unavailable");
  const flipped = Buffer.from(moved.ct, "base64");
  flipped[0] = (flipped[0] ?? 0) ^ 1;
  expect(() =>
    seal.open(
      { table: "receipts.output", row_id: "r1" },
      JSON.stringify({ ...moved, ct: flipped.toString("base64") }),
    ),
  ).toThrow("seal_invalid");
});

test("every record has a fresh nonce and plaintext is never detected as sealed", () => {
  const seal = new ContentSeal(memoryKeys());
  const context = { table: "t", row_id: "r" };
  const one = seal.seal(context, A, "same");
  const two = seal.seal(context, A, "same");
  expect(one).not.toBe(two);
  expect(isSealedValue("plain text")).toBe(false);
  expect(isSealedValue('{"v":1,"alg":"A256GCM"}')).toBe(false);
  expect(isSealedValue(null)).toBe(false);
  expect(() => seal.open(context, "plain")).toThrow("seal_invalid");
});

test("files carry the context in their header and refuse another path, user or truncation", () => {
  const seal = new ContentSeal(memoryKeys());
  const context = { table: "file:snapshot_raw", row_id: "a".repeat(64) };
  const bytes = seal.sealFile(context, A, Buffer.from("raw article bytes"));
  expect(isSealedFile(bytes)).toBe(true);
  expect(bytes.includes(Buffer.from("raw article"))).toBe(false);
  expect(seal.openFile(context, bytes).toString()).toBe("raw article bytes");
  expect(() => seal.openFile({ ...context, row_id: "b".repeat(64) }, bytes)).toThrow(
    "seal_context_mismatch",
  );
  expect(() => seal.openFile(context, bytes.subarray(0, bytes.length - 1))).toThrow("seal_invalid");
  expect(() => seal.openFile(context, Buffer.from("plain"))).toThrow("seal_context_mismatch");
  expect(ContentSeal.ownerOf(bytes)).toEqual({ user_id: A, key_version: 1 });
});

test("destroying a user's key makes only that user's records unreadable", () => {
  const keys = memoryKeys();
  const seal = new ContentSeal(keys);
  const context = { table: "t", row_id: "r" };
  const a = seal.seal(context, A, "alpha");
  const b = seal.seal(context, B, "beta");
  keys.erase(A);
  expect(() => seal.open(context, a)).toThrow("seal_key_unavailable");
  expect(seal.open(context, b)).toBe("beta");
});

test("only pa-machine source keys name a sealed user", () => {
  expect(userOfSourceKey(`pa-machine:${A}:item:rev`)).toBe(A);
  for (const key of ["local:x", `pa:${A}:x`, "pa-machine:not-a-uuid:x", `ima:${A}`])
    expect(userOfSourceKey(key)).toBeNull();
});

test("file key store: 0600 keys, versions, escrow before use, destruction and no key for an erased user", () => {
  const root = tmp();
  const escrowed: [string, number, number][] = [];
  const erased = new Set<string>();
  const store = new FileKeyStore({
    dir: path.join(root, "user-keys"),
    allowCreate: true,
    escrow: (user, version, key) => {
      escrowed.push([user, version, key.length]);
    },
    isErased: (user) => erased.has(user),
  });
  expect(statSync(store.dir).mode & 0o777).toBe(0o700);
  const first = store.current(A);
  expect(first?.version).toBe(1);
  expect(escrowed).toEqual([[A, 1, 32]]);
  const file = path.join(store.dir, A, "1.key");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(store.current(A)?.version).toBe(1);
  expect(store.create(A).version).toBe(2);
  expect(store.versions(A)).toEqual([1, 2]);
  expect(store.current(A)?.version).toBe(2);
  expect(store.get(A, 1)?.equals(first?.key ?? Buffer.alloc(0))).toBe(true);
  expect(store.get(B, 1)).toBeNull();
  // A reader without create permission never invents a key.
  expect(new FileKeyStore({ dir: store.dir }).current(B)).toBeNull();
  const log = readFileSync(path.join(store.dir, "ops.log"), "utf8");
  expect(log).toContain('"op":"create"');
  expect(log).not.toContain(first?.key.toString("hex") ?? "never");
  expect(store.destroyUser(A)).toEqual([1, 2]);
  expect(existsSync(path.join(store.dir, A))).toBe(false);
  expect(store.get(A, 1)).toBeNull();
  erased.add(A);
  expect(store.current(A)).toBeNull();
  expect(() => store.create(A)).toThrow("seal_user_erased");
  expect(() => store.importKey(A, 1, randomBytes(32))).toThrow("seal_user_erased");
  // Another user is unaffected, and escrow failure prevents key use.
  expect(store.current(B)?.version).toBe(1);
  const failing = new FileKeyStore({
    dir: path.join(root, "k2"),
    allowCreate: true,
    escrow: () => {
      throw new SealError("seal_key_unavailable");
    },
  });
  expect(() => failing.current(A)).toThrow("seal_key_unavailable");
  expect(failing.exists(A)).toBe(false);
});

test("shredding overwrites before unlinking", () => {
  const root = tmp();
  const file = path.join(root, "k");
  writeFileSync(file, randomBytes(64));
  shredFile(file);
  expect(existsSync(file)).toBe(false);
  expect(() => shredFile(file)).not.toThrow();
});

test("the operation lock excludes a second holder and replaces a dead holder's lock", () => {
  const root = tmp();
  const file = path.join(root, "keys", ".ops.lock");
  const lock = acquireOperationLock(file);
  expect(() => acquireOperationLock(file)).toThrow(OperationLocked);
  lock.release();
  expect(existsSync(file)).toBe(false);
  writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 99991, at: 0 }), { flag: "w" });
  const taken = acquireOperationLock(file);
  expect(JSON.parse(readFileSync(file, "utf8")).pid).toBe(process.pid);
  taken.release();
  // A holder that died before writing its pid: fresh files may still be filled in, old ones are stale.
  writeFileSync(file, "");
  expect(() => acquireOperationLock(file)).toThrow("key_operation_in_progress");
  const old = new Date(Date.now() - 60_000);
  utimesSync(file, old, old);
  const recovered = acquireOperationLock(file);
  expect(JSON.parse(readFileSync(file, "utf8")).pid).toBe(process.pid);
  recovered.release();
});

test("destroying a user also destroys the host's encrypted escrow copies", () => {
  const root = tmp();
  const escrowDir = path.join(root, "escrow");
  const store = new FileKeyStore({
    dir: path.join(root, "user-keys"),
    allowCreate: true,
    escrowDir,
    escrow: (user, version, key) => {
      mkdirSync(path.join(escrowDir, user), { recursive: true });
      writeFileSync(path.join(escrowDir, user, `${version}.key.cms`), key);
    },
  });
  store.current(A);
  store.current(B);
  expect(existsSync(path.join(escrowDir, A, "1.key.cms"))).toBe(true);
  store.destroyUser(A);
  expect(existsSync(path.join(escrowDir, A))).toBe(false);
  expect(existsSync(path.join(escrowDir, B, "1.key.cms"))).toBe(true);
});

test("a key destroyed by another process is not served from this process's cache", () => {
  const root = tmp();
  const dir = path.join(root, "user-keys");
  const serving = new FileKeyStore({ dir, allowCreate: true });
  const operator = new FileKeyStore({ dir });
  expect(serving.current(A)).not.toBeNull();
  expect(serving.get(A, 1)).not.toBeNull(); // cached
  operator.destroyUser(A);
  expect(serving.get(A, 1)).toBeNull();
});

test("erasure eligibility is re-checked inside the key-operation lock (import and create cannot resurrect a key)", () => {
  const root = tmp();
  let calls = 0;
  // The first check (outside the lock) passes; by the time the lock is held the erase has finished.
  const store = new FileKeyStore({
    dir: path.join(root, "user-keys"),
    allowCreate: true,
    isErased: () => ++calls > 1,
  });
  expect(() => store.importKey(A, 1, randomBytes(32))).toThrow("seal_user_erased");
  expect(store.exists(A)).toBe(false);
  calls = 0;
  expect(() => store.create(A)).toThrow("seal_user_erased");
  expect(store.exists(A)).toBe(false);
});

test("a creation interrupted after the escrow copy was written continues with the next version", () => {
  const root = tmp();
  const escrowDir = path.join(root, "escrow");
  let failHostWrite = true;
  const store = new FileKeyStore({
    dir: path.join(root, "user-keys"),
    allowCreate: true,
    escrowDir,
    escrow: (user, version, key) => {
      mkdirSync(path.join(escrowDir, user), { recursive: true });
      writeFileSync(path.join(escrowDir, user, `${version}.key.cms`), key, { flag: "wx" });
      if (failHostWrite) {
        failHostWrite = false;
        throw new Error("crash before the host key is written");
      }
    },
  });
  expect(() => store.current(A)).toThrow("crash");
  expect(store.versions(A)).toEqual([]);
  expect(store.escrowVersions(A)).toEqual([1]);
  const created = store.current(A);
  expect(created?.version).toBe(2); // version 1 is spent, never replaced
  expect(store.escrowVersions(A)).toEqual([1, 2]);
  store.destroyUser(A);
  expect(existsSync(path.join(escrowDir, A))).toBe(false);
});

test("stale-lock reclamation is serialized: a live reclaimer blocks others and a dead one's mutex expires", () => {
  const root = tmp();
  const file = path.join(root, "keys", ".ops.lock");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 4242, at: 0 })); // dead holder
  // Another process is mid-reclaim (fresh mutex): this one must not touch the lock.
  writeFileSync(`${file}.reclaim`, "");
  expect(() => acquireOperationLock(file)).toThrow("key_operation_in_progress");
  expect(existsSync(file)).toBe(true);
  // That reclaimer died long ago: the mutex itself is stale and is cleared, then the lock is taken.
  const old = new Date(Date.now() - 60_000);
  utimesSync(`${file}.reclaim`, old, old);
  expect(() => acquireOperationLock(file)).toThrow("key_operation_in_progress");
  const lock = acquireOperationLock(file);
  expect(JSON.parse(readFileSync(file, "utf8")).pid).toBe(process.pid);
  lock.release();
  expect(existsSync(`${file}.reclaim`)).toBe(false);
});
