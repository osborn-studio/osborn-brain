import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { SQL } from "bun";
import {
  ledgerHandler,
  postgresStore,
  verifyRuntimeRole,
} from "../../src/deletion-ledger/provider.ts";

// Real PostgreSQL (127.0.0.1:55439) in a throwaway database. Skipped when unreachable.
const PORT = 55439;
const user = process.env.PGUSER ?? process.env.USER;
const suffix = randomUUID().replaceAll("-", "");
const dbName = `tomb_test_${suffix}`;
const role = `tomb_role_${suffix}`;
const owner = `tomb_owner_${suffix}`;
const group = `tomb_group_${suffix}`;
const ZERO = "0".repeat(64);
// Bun SQL queries are lazy thenables; expect().rejects needs a real promise.
const run = <T>(f: () => PromiseLike<T>): Promise<T> => (async () => f())();
const hex = (c: string) => c.repeat(64);

let admin: SQL | undefined;
let reachable = false;
try {
  admin = new SQL({
    hostname: "127.0.0.1",
    port: PORT,
    database: "postgres",
    username: user,
    max: 1,
  });
  await admin`SELECT 1`;
  reachable = true;
} catch {
  reachable = false;
}
const suite = reachable ? describe : describe.skip;

type Entry = {
  seq: number;
  namespace: string;
  op_id: string;
  subject: string;
  prev_head_hash: string;
  log_head_hash: string;
  hash: string;
  created_at: string;
  receipt: string;
};
function chainHash(e: Entry): string {
  return createHash("sha256")
    .update(
      [
        e.seq,
        e.namespace,
        e.op_id,
        e.subject,
        e.prev_head_hash,
        e.log_head_hash,
        e.created_at,
      ].join("\n"),
      "utf8",
    )
    .digest("hex");
}
function verifyChain(entries: Entry[], from = ZERO) {
  let prev = from;
  for (const e of entries) {
    expect(e.prev_head_hash).toBe(prev);
    expect(chainHash(e)).toBe(e.hash);
    prev = e.hash;
  }
  for (let i = 1; i < entries.length; i++)
    expect((entries[i] as Entry).seq).toBe((entries[i - 1] as Entry).seq + 1);
}

suite("brain_tombstone chain (real PostgreSQL)", () => {
  let db: SQL;
  let client: SQL;
  let nsId = "";
  let store: ReturnType<typeof postgresStore>;
  let psqlEnv: Record<string, string | undefined> = {};
  const psqlAsOwner = (sql: string) =>
    Bun.spawnSync(
      ["psql", "-X", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-p", String(PORT), "-d", dbName],
      {
        stdin: Buffer.from(`SET ROLE ${owner};\n${sql}`),
        stdout: "pipe",
        stderr: "pipe",
        env: psqlEnv,
      },
    );
  const base = () => ({
    protocol: "brain-deletion-ledger/1",
    namespace_id: nsId,
    runtime_generation: 1,
  });
  const head = async () =>
    (await store({ ...base(), action: "tombstone_head" })) as {
      max_seq: number;
      hash: string;
      log_head_hash: string;
    };
  const append = (o: Record<string, unknown>) =>
    store({ ...base(), action: "tombstone_append", ...o }) as Promise<
      Entry & { replayed: boolean }
    >;
  const chain = async (since: number) =>
    (await store({ ...base(), action: "tombstone_chain", since_seq: since })) as {
      entries: Entry[];
      max_seq: number;
      truncated: boolean;
    };

  beforeAll(async () => {
    await admin?.unsafe(`CREATE DATABASE ${dbName}`);
    await admin?.unsafe(
      `CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`,
    );
    await admin?.unsafe(`CREATE ROLE ${group} NOLOGIN`);
    await admin?.unsafe(`GRANT ${group} TO ${role}`);
    await admin?.unsafe(`CREATE ROLE ${owner} NOLOGIN NOSUPERUSER`);
    await admin?.unsafe(`GRANT CREATE ON DATABASE ${dbName} TO ${owner}`);
    db = new SQL({ hostname: "127.0.0.1", port: PORT, database: dbName, username: user, max: 1 });
    const functions = await Bun.file(
      new URL("../../ops/deletion-ledger/functions.sql", import.meta.url),
    ).text();
    const schema = (
      await Bun.file(new URL("../../ops/deletion-ledger/schema.sql", import.meta.url)).text()
    )
      .replace("\\ir functions.sql", () => functions)
      .replaceAll("brain_deletion_client", group);
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith("PG")),
    );
    env.PGPASSFILE = `/tmp/${dbName}.no-pgpass`;
    if (process.env.PGUSER) env.PGUSER = process.env.PGUSER;
    psqlEnv = env;
    const installed = psqlAsOwner(schema);
    expect(installed.exitCode, installed.stderr.toString()).toBe(0);
    const [n] = await db`SELECT namespace_id FROM deletion_private.namespace`;
    nsId = n.namespace_id;
    client = new SQL({
      hostname: "127.0.0.1",
      port: PORT,
      database: dbName,
      username: role,
      max: 8,
    });
    store = postgresStore(client);
  });
  afterAll(async () => {
    await client?.close();
    await db?.close();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.unsafe(`DROP ROLE IF EXISTS ${role}`);
    await admin?.unsafe(`DROP ROLE IF EXISTS ${owner}`);
    await admin?.unsafe(`DROP ROLE IF EXISTS ${group}`);
    await admin?.close();
  });

  test("runtime role stays unprivileged on the new table", async () => {
    await verifyRuntimeRole(client, group);
    for (const q of [
      "SELECT * FROM deletion_private.brain_tombstone",
      "DELETE FROM deletion_private.brain_tombstone",
      "INSERT INTO deletion_private.brain_tombstone(seq) VALUES(1)",
    ])
      await expect(run(() => client.unsafe(q))).rejects.toMatchObject({ errno: "42501" });
  });

  test("empty chain head is genesis", async () => {
    expect(await head()).toMatchObject({ max_seq: 0, hash: ZERO, log_head_hash: ZERO });
    const c = await chain(0);
    expect(c.entries).toEqual([]);
    expect(c.max_seq).toBe(0);
  });

  const op1 = randomUUID();
  const op2 = randomUUID();
  let first: Entry & { replayed: boolean };

  test("genesis append binds seq, op_id and recomputable hash", async () => {
    first = await append({
      namespace: "brain-erase",
      op_id: op1,
      subject: hex("a"),
      expected_prev_head_hash: ZERO,
      log_head_hash: hex("1"),
    });
    expect(first).toMatchObject({ seq: 1, op_id: op1, prev_head_hash: ZERO, replayed: false });
    expect(first.receipt.length).toBeGreaterThan(8);
    expect(chainHash(first)).toBe(first.hash);
    expect(await head()).toEqual(
      expect.objectContaining({ max_seq: 1, hash: first.hash, log_head_hash: hex("1") }),
    );
  });

  test("second append (other namespace) shares the global seq", async () => {
    const e = await append({
      namespace: "other",
      op_id: op2,
      subject: hex("b"),
      expected_prev_head_hash: first.hash,
      log_head_hash: hex("2"),
    });
    expect(e.seq).toBe(2);
    expect(e.prev_head_hash).toBe(first.hash);
  });

  test("replay returns the original record BEFORE the CAS check (head has moved)", async () => {
    const r = await append({
      namespace: "brain-erase",
      op_id: op1,
      subject: hex("a"),
      expected_prev_head_hash: ZERO, // stale on purpose
      log_head_hash: hex("1"),
    });
    expect(r.replayed).toBe(true);
    const { replayed: _r, ...rest } = r;
    const { replayed: _f, ...orig } = first;
    expect(rest).toEqual(orig);
    expect((await head()).max_seq).toBe(2);
  });

  test("same (namespace, op_id) with different content is LEDGER_CONFLICT", async () => {
    for (const patch of [{ log_head_hash: hex("9") }, { subject: hex("c") }]) {
      await expect(
        append({
          namespace: "brain-erase",
          op_id: op1,
          subject: hex("a"),
          expected_prev_head_hash: ZERO,
          log_head_hash: hex("1"),
          ...patch,
        }),
      ).rejects.toMatchObject({ errno: "23505" });
    }
  });

  test("same op_id in a different namespace is a new operation", async () => {
    const h = await head();
    const e = await append({
      namespace: "third",
      op_id: op1,
      subject: hex("a"),
      expected_prev_head_hash: h.hash,
      log_head_hash: hex("3"),
    });
    expect(e.replayed).toBe(false);
    expect(e.seq).toBe(3);
  });

  test("CAS on the ledger hash: stale or log_head_hash-as-expected is rejected", async () => {
    const h = await head();
    for (const stale of [first.hash, ZERO, h.log_head_hash]) {
      await expect(
        append({
          namespace: "brain-erase",
          op_id: randomUUID(),
          subject: hex("d"),
          expected_prev_head_hash: stale,
          log_head_hash: hex("4"),
        }),
      ).rejects.toMatchObject({ errno: "23505" });
    }
    expect((await head()).max_seq).toBe(3);
  });

  test("chain verification: continuous, hashes recompute, since_seq pages", async () => {
    const all = await chain(0);
    expect(all.entries.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(all.truncated).toBe(false);
    verifyChain(all.entries);
    const tail = await chain(1);
    expect(tail.entries.map((e) => e.seq)).toEqual([2, 3]);
    verifyChain(tail.entries, first.hash);
    expect((await chain(3)).entries).toEqual([]);
    const h = await head();
    expect(all.entries[2]?.hash).toBe(h.hash);
  });

  test("two racers on the same head serialize: exactly one wins", async () => {
    const h = await head();
    const mk = () => ({
      namespace: "race",
      op_id: randomUUID(),
      subject: hex("e"),
      expected_prev_head_hash: h.hash,
      log_head_hash: hex("5"),
    });
    const settled = await Promise.allSettled([append(mk()), append(mk()), append(mk())]);
    expect(settled.filter((s) => s.status === "fulfilled").length).toBe(1);
    for (const s of settled) if (s.status === "rejected") expect(s.reason.errno).toBe("23505");
  });

  test("concurrent replays of one op all return the same record", async () => {
    const h = await head();
    const op = {
      namespace: "twin",
      op_id: randomUUID(),
      subject: hex("f"),
      expected_prev_head_hash: h.hash,
      log_head_hash: hex("6"),
    };
    const res = await Promise.all(Array.from({ length: 6 }, () => append(op)));
    expect(new Set(res.map((r) => r.seq)).size).toBe(1);
    expect(new Set(res.map((r) => r.receipt)).size).toBe(1);
    expect(res.filter((r) => !r.replayed).length).toBe(1);
  });

  test("concurrent CAS-retry appenders produce a gapless, valid chain", async () => {
    const before = (await head()).max_seq;
    const worker = async (i: number) => {
      const op = randomUUID();
      for (;;) {
        const h = await head();
        try {
          return await append({
            namespace: "load",
            op_id: op,
            subject: hex("7"),
            expected_prev_head_hash: h.hash,
            log_head_hash: createHash("sha256").update(`w${i}`).digest("hex"),
          });
        } catch (e) {
          if ((e as { errno?: string }).errno !== "23505") throw e;
        }
      }
    };
    const out = await Promise.all(Array.from({ length: 8 }, (_, i) => worker(i)));
    expect(new Set(out.map((o) => o.seq)).size).toBe(8);
    const all = await chain(0);
    expect(all.max_seq).toBe(before + 8);
    verifyChain(all.entries);
    expect(all.entries.length).toBe(before + 8);
  });

  test("hash vector shared with PA's ledger.js (cross-repo contract)", async () => {
    const [row] =
      await db`SELECT deletion_private.tombstone_hash(7, 'brain-erase', '11111111-2222-4333-8444-555555555555'::uuid, ${hex("a")}, ${hex("b")}, ${hex("c")}, '2026-10-21T09:48:38.226943Z'::timestamptz) AS h`;
    expect(row.h).toBe("66425cc563472c31f561059a8ca7e47d922c7133f18a605530d1e11e04c66eac");
  });

  test("tombstone_chain pages at 200 and flags truncation", async () => {
    let h = await head();
    while (h.max_seq < 205) {
      const e = await append({
        namespace: "page",
        op_id: randomUUID(),
        subject: hex("2"),
        expected_prev_head_hash: h.hash,
        log_head_hash: hex("3"),
      });
      h = { max_seq: e.seq, hash: e.hash, log_head_hash: e.log_head_hash };
    }
    const first = await chain(0);
    expect(first.entries.length).toBe(200);
    expect(first.truncated).toBe(true);
    verifyChain(first.entries);
    const rest = await chain(200);
    expect(rest.truncated).toBe(false);
    expect(rest.entries[0]?.seq).toBe(201);
    verifyChain(rest.entries, (first.entries[199] as Entry).hash);
  });

  test("invalid requests are 22023 and do not append", async () => {
    const h = await head();
    const good = {
      namespace: "brain-erase",
      op_id: randomUUID(),
      subject: hex("a"),
      expected_prev_head_hash: h.hash,
      log_head_hash: hex("8"),
    };
    for (const patch of [
      { subject: "XYZ" },
      { op_id: "not-a-uuid" },
      { namespace: "Bad Namespace" },
      { log_head_hash: hex("A") },
      { expected_prev_head_hash: "00" },
      { extra: 1 },
    ])
      await expect(append({ ...good, ...patch })).rejects.toMatchObject({ errno: "22023" });
    await expect(
      store({ ...base(), action: "tombstone_head", subject: hex("a") }),
    ).rejects.toMatchObject({ errno: "22023" });
    await expect(
      store({ ...base(), action: "tombstone_chain", since_seq: -1 }),
    ).rejects.toMatchObject({ errno: "22023" });
    await expect(store({ ...base(), action: "tombstone_chain" })).rejects.toMatchObject({
      errno: "22023",
    });
    expect((await head()).max_seq).toBe(h.max_seq);
  });

  test("namespace and generation fences apply to tombstone actions", async () => {
    await expect(
      store({ ...base(), runtime_generation: 2, action: "tombstone_head" }),
    ).rejects.toMatchObject({ errno: "55000" });
    await expect(
      store({ ...base(), namespace_id: randomUUID(), action: "tombstone_head" }),
    ).rejects.toMatchObject({ errno: "55000" });
  });

  test("table is append-only even for the owner path", async () => {
    await expect(
      run(() => db`UPDATE deletion_private.brain_tombstone SET receipt='x'`),
    ).rejects.toMatchObject({ errno: "55000" });
    await expect(run(() => db`DELETE FROM deletion_private.brain_tombstone`)).rejects.toMatchObject(
      { errno: "55000" },
    );
    await expect(run(() => db`TRUNCATE deletion_private.brain_tombstone`)).rejects.toMatchObject({
      errno: "55000",
    });
  });

  test("latest/advance keep working beside the chain", async () => {
    const subject = hex("9");
    const latest = (await store({ ...base(), action: "latest", subject })) as { epoch: number };
    expect(latest.epoch).toBe(1);
    const op = randomUUID();
    const adv = (await store({
      ...base(),
      action: "advance",
      subject,
      epoch: 2,
      expected_prev_epoch: 1,
      operation_id: op,
    })) as { epoch: number };
    expect(adv.epoch).toBe(2);
    await expect(store({ ...base(), action: "latest", subject, op_id: op })).rejects.toMatchObject({
      errno: "22023",
    });
  });

  test("HTTP boundary maps conflicts to 409 LEDGER_CONFLICT", async () => {
    const token = "t".repeat(32);
    const handler = ledgerHandler(token, nsId, store);
    const post = (body: unknown) =>
      handler(
        new Request("http://localhost/v1/deletion-ledger", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    const h = await head();
    const res = await post({
      ...base(),
      action: "tombstone_append",
      namespace: "http",
      op_id: randomUUID(),
      subject: hex("a"),
      expected_prev_head_hash: h.hash,
      log_head_hash: hex("b"),
    });
    expect(res.status).toBe(200);
    const stale = await post({
      ...base(),
      action: "tombstone_append",
      namespace: "http",
      op_id: randomUUID(),
      subject: hex("a"),
      expected_prev_head_hash: h.hash,
      log_head_hash: hex("c"),
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "LEDGER_CONFLICT" });
    expect((await post({ ...base(), action: "tombstone_head" })).status).toBe(200);
  });

  test("upgrade-tombstone.sql installs onto a ledger without the chain and is rerunnable", async () => {
    const functions = await Bun.file(
      new URL("../../ops/deletion-ledger/functions.sql", import.meta.url),
    ).text();
    const upgrade = (
      await Bun.file(
        new URL("../../ops/deletion-ledger/upgrade-tombstone.sql", import.meta.url),
      ).text()
    )
      .replace("\\ir functions.sql", () => functions)
      .replaceAll("brain_deletion_client", group);
    // Simulate a pre-P3-d database: no chain table or helpers.
    const dropped = psqlAsOwner(
      "DROP TABLE deletion_private.brain_tombstone CASCADE; DROP FUNCTION deletion_private.tombstone_hash(bigint,text,uuid,text,text,text,timestamptz);",
    );
    expect(dropped.exitCode, dropped.stderr.toString()).toBe(0);
    for (let i = 0; i < 2; i++) {
      const r = psqlAsOwner(upgrade);
      expect(r.exitCode, r.stderr.toString()).toBe(0);
    }
    expect(await head()).toMatchObject({ max_seq: 0, hash: ZERO });
    const e = await append({
      namespace: "post-upgrade",
      op_id: randomUUID(),
      subject: hex("a"),
      expected_prev_head_hash: ZERO,
      log_head_hash: hex("1"),
    });
    expect(e.seq).toBe(1);
    await verifyRuntimeRole(client, group);
    await expect(
      run(() => client.unsafe("SELECT * FROM deletion_private.brain_tombstone")),
    ).rejects.toMatchObject({ errno: "42501" });
  });
});
