import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MachineJournal, MachineWorker } from "../../src/cloud-machine/worker.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import {
  fenceSocketPath,
  fenceViaSocket,
  offlineAbortedJobs,
  purgeStoppedWorkspaces,
  startFenceServer,
} from "../../src/security/fence.ts";
import { runStartupChecks, StartupError } from "../../src/security/startup-guard.ts";
import { A, B, eraseHarness, opId } from "../fixtures/erase-harness.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});
const later = (fn: () => void) => cleanups.push(fn);
function workerFixture() {
  const root = temporaryDirectory("brain-fence-");
  later(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "sources"));
  const database = path.join(root, "brain.sqlite");
  const store = new LocalConsoleStore({ path: database, snapshots: path.join(root, "sources") });
  later(() => store.close());
  store.setPaused(false);
  const worker = new MachineWorker({
    owners: [
      { user: A, maxJobs: 3 },
      { user: B, maxJobs: 3 },
    ],
    store,
    request: async () => ({ ok: true, job: null }),
    process: async () => {},
  });
  const journal = new MachineJournal(store);
  const stateFor = (user: string, n: number, phase: "running" | "published" = "running") => {
    journal.transition(null, {
      id: opId(100 + n),
      phase,
      job_id: opId(200 + n),
      user,
      attempt: 1,
    });
  };
  return { root, database, store, worker, journal, stateFor };
}

test("the fence socket stops one tenant and lists its aborted tasks over a 0600 local socket", async () => {
  const f = workerFixture();
  f.stateFor(A, 1);
  const socketRoot = mkdtempSync(path.join(tmpdir(), "bf-"));
  later(() => rmSync(socketRoot, { recursive: true, force: true }));
  const socket = path.join(socketRoot, "fence.sock");
  const forgotten: string[] = [];
  const server = startFenceServer(socket, f.worker, (user) => forgotten.push(user));
  later(() => server.stop());
  const result = await fenceViaSocket(socket, A);
  expect(result).toEqual({ aborted_jobs: [{ job_id: opId(201), attempt: 1 }] });
  expect(f.worker.fenced(A)).toBe(true);
  expect(forgotten).toEqual([A]); // key cache evicted after the drain
  expect(f.worker.fenced(B)).toBe(false);
  expect(f.worker.claimsStopped(A)).toBe(true);
  expect(f.worker.claimsStopped(B)).toBe(false);
  // Fencing again is idempotent (the task is already held).
  expect((await fenceViaSocket(socket, A))?.aborted_jobs).toHaveLength(1);
  // Unknown tenants and malformed requests are refused.
  await expect(fenceViaSocket(socket, "cccccccc-cccc-4ccc-8ccc-cccccccccccc")).rejects.toThrow();
  // Without a service there is no socket: step 0 then falls back to the stopped ledger.
  expect(await fenceViaSocket(path.join(socketRoot, "missing.sock"), A)).toBeNull();
  expect(fenceSocketPath("/var/lib/osborn-brain/state")).toBe(
    "/var/lib/osborn-brain/control/fence.sock",
  );
});

test("offline fence reads the aborted tasks and their paid calls from the stopped ledger", () => {
  const f = workerFixture();
  f.stateFor(B, 2, "published");
  f.stateFor(A, 1);
  f.store.appendBridgeRecord("machine_budget_job", `${opId(201)}:1`, {
    budget: "a",
    job_id: opId(201),
    attempt: 1,
    calls: [{ key: "k", input_tokens: 4, output_tokens: 5, cost_micro_cny: 70 }],
  });
  f.store.setPaused(true);
  const { aborted_jobs } = offlineAbortedJobs(
    f.database,
    path.join(f.root, "sources"),
    A,
    "basis-1",
    A,
  );
  expect(aborted_jobs).toHaveLength(1);
  expect(aborted_jobs[0]).toMatchObject({
    job_id: opId(201),
    attempt: 1,
    usage: {
      calls: [{ input_tokens: 4, output_tokens: 5, cost_micro_cny: 70 }],
      total_micro_cny: 70,
      basis_version: "basis-1",
    },
  });
  expect(aborted_jobs[0]?.usage_digest).toMatch(/^[a-f0-9]{64}$/);
});

const startup = (h: ReturnType<typeof eraseHarness>, extra: object = {}) => ({
  ops: h.ops,
  keys: h.keys,
  tombstones: h.tombstones,
  ledger: h.ledger.client,
  restoreSessionFile: path.join(h.root, "restore-session.json"),
  owners: [A, B],
  hasData: () => true,
  ...extra,
});

test("startup: an ordinary restart needs no ledger and keeps unfinished erases fenced", async () => {
  const h = eraseHarness((fn) => cleanups.push(fn));
  h.request(A, 1);
  h.setCheckpoint((p) => {
    if (p === "after_1") throw new Error("crash");
  });
  await expect(h.runner.erase(A)).rejects.toThrow("crash");
  // No key, no tombstone, an unfinished op: the normal "recovering" state, not an anomaly.
  const result = await runStartupChecks({ ...startup(h), ledger: undefined });
  expect(result.fenced).toEqual([A]);
  expect(result.pending.map((o) => o.op_id)).toEqual([opId(1)]);
  expect(result.watermark).toBeNull();
});

test("startup: an unexplained missing key refuses to start, an explained one does not", async () => {
  const h = eraseHarness((fn) => cleanups.push(fn));
  h.keys.destroyUser(B); // lost without a tombstone or erase op
  await expect(runStartupChecks(startup(h))).rejects.toThrow(StartupError);
  await expect(runStartupChecks(startup(h))).rejects.toMatchObject({
    code: "user_key_missing",
    detail: B,
  });
  expect((await runStartupChecks(startup(h, { hasData: (u: string) => u !== B }))).fenced).toEqual(
    [],
  );
  h.request(B, 2);
  // Never created user (no data) is fine as well.
  const fresh = eraseHarness((fn) => cleanups.push(fn));
  expect(
    (await runStartupChecks(startup(fresh, { owners: [A], hasData: () => false }))).fenced,
  ).toEqual([]);
});

test("startup after a restore: the watermark must hold, then the session file is removed", async () => {
  const h = eraseHarness((fn) => cleanups.push(fn));
  h.request(A, 1);
  await h.runner.erase(A);
  const session = path.join(h.root, "restore-session.json");
  writeFileSync(
    session,
    JSON.stringify({ restored_at: "2026-10-21T00:00:00Z", backup_id: "backup-x" }),
  );
  const ok = await runStartupChecks(startup(h, { owners: [B] }));
  expect(ok.watermark).toEqual({ local_entries: 1, ledger_entries: 1 });
  expect(await Bun.file(session).exists()).toBe(false);
  // A normal restart later does not need the ledger at all.
  expect(
    (await runStartupChecks({ ...startup(h, { owners: [B] }), ledger: undefined })).watermark,
  ).toBeNull();
});

test("startup after a restore: an older tombstone log, an unreachable ledger or a missing ledger refuse", async () => {
  const h = eraseHarness((fn) => cleanups.push(fn));
  h.request(A, 1);
  await h.runner.erase(A);
  const session = path.join(h.root, "restore-session.json");
  const write = () =>
    writeFileSync(
      session,
      JSON.stringify({ restored_at: "2026-10-21T00:00:00Z", backup_id: "backup-x" }),
    );
  write();
  // Restore of an older host: local log empty while the ledger remembers the erase.
  const older = eraseHarness((fn) => cleanups.push(fn));
  older.ledger.records.push(...h.ledger.records);
  writeFileSync(
    path.join(older.root, "restore-session.json"),
    JSON.stringify({ restored_at: "t", backup_id: "b" }),
  );
  await expect(runStartupChecks(startup(older, { owners: [B] }))).rejects.toMatchObject({
    code: "restore_watermark_failed",
    detail: "watermark_local_behind",
  });
  expect(await Bun.file(path.join(older.root, "restore-session.json")).exists()).toBe(true);
  const unreachable = {
    ...h.ledger.client,
    chain: async () => {
      throw new Error("down");
    },
  };
  await expect(
    runStartupChecks(startup(h, { ledger: unreachable, owners: [B] })),
  ).rejects.toMatchObject({
    code: "restore_ledger_unavailable",
  });
  await expect(
    runStartupChecks(startup(h, { ledger: undefined, owners: [B] })),
  ).rejects.toMatchObject({
    code: "restore_watermark_required",
  });
  expect(await Bun.file(session).exists()).toBe(true);
});

test("startup in the sandbox consumes the operator's watermark proof once, and only for this restore and log", async () => {
  const h = eraseHarness((fn) => cleanups.push(fn));
  h.request(A, 1);
  await h.runner.erase(A);
  const session = path.join(h.root, "restore-session.json");
  const proof = path.join(h.root, "watermark-proof.json");
  const open = (backup = "backup-x") =>
    writeFileSync(
      session,
      JSON.stringify({ restored_at: "2026-10-21T00:00:00Z", backup_id: backup }),
    );
  const ctx = (extra: object = {}) => ({
    ...startup(h, { owners: [B] }),
    ledger: undefined,
    proofFile: proof,
    ...extra,
  });
  const head = h.tombstones.head();
  open();
  await expect(runStartupChecks(ctx())).rejects.toMatchObject({
    code: "restore_watermark_required",
  });
  writeFileSync(
    proof,
    JSON.stringify({ backup_id: "backup-other", local_head: head, ledger_entries: 1 }),
  );
  await expect(runStartupChecks(ctx())).rejects.toMatchObject({ detail: "watermark_proof_stale" });
  writeFileSync(
    proof,
    JSON.stringify({ backup_id: "backup-x", local_head: "f".repeat(64), ledger_entries: 1 }),
  );
  await expect(runStartupChecks(ctx())).rejects.toMatchObject({ detail: "watermark_proof_stale" });
  // An erased user's key back on the host fails even with a good proof.
  writeFileSync(
    proof,
    JSON.stringify({ backup_id: "backup-x", local_head: head, ledger_entries: 1 }),
  );
  const withKey = { ...ctx(), keys: { users: () => [A], exists: () => true } };
  await expect(runStartupChecks(withKey as never)).rejects.toMatchObject({
    detail: "watermark_erased_user_has_key",
  });
  const ok = await runStartupChecks(ctx());
  expect(ok.watermark).toEqual({ local_entries: 1, ledger_entries: 1 });
  expect(await Bun.file(session).exists()).toBe(false);
  expect(await Bun.file(proof).exists()).toBe(false);
});

test("the offline fence removes plaintext left by a crashed run, the user's sealed intake and nothing else", async () => {
  const f = workerFixture();
  const work = path.join(f.root, "curator-work");
  const provider = path.join(f.root, "provider-work");
  mkdirSync(work);
  mkdirSync(provider);
  const helper = `curator-${"a".repeat(64)}.py`;
  writeFileSync(path.join(work, helper), "frozen helper");
  writeFileSync(path.join(work, `${"b".repeat(64)}.md`), "article text");
  mkdirSync(path.join(work, "curator-sidecars"));
  writeFileSync(path.join(work, "curator-sidecars", "x.curated.json"), "{}");
  writeFileSync(path.join(provider, "scratch"), "x");
  let swept = 0;
  const removed = purgeStoppedWorkspaces(f.root, () => {
    swept += 1;
    return 2;
  });
  expect(swept).toBe(1);
  expect(removed).toBe(2 + 3);
  expect(readdirSync(work)).toEqual([helper]);
  expect(readdirSync(provider)).toEqual([]);
});

test("offline fence attributes pre-owners records to the persisted legacy owner, not the current first owner", () => {
  const f = workerFixture();
  f.store.appendBridgeRecord("cloud_machine_state", opId(150), {
    id: opId(150),
    phase: "running",
    job_id: opId(250),
  });
  f.store.appendBridgeRecord("cloud_machine_legacy_owner", "owner", { user: A });
  f.store.setPaused(true);
  const args = [f.database, path.join(f.root, "sources")] as const;
  expect(offlineAbortedJobs(...args, A, "b", B).aborted_jobs.map((j) => j.job_id)).toEqual([
    opId(250),
  ]);
  expect(offlineAbortedJobs(...args, B, "b", B).aborted_jobs).toEqual([]);
});
