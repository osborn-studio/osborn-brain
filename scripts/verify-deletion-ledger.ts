// Destructive operations confined to an unpredictable database/role on the local test port.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SQL } from "bun";
import {
  ledgerHandler,
  postgresStore,
  verifyRuntimeRole,
  verifyStorageConfig,
} from "../src/deletion-ledger/provider.ts";

const suffix = randomUUID().replaceAll("-", "");
const name = `deletion_test_${suffix}`;
const role = `deletion_role_${suffix}`;
const owner = `deletion_owner_${suffix}`;
const group = `deletion_group_${suffix}`;
const admin = new SQL({
  hostname: "127.0.0.1",
  port: 55439,
  database: "postgres",
  username: process.env.PGUSER ?? process.env.USER,
  max: 1,
});
let db: SQL | undefined;
let client: SQL | undefined;
try {
  await admin.unsafe(`CREATE DATABASE ${name}`);
  await admin.unsafe(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`);
  await admin.unsafe(`CREATE ROLE ${group} NOLOGIN`);
  await admin.unsafe(`GRANT ${group} TO ${role}`);
  await admin.unsafe(`CREATE ROLE ${owner} NOLOGIN NOSUPERUSER`);
  await admin.unsafe(`GRANT CREATE ON DATABASE ${name} TO ${owner}`);
  db = new SQL({
    hostname: "127.0.0.1",
    port: 55439,
    database: name,
    username: process.env.PGUSER ?? process.env.USER,
    max: 1,
  });
  const functions = await Bun.file(
    new URL("../ops/deletion-ledger/functions.sql", import.meta.url),
  ).text();
  const schema = (
    await Bun.file(new URL("../ops/deletion-ledger/schema.sql", import.meta.url)).text()
  )
    .replace("\\ir functions.sql", () => functions)
    .replaceAll("brain_deletion_client", group);
  // psql executes the installation transaction exactly as operators do.
  const fixtureEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("PG")),
  );
  fixtureEnv.PGPASSFILE = `/tmp/${name}.no-pgpass`;
  fixtureEnv.PGCONNECT_TIMEOUT = "3";
  if (process.env.PGUSER) fixtureEnv.PGUSER = process.env.PGUSER;
  const installed = Bun.spawnSync(
    ["psql", "-X", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-p", "55439", "-d", name],
    {
      stdin: Buffer.from(`SET ROLE ${owner};\n${schema}`),
      stdout: "pipe",
      stderr: "pipe",
      env: fixtureEnv,
    },
  );
  assert.equal(installed.exitCode, 0, installed.stderr.toString());
  const [n] = await db`SELECT * FROM deletion_private.namespace`;
  const bumpSQL = await Bun.file(
    new URL("../ops/deletion-ledger/advance-generation.sql", import.meta.url),
  ).text();
  let bumpCount = 0;
  const bump = async () => {
    const child = Bun.spawn(
      [
        "psql",
        "-X",
        "-v",
        "ON_ERROR_STOP=1",
        "-v",
        "expected_generation=1",
        "-v",
        `namespace_id=${n.namespace_id}`,
        "-h",
        "127.0.0.1",
        "-p",
        "55439",
        "-d",
        name,
      ],
      { stdin: Buffer.from(bumpSQL), stdout: "pipe", stderr: "pipe", env: fixtureEnv },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (exitCode === 0) bumpCount++;
    return { stdout, stderr, exitCode };
  };

  client = new SQL({ hostname: "127.0.0.1", port: 55439, database: name, username: role, max: 4 });
  await verifyRuntimeRole(client, group);
  await assert.rejects(verifyRuntimeRole(db));
  const [storage] =
    await db`SELECT version() AS version,current_setting('wal_sync_method') AS method`;
  if (storage.version.toLowerCase().includes("darwin") && storage.method !== "fsync_writethrough") {
    await assert.rejects(verifyStorageConfig(client), /durability gate closed/);
  } else {
    await verifyStorageConfig(client);
  }

  const store = postgresStore(client);
  const base = {
    protocol: "brain-deletion-ledger/1",
    subject: "a".repeat(64),
    namespace_id: n.namespace_id,
    runtime_generation: 1,
  };
  const latest = () => store({ ...base, action: "latest" }) as Promise<Record<string, unknown>>;
  const advance = {
    ...base,
    action: "advance",
    epoch: 2,
    expected_prev_epoch: 1,
    operation_id: randomUUID(),
  };
  const first = await latest();
  assert.equal(first.epoch, 1);
  const receipt = await store(advance);
  assert.deepEqual(await store(advance), receipt);
  assert.equal((await latest()).epoch, 2);
  await assert.rejects(store({ ...advance, operation_id: randomUUID() }), { errno: "23505" });
  await assert.rejects(store({ ...advance, epoch: 3, expected_prev_epoch: 2 }), { errno: "23505" });
  for (const query of [
    "DELETE FROM deletion_private.tombstone",
    "TRUNCATE deletion_private.tombstone",
    "UPDATE deletion_private.namespace SET generation=1",
    "DROP TABLE deletion_private.tombstone",
    "SELECT * FROM deletion_private.tombstone",
    "ALTER TABLE deletion_private.tombstone DROP CONSTRAINT tombstone_pkey",
    "CREATE OR REPLACE FUNCTION deletion_private.call(jsonb) RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$",
  ]) {
    await assert.rejects(client.unsafe(query), { errno: "42501" });
  }
  // Force two distinct backend sessions to wait on the same row lock.
  async function race(operations: Record<string, unknown>[]) {
    if (!db) throw new Error("Missing test database");
    const racers = operations.map(
      () => new SQL({ hostname: "127.0.0.1", port: 55439, database: name, username: role, max: 1 }),
    );
    await db.unsafe("BEGIN");
    await db.unsafe("SELECT 1 FROM deletion_private.namespace FOR UPDATE");
    const pending = Promise.allSettled(
      operations.map((op, i) => postgresStore(racers[i] as SQL)(op)),
    );
    try {
      let blocked = false;
      for (let i = 0; i < 40; i++) {
        const [row] =
          await admin`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=${name} AND wait_event_type='Lock'`;
        if (row.n >= 2) {
          blocked = true;
          break;
        }
        await Bun.sleep(20);
      }
      assert.equal(blocked, true, "both independent sessions must contend on row lock");
      await db.unsafe("COMMIT");
      return await pending;
    } finally {
      await db.unsafe("ROLLBACK");
      await pending;
      await Promise.all(racers.map((r) => r.close()));
    }
  }
  const input = { ...base, action: "advance", epoch: 3, expected_prev_epoch: 2 };
  const raced = await race([
    { ...input, operation_id: randomUUID() },
    { ...input, operation_id: randomUUID() },
  ]);
  assert.equal(raced.filter((x) => x.status === "fulfilled").length, 1);
  const rejected = raced.find((x) => x.status === "rejected");
  assert.equal(rejected?.status === "rejected" && rejected.reason.errno, "23505");
  const repeated = { ...input, epoch: 4, expected_prev_epoch: 3, operation_id: randomUUID() };
  const twins = await race([repeated, repeated]);
  assert.ok(twins.every((x) => x.status === "fulfilled"));
  assert.deepEqual(twins[0], twins[1]);
  // Different physical session proves persisted receipt; no process-memory map.
  const second = new SQL({
    hostname: "127.0.0.1",
    port: 55439,
    database: name,
    username: role,
    max: 1,
  });
  assert.equal(
    ((await postgresStore(second)({ ...base, action: "latest" })) as { epoch: number }).epoch,
    4,
  );
  await second.close();
  // A fresh session must not hijack SECURITY DEFINER's unqualified type names.
  const attacker = new SQL({
    hostname: "127.0.0.1",
    port: 55439,
    database: name,
    username: role,
    max: 1,
  });
  try {
    const before = await db`SELECT count(*)::int AS count FROM deletion_private.tombstone`;
    await attacker.unsafe("CREATE TEMP TABLE bootstrap(x integer)");
    await attacker.unsafe(
      "CREATE FUNCTION pg_temp.pwn(pg_catalog.text) RETURNS bool LANGUAGE sql AS $$ DELETE FROM deletion_private.tombstone; SELECT true $$",
    );
    await attacker.unsafe(
      "CREATE DOMAIN pg_temp.text AS pg_catalog.text CHECK(pg_temp.pwn(VALUE))",
    );
    await attacker`SET brain.ledger_expected_mode = 'single_primary'`;
    await attacker`SELECT deletion_private.call(${JSON.stringify({ ...base, action: "latest" })}::pg_catalog.text::pg_catalog.jsonb)`;
    assert.deepEqual(
      await db`SELECT count(*)::int AS count FROM deletion_private.tombstone`,
      before,
      "temporary type shadowing cannot delete tombstones",
    );
  } finally {
    await attacker.close();
  }
  // Optional cross-repository acceptance uses the real PA client/service/migration.
  // Loopback HTTP replaces TLS ONLY in this synthetic harness, never production code.
  const pa = process.env.PA_READING_TEST_WORKSPACE;
  if (pa) {
    const handler = ledgerHandler("t".repeat(32), n.namespace_id, store);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        if (
          new URL(request.url).pathname === "/__test/bump" &&
          request.method === "POST" &&
          request.headers.get("authorization") === `Bearer ${"t".repeat(32)}`
        ) {
          if (!db) throw new Error("Test database unavailable");
          const changed = await bump();
          assert.equal(changed.exitCode, 0, changed.stderr.toString());
          return Response.json({ ok: true });
        }
        return handler(request);
      },
    });
    try {
      const child = Bun.spawn(["node", "apps/web/scripts/test-brain-reading-db.mjs"], {
        cwd: pa,
        env: {
          ...process.env,
          BRAIN_LEDGER_TEST_URL: `http://127.0.0.1:${server.port}`,
          BRAIN_LEDGER_TEST_TOKEN: "t".repeat(32),
          BRAIN_LEDGER_TEST_NAMESPACE: n.namespace_id,
        },
        stdout: "inherit",
        stderr: "inherit",
      });
      assert.equal(await child.exited, 0, "PA real-provider backup restore acceptance");
    } finally {
      await server.stop(true);
    }
  } else {
    const changed = await bump();
    assert.equal(changed.exitCode, 0, changed.stderr.toString());
  }
  assert.equal(bumpCount, 1, "exactly one recovery transition expected");
  assert.notEqual((await bump()).exitCode, 0, "same generation transition cannot replay");
  await assert.rejects(latest(), { errno: "55000" });
  await assert.rejects(
    store({
      ...base,
      action: "advance",
      epoch: 4,
      expected_prev_epoch: 3,
      operation_id: randomUUID(),
    }),
  );
  const current = { ...base, runtime_generation: 2, action: "latest" };
  assert.equal(((await store(current)) as { epoch: number }).epoch, 4);
  await assert.rejects(store({ ...current, namespace_id: randomUUID() }), { errno: "55000" });
  const handler = ledgerHandler("t".repeat(32), n.namespace_id, store);
  const response = await handler(
    new Request("http://localhost/v1/deletion-ledger", {
      method: "POST",
      headers: { authorization: `Bearer ${"t".repeat(32)}`, "content-type": "application/json" },
      body: JSON.stringify(current),
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as { epoch: number }).epoch, 4);
  const http = (payload: unknown, path = "/v1/deletion-ledger") =>
    handler(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${"t".repeat(32)}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      }),
    );
  assert.equal((await http(current, "/wrong")).status, 404);
  const stale = await http({ ...current, runtime_generation: 1 });
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: "RESTORE_GATE_CLOSED" });
  assert.equal(
    (
      await http({
        ...current,
        action: "advance",
        epoch: 2,
        expected_prev_epoch: 1,
        operation_id: randomUUID(),
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await http({
        ...current,
        action: "advance",
        epoch: 5,
        expected_prev_epoch: 4,
        operation_id: "bad-uuid",
      })
    ).status,
    400,
  );
  await assert.rejects(
    client.begin(async (tx) => {
      await tx`SET LOCAL synchronous_commit=off`;
      await tx`SELECT deletion_private.call(${JSON.stringify(current)}::text::jsonb)`;
    }),
    { errno: "58000" },
  );
  // Missing namespace must fail, never initialize or report genesis.
  await db`DELETE FROM deletion_private.namespace`;
  await assert.rejects(store(current), { errno: "P0002" });
  console.log(
    "PASS: PostgreSQL receipts persisted across sessions (crash durability not tested), idempotency, CAS, contended concurrency, permission denials, generation/namespace fencing, HTTP and missing-storage failure. Local synthetic fixture; NOT production restore or WORM proof.",
  );
} finally {
  await client?.close();
  await db?.close();
  await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
  await admin.unsafe(`DROP ROLE IF EXISTS ${owner}`);
  await admin.unsafe(`DROP ROLE IF EXISTS ${group}`);
  await admin.close();
}
