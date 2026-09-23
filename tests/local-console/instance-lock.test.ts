import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import {
  acquireInstanceLock,
  currentIdentity,
  processLiveness,
} from "../../src/local-console/instance-lock.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function root() {
  const value = temporaryDirectory("brain-instance-");
  roots.push(value);
  return value;
}
const identity = {
  version: 1 as const,
  pid: 123456,
  uid: process.getuid?.() ?? -1,
  started: "Sun Sep  6 00:00:00 2026",
};
test("live and ambiguous instance conflicts fail closed; owned release permits acquisition", () => {
  const dir = root();
  const lock = acquireInstanceLock(dir, identity, () => true);
  for (const alive of [true, "unknown"] as const)
    expect(() => acquireInstanceLock(dir, identity, () => alive)).toThrow("instance_");
  expect(lock.release()).toBe(true);
  expect(acquireInstanceLock(dir, identity, () => true).release()).toBe(true);
});
test("positively dead owner can be reclaimed; replaced token cannot be released by old owner", () => {
  const dir = root();
  const old = acquireInstanceLock(dir, identity, () => true);
  const next = acquireInstanceLock(dir, { ...identity, pid: 123457 }, () => false);
  expect(old.release()).toBe(false);
  expect(next.release()).toBe(true);
});
test("tampered, incomplete and symlink locks are preserved", () => {
  const dir = root();
  const lock = acquireInstanceLock(dir, identity, () => true);
  const owner = `${dir}/.instance-lock/owner.json`;
  const data = JSON.parse(readFileSync(owner, "utf8"));
  writeFileSync(owner, JSON.stringify({ ...data, token: "a".repeat(64) }));
  expect(lock.release()).toBe(false);
  rmSync(`${dir}/.instance-lock`, { recursive: true });
  mkdirSync(`${dir}/.instance-lock`, { mode: 0o700 });
  expect(() => acquireInstanceLock(dir, identity, () => false)).toThrow("instance_");
  rmSync(`${dir}/.instance-lock`, { recursive: true });
  symlinkSync(dir, `${dir}/.instance-lock`);
  expect(() => acquireInstanceLock(dir, identity, () => false)).toThrow("instance_");
});
test("PID reuse is dead, matching start is live, malformed ps and permission errors are unknown", () => {
  const probe = (started: string) => ({ pid: identity.pid, uid: identity.uid, started });
  expect(processLiveness(identity, () => probe(identity.started))).toBe(true);
  expect(processLiveness(identity, () => probe("Mon Sep  7 00:00:00 2026"))).toBe(false);
  expect(processLiveness(identity, () => "dead")).toBe(false);
  expect(processLiveness(identity, () => "unknown")).toBe("unknown");
});

test("another process owns the lock independently of any HTTP socket", async () => {
  const dir = root();
  const module = new URL("../../src/local-console/instance-lock.ts", import.meta.url).pathname;
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `import { acquireInstanceLock } from ${JSON.stringify(module)}; const lock = acquireInstanceLock(process.argv[1], { version: 1, pid: process.pid, uid: process.getuid(), started: "Sun Sep  6 00:00:00 2026" }); console.log("locked"); setInterval(() => {}, 1000);`,
      dir,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  try {
    const first = await child.stdout.getReader().read();
    expect(Buffer.from(first.value ?? []).toString()).toBe("locked\n");
    expect(() =>
      acquireInstanceLock(dir, identity, (owner) => {
        expect(owner.pid).toBe(child.pid);
        return true;
      }),
    ).toThrow("instance_active");
  } finally {
    child.kill();
    await child.exited;
  }
  const { probeProcess } = await import("../../src/local-console/instance-lock.ts");
  expect(probeProcess(child.pid)).toBe("dead");
  expect(acquireInstanceLock(dir, identity).release()).toBe(true);
});
test("non-normal runtime root and replaced owner inode are never accepted for release", () => {
  const dir = root();
  expect(() => acquireInstanceLock(`${dir}/`, identity)).toThrow("unsafe_path");
  const lock = acquireInstanceLock(dir, identity);
  const file = `${dir}/.instance-lock/owner.json`;
  const original = readFileSync(file);
  renameSync(file, `${dir}/old-owner`);
  writeFileSync(file, original, { mode: 0o600 });
  expect(lock.release()).toBe(false);
  expect(readFileSync(file)).toEqual(original);
});

test("malformed or failed process observations cannot authorize stale lock reclamation", () => {
  const dir = root();
  const lock = acquireInstanceLock(dir, identity);
  const file = `${dir}/.instance-lock/owner.json`;
  const original = readFileSync(file);
  for (const observation of [
    { pid: identity.pid, uid: identity.uid, started: "" },
    { pid: identity.pid + 1, uid: identity.uid, started: identity.started },
    { pid: identity.pid, uid: -1, started: identity.started },
  ]) {
    expect(processLiveness(identity, () => observation)).toBe("unknown");
    expect(() =>
      acquireInstanceLock(dir, identity, (owner) => processLiveness(owner, () => observation)),
    ).toThrow("instance_liveness_unknown");
    expect(readFileSync(file)).toEqual(original);
  }
  expect(
    processLiveness(identity, () => {
      throw new Error("unavailable");
    }),
  ).toBe("unknown");
  expect(() => currentIdentity(() => ({ ...identity, pid: process.pid + 1 }))).toThrow(
    "instance_liveness_unknown",
  );
  expect(lock.release()).toBe(true);
});
