import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { SQL } from "bun";
import { ManagedLedgerDiagnostics } from "../src/deletion-ledger/diagnostics.ts";
import { managedState, managedStore } from "../src/deletion-ledger/managed.ts";
import { postgresStore, verifyStorageConfig } from "../src/deletion-ledger/provider.ts";

const port = Number(process.env.BRAIN_FIXTURE_PRIMARY);
const standbyPort = Number(process.env.BRAIN_FIXTURE_STANDBY);
const dir = process.env.BRAIN_FIXTURE_DIR;
if (!dir?.startsWith("/tmp/bdl-") || !port || !standbyPort)
  throw new Error("Run the disposable Python harness");
const opts = {
  hostname: "127.0.0.1",
  port,
  username: "fixture_admin",
  database: "postgres",
  max: 1,
};
const admin = new SQL(opts);
const replica = new SQL({ ...opts, port: standbyPort });
const name = "brain_test";
let db: SQL | undefined;
try {
  for (let i = 0; i < 100; i++) {
    const [r] =
      await admin`SELECT count(*)::int AS n FROM pg_stat_replication WHERE sync_state='sync'`;
    if (r.n === 1) break;
    await Bun.sleep(50);
  }
  await admin.unsafe(
    `CREATE ROLE brain_deletion_owner NOLOGIN; CREATE ROLE brain_deletion_client NOLOGIN; CREATE ROLE brain_deletion_runtime LOGIN CONNECTION LIMIT 8; GRANT brain_deletion_client TO brain_deletion_runtime; GRANT pg_read_all_stats TO brain_deletion_owner;`,
  );
  await admin.unsafe(`CREATE DATABASE ${name} OWNER brain_deletion_owner`);
  db = new SQL({ ...opts, database: name });
  const functions = await Bun.file(
    new URL("../ops/deletion-ledger/functions.sql", import.meta.url),
  ).text();
  const installSQL = (text: string, args: string[] = [], success = true) => {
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
        name,
        ...args,
      ],
      {
        stdin: Buffer.from(`SET ROLE brain_deletion_owner;\n${text}`),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    if (success) assert.equal(child.exitCode, 0, child.stderr.toString());
    else assert.notEqual(child.exitCode, 0, "unsafe/repeated migration must fail");
  };
  installSQL(
    await Bun.file(
      new URL("../tests/fixtures/deletion-ledger/legacy-schema.sql", import.meta.url),
    ).text(),
  );
  const [n] = await db`SELECT namespace_id,generation FROM deletion_private.namespace`;
  const legacyReceipt = randomUUID();
  await db`INSERT INTO deletion_private.tombstone(subject,epoch,operation_id,receipt) VALUES(${"b".repeat(64)},2,${randomUUID()}::uuid,${legacyReceipt}::uuid)`;
  const upgrade = (
    await Bun.file(new URL("../ops/deletion-ledger/upgrade-durability.sql", import.meta.url)).text()
  ).replace("\\ir functions.sql", () => functions);
  await db`ALTER TABLE deletion_private.namespace ALTER COLUMN retention_days TYPE bigint`;
  installSQL(upgrade, [], false);
  const [absent] = await db`SELECT to_regclass('deletion_private.durability') AS table_id`;
  assert.equal(absent.table_id, null, "rejected upgrade rolls back without partial objects");
  await db`ALTER TABLE deletion_private.namespace ALTER COLUMN retention_days TYPE integer`;
  installSQL(upgrade);
  const [same] = await db`SELECT namespace_id,generation FROM deletion_private.namespace`;
  assert.deepEqual(same, n, "upgrade preserves enrollment");
  const [old] =
    await db`SELECT receipt FROM deletion_private.tombstone WHERE subject=${"b".repeat(64)}`;
  assert.equal(old.receipt, legacyReceipt, "upgrade preserves receipts");
  installSQL(
    await Bun.file(new URL("../ops/deletion-ledger/enroll-managed.sql", import.meta.url)).text(),
    [
      "-v",
      `namespace_id=${n.namespace_id}`,
      "-v",
      `expected_generation=${n.generation}`,
      "-v",
      "standby_name=ledger_replica",
    ],
  );
  installSQL(upgrade, [], false);
  const [grants] =
    await db`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='deletion_private' AND has_function_privilege('brain_deletion_runtime',p.oid,'EXECUTE')`;
  assert.equal(grants.n, 3, "runtime gets only the three enrolled API functions");
  const connect = () => new SQL({ ...opts, username: "brain_deletion_runtime", database: name });
  const diagnostics = new ManagedLedgerDiagnostics();
  const store = managedStore(connect, 4000, diagnostics);
  const base = {
    protocol: "brain-deletion-ledger/1",
    subject: "a".repeat(64),
    namespace_id: n.namespace_id,
    runtime_generation: 1,
  };
  const advance = {
    ...base,
    action: "advance",
    epoch: 2,
    expected_prev_epoch: 1,
    operation_id: randomUUID(),
  };
  const result = await store(advance);
  assert.deepEqual(await store(advance), result);
  assert.equal(((await store({ ...base, action: "latest" })) as { epoch: number }).epoch, 2);
  const gate = connect();
  await assert.rejects(verifyStorageConfig(gate));
  await managedState(gate);
  await assert.rejects(postgresStore(gate)({ ...base, action: "latest" }), { errno: "58000" });
  const guardState = await gate`SELECT deletion_private.storage_state() AS state`;
  assert.equal(guardState[0].state.mode, "managed_sync");
  await assert.rejects(gate`UPDATE deletion_private.durability SET mode='single_primary'`, {
    errno: "42501",
  });
  await gate.close();
  const racing = await Promise.allSettled(
    [1, 2].map(() =>
      store({ ...advance, epoch: 3, expected_prev_epoch: 2, operation_id: randomUUID() }),
    ),
  );
  assert.equal(racing.filter((x) => x.status === "fulfilled").length, 1);
  // Stop WAL receiver while keeping streaming and sync membership: COMMIT must not ack.
  const parent = Number(readFileSync(`${dir}/standby/postmaster.pid`, "utf8").split("\n")[0]);
  const ownedReceiver = (pid: number) =>
    Number(
      Bun.spawnSync(["ps", "-p", String(pid), "-o", "ppid="], { stdout: "pipe" })
        .stdout.toString()
        .trim(),
    ) === parent;
  const pauseReceiver = async () => {
    const [r] = await replica`SELECT pid FROM pg_stat_wal_receiver`;
    assert.ok(
      r?.pid > 0 && ownedReceiver(r.pid),
      "signal only this disposable cluster's WAL receiver",
    );
    process.kill(r.pid, "SIGSTOP");
    return r.pid as number;
  };
  const resumeReceiver = (pid: number) => {
    if (ownedReceiver(pid)) process.kill(pid, "SIGCONT");
  };
  let receiverPid = await pauseReceiver();
  const uncertain = { ...advance, epoch: 4, expected_prev_epoch: 3, operation_id: randomUUID() };
  try {
    await assert.rejects(managedStore(connect, 300, diagnostics)(uncertain));
    const [persisted] =
      await db`SELECT count(*)::int AS n FROM deletion_private.tombstone WHERE operation_id=${uncertain.operation_id}::uuid`;
    // The timeout may happen before or after local COMMIT; neither implies rollback.
    assert.ok(persisted.n === 0 || persisted.n === 1);
    await assert.rejects(managedStore(connect, 300, diagnostics)({ ...base, action: "latest" }));
  } finally {
    resumeReceiver(receiverPid);
  }
  const replayed = await store(uncertain);
  assert.deepEqual(await store(uncertain), replayed);
  // Cancelling SyncRep can report COMMIT success. Post-commit proof must still fail.
  const cancelled = { ...advance, epoch: 5, expected_prev_epoch: 4, operation_id: randomUUID() };
  receiverPid = await pauseReceiver();
  try {
    const pending = assert.rejects(
      managedStore(connect, 1200, diagnostics)(cancelled),
      /unavailable or outcome unknown/,
    );
    let cancelledWait = false;
    for (let i = 0; i < 50; i++) {
      const rows =
        await admin`SELECT pid FROM pg_stat_activity WHERE usename='brain_deletion_runtime' AND wait_event='SyncRep'`;
      if (rows.length) {
        await admin`SELECT pg_cancel_backend(${rows[0].pid})`;
        cancelledWait = true;
        break;
      }
      await Bun.sleep(10);
    }
    assert.ok(cancelledWait, "must actually cancel a replication wait");
    await pending;
    const [local] =
      await db`SELECT count(*)::int AS n FROM deletion_private.tombstone WHERE operation_id=${cancelled.operation_id}::uuid`;
    assert.equal(local.n, 1, "cancelled COMMIT committed locally but no receipt was returned");
  } finally {
    resumeReceiver(receiverPid);
  }
  const cancelledReceipt = await store(cancelled);
  assert.deepEqual(await store(cancelled), cancelledReceipt);
  // Clearing standby names silently releases a waiting COMMIT, without WARNING.
  const drifted = { ...advance, epoch: 6, expected_prev_epoch: 5, operation_id: randomUUID() };
  receiverPid = await pauseReceiver();
  try {
    const pending = assert.rejects(
      managedStore(connect, 1500, diagnostics)(drifted),
      /unavailable or outcome unknown/,
    );
    let waiting = false;
    for (let i = 0; i < 50; i++) {
      const rows =
        await admin`SELECT pid FROM pg_stat_activity WHERE usename='brain_deletion_runtime' AND wait_event='SyncRep'`;
      if (rows.length) {
        waiting = true;
        break;
      }
      await Bun.sleep(10);
    }
    assert.ok(waiting, "must change topology during a real commit wait");
    appendFileSync(`${dir}/primary/postgresql.conf`, "\nsynchronous_standby_names=''\n");
    await admin`SELECT pg_reload_conf()`;
    await pending;
    const [local] =
      await db`SELECT count(*)::int AS n FROM deletion_private.tombstone WHERE operation_id=${drifted.operation_id}::uuid`;
    assert.equal(local.n, 1, "sync removal committed locally but no receipt was returned");
  } finally {
    resumeReceiver(receiverPid);
    appendFileSync(
      `${dir}/primary/postgresql.conf`,
      "\nsynchronous_standby_names='ledger_replica'\n",
    );
    await admin`SELECT pg_reload_conf()`;
    await Bun.sleep(100);
  }
  const driftReceipt = await store(drifted);
  assert.deepEqual(await store(drifted), driftReceipt);
  await db`UPDATE deletion_private.durability SET sync_standby_name='not_the_enrolled_standby'`;
  await assert.rejects(store({ ...base, action: "latest" }));
  await db`UPDATE deletion_private.durability SET sync_standby_name='ledger_replica'`;
  await admin`GRANT pg_read_all_stats TO brain_deletion_runtime`;
  await assert.rejects(store({ ...base, action: "latest" }));
  await admin`REVOKE pg_read_all_stats FROM brain_deletion_runtime`;
  // Configuration drifts to async: both read and advance must fail closed.
  appendFileSync(`${dir}/primary/postgresql.conf`, "\nsynchronous_standby_names=''\n");
  await admin`SELECT pg_reload_conf()`;
  await Bun.sleep(100);
  await assert.rejects(store({ ...base, action: "latest" }));
  appendFileSync(
    `${dir}/primary/postgresql.conf`,
    "\nsynchronous_standby_names='ledger_replica'\n",
  );
  await admin`SELECT pg_reload_conf()`;
  await Bun.sleep(100);
  assert.deepEqual(await store(uncertain), replayed);
  const timingSamples = diagnostics.drain();
  assert.ok(
    timingSamples.some(
      (s) =>
        s.outcome === "success" &&
        s.phase_ms.connect !== undefined &&
        s.phase_ms.commit !== undefined &&
        s.phase_ms.proof !== undefined,
    ),
  );
  assert.ok(timingSamples.some((s) => s.outcome === "deadline"));
  const serializedTimings = JSON.stringify(timingSamples);
  for (const sensitive of [n.namespace_id, base.subject, uncertain.operation_id])
    assert.ok(
      !serializedTimings.includes(String(sensitive)),
      "diagnostics exclude fixture identities",
    );
  const [history] =
    await db`SELECT jsonb_agg(to_jsonb(t) ORDER BY subject,epoch)::text AS body FROM deletion_private.tombstone t`;
  writeFileSync(
    `${dir}/acknowledged.json`,
    JSON.stringify({
      namespace_id: n.namespace_id,
      generation: n.generation,
      history: history.body,
      subject: base.subject,
      expected_epoch: 6,
    }),
  );
  console.log(
    "PASS: real physical standby, fresh/read/retry WAL barriers, per-request replica proof, mode/privilege gates, concurrent CAS, paused replication timeout and reconciliation, cancelled COMMIT, silent sync-release, pin/role drift rejection. Synthetic local fixture; not managed-cloud failover certification.",
  );
} finally {
  await db?.close({ timeout: 0 });
  await replica.close({ timeout: 0 });
  await admin.close({ timeout: 0 });
}
