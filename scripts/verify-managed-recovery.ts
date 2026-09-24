import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SQL } from "bun";
import { managedStore } from "../src/deletion-ledger/managed.ts";

const dir = process.env.BRAIN_FIXTURE_DIR;
const port = Number(process.env.BRAIN_FIXTURE_PROMOTED);
if (!dir?.startsWith("/tmp/bdl-") || !port) throw new Error("Use disposable replication harness");
const snapshot = await Bun.file(`${dir}/acknowledged.json`).json();
const opts = {
  hostname: "127.0.0.1",
  port,
  database: "brain_test",
  username: "fixture_admin",
  max: 1,
};
const admin = new SQL(opts);
const replacement = new SQL({ ...opts, port: Number(process.env.BRAIN_FIXTURE_REPLACEMENT) });
const generation = Number(snapshot.generation);
const store = managedStore(() => new SQL({ ...opts, username: "brain_deletion_runtime" }), 4000);
const base = {
  protocol: "brain-deletion-ledger/1",
  action: "latest",
  subject: snapshot.subject,
  namespace_id: snapshot.namespace_id,
  runtime_generation: generation,
};
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    const [r] =
      await admin`SELECT count(*)::int AS n FROM pg_stat_replication WHERE application_name='ledger_replica_2' AND sync_state='sync' AND state='streaming'`;
    if (r.n === 1) {
      ready = true;
      break;
    }
    await Bun.sleep(50);
  }
  assert.ok(ready, "replacement standby synchronized");
  const [history] =
    await admin`SELECT jsonb_agg(to_jsonb(t) ORDER BY subject,epoch)::text AS body FROM deletion_private.tombstone t`;
  assert.equal(history.body, snapshot.history, "all acknowledged history survives promotion");
  await assert.rejects(store(base), /unavailable/);
  await admin`SELECT set_config('brain.ledger_expected_mode','managed_sync',false)`;
  await assert.rejects(
    admin`SELECT deletion_private.call(${JSON.stringify(base)}::text::jsonb)`,
    (e: unknown) => e instanceof Error && e.message.includes("durability unavailable"),
  );
  const script = await Bun.file(
    new URL("../ops/deletion-ledger/recover-managed.sql", import.meta.url),
  ).text();
  const recover = (
    expectedGeneration: number,
    oldPin: string,
    newPin: string,
    error?: string,
    verifyOnly = false,
    injectProofFailure = false,
  ) => {
    const child = Bun.spawnSync(
      [
        "psql",
        "-X",
        "-v",
        "ON_ERROR_STOP=1",
        "-h",
        "127.0.0.1",
        "-p",
        String(port),
        "-U",
        "fixture_admin",
        "-d",
        "brain_test",
        "-v",
        `namespace_id=${snapshot.namespace_id}`,
        "-v",
        `expected_generation=${expectedGeneration}`,
        "-v",
        `expected_standby=${oldPin}`,
        "-v",
        `standby_name=${newPin}`,
        "-v",
        `verify_only=${verifyOnly}`,
      ],
      {
        stdin: Buffer.from(
          `SET ROLE brain_deletion_owner;\n${injectProofFailure ? script.replace("-- POST_COMMIT_PROOF", "RAISE EXCEPTION 'injected proof failure';") : script}`,
        ),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    if (!error) assert.equal(child.exitCode, 0, child.stderr.toString());
    else {
      assert.notEqual(child.exitCode, 0);
      assert.ok(child.stderr.toString().includes(error), child.stderr.toString());
    }
  };
  recover(generation + 99, "ledger_replica", "ledger_replica_2", "recovery CAS mismatch");
  recover(generation, "wrong_previous_pin", "ledger_replica_2", "recovery CAS mismatch");
  recover(generation, "ledger_replica", "not_a_replica", "replacement topology not ready");
  const [unchanged] =
    await admin`SELECT generation,sync_standby_name FROM deletion_private.namespace CROSS JOIN deletion_private.durability`;
  assert.equal(Number(unchanged.generation), generation);
  assert.equal(unchanged.sync_standby_name, "ledger_replica");
  recover(
    generation,
    "ledger_replica",
    "ledger_replica_2",
    "recovery committed locally; standby flush unproven",
    false,
    true,
  );
  const [committed] = await admin`SELECT generation FROM deletion_private.namespace`;
  assert.equal(
    Number(committed.generation),
    generation + 1,
    "proof failure does not imply rollback",
  );
  recover(generation, "ledger_replica", "ledger_replica_2", "recovery CAS mismatch");
  recover(generation, "ledger_replica", "ledger_replica_2", undefined, true);
  recover(generation, "ledger_replica", "ledger_replica_2", undefined, true);
  await assert.rejects(store(base), /unavailable/);
  await assert.rejects(admin`SELECT deletion_private.call(${JSON.stringify(base)}::text::jsonb)`, {
    errno: "55000",
  });
  const newBase = { ...base, runtime_generation: generation + 1 };
  const response = (await store(newBase)) as { epoch: number };
  assert.equal(response.epoch, snapshot.expected_epoch);
  let replicated = false;
  for (let i = 0; i < 100; i++) {
    const [r] =
      await replacement`SELECT generation,sync_standby_name FROM deletion_private.namespace CROSS JOIN deletion_private.durability`;
    if (Number(r.generation) === generation + 1 && r.sync_standby_name === "ledger_replica_2") {
      replicated = true;
      break;
    }
    await Bun.sleep(50);
  }
  assert.ok(replicated, "replacement replays recovered state");
  const [after] =
    await admin`SELECT jsonb_agg(to_jsonb(t) ORDER BY subject,epoch)::text AS body FROM deletion_private.tombstone t`;
  assert.equal(after.body, snapshot.history, "recovery never edits receipt history");
  const operation = randomUUID();
  await store({
    ...newBase,
    action: "advance",
    epoch: snapshot.expected_epoch + 1,
    expected_prev_epoch: snapshot.expected_epoch,
    operation_id: operation,
  });
  let written = false;
  for (let i = 0; i < 100; i++) {
    const [r] =
      await replacement`SELECT count(*)::int AS n FROM deletion_private.tombstone WHERE operation_id=${operation}::uuid`;
    if (r.n === 1) {
      written = true;
      break;
    }
    await Bun.sleep(50);
  }
  assert.ok(written, "new generation writes reach replacement");
  console.log(
    "PASS: controlled primary stop/promote/rebuild, acknowledged history preserved, replacement pin gates requests, atomic generation+pin CAS, pre-commit/replayed recovery rejected, post-commit proof failure retains state, verify-only resumes without increment, stale clients denied. Local fixture, NOT Tencent failover proof.",
  );
} finally {
  await replacement.close({ timeout: 0 });
  await admin.close({ timeout: 0 });
}
