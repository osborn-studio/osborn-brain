import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { SQL } from "bun";
import { ledgerAdmission } from "../../src/deletion-ledger/frontdoor.ts";
import { ledgerHandler, postgresStore } from "../../src/deletion-ledger/provider.ts";
import {
  BRAIN_NAMESPACE,
  EMPTY_HEAD,
  httpLedger,
  type LedgerClient,
  LedgerError,
  type LedgerRecord,
  ledgerHash,
  subjectOf,
  verifyWatermark,
  WatermarkError,
} from "../../src/security/ledger-client.ts";
import { TombstoneLog } from "../../src/security/tombstone-log.ts";
import { A, B, eraseHarness, opId } from "../fixtures/erase-harness.ts";

/**
 * P3-c <-> P3-d with nothing faked on the ledger side: the real HTTP front door
 * (ledgerAdmission -> ledgerHandler -> postgresStore) over a real PostgreSQL 17 database built from
 * ops/deletion-ledger/*.sql, driven by the real Brain client, erase runner, tombstone log and
 * watermark check. Not covered: managed_sync (scripts/verify-managed-ledger.py), TLS, and the fixed
 * port / role name of src/deletion-ledger/server.ts, which cannot run twice on one machine.
 *
 * The suite needs PostgreSQL at 127.0.0.1:55439 (role $PGUSER, trust auth). When it is unreachable
 * the suite is skipped with a message, unless LEDGER_REAL_REQUIRED=1 (CI) makes that an error.
 */
const PORT = 55439;
const user = process.env.PGUSER ?? process.env.USER;
const TOKEN = "t".repeat(40);
const KEY = "k".repeat(40);
const ISO_MICROS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const root = new URL("../../", import.meta.url);

const admin = new SQL({
  hostname: "127.0.0.1",
  port: PORT,
  database: "postgres",
  username: user,
  max: 2,
});
let reachable = false;
let reason = "";
try {
  await admin`SELECT 1`;
  reachable = true;
} catch (error) {
  reason = (error as Error).message;
}
if (!reachable) {
  if (process.env.LEDGER_REAL_REQUIRED === "1")
    throw new Error(`ledger-real: PostgreSQL 127.0.0.1:${PORT} unreachable (${reason})`);
  console.warn(
    `ledger-real: SKIPPED - PostgreSQL 127.0.0.1:${PORT} unreachable (${reason}). Start PG 17 there or set PGUSER.`,
  );
}
const suite = reachable ? describe : describe.skip;

// The reference recipe, copied from PA apps/web/app/api/lib/brain-reading/ledger.js (tombstoneHash).
const paRecipe = (e: Omit<LedgerRecord, "hash" | "receipt" | "replayed">) =>
  createHash("sha256")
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

let paModule: {
  tombstoneHash: (e: unknown) => string;
  ledgerSubject: (key: string, user: string) => string;
  TOMBSTONE_NAMESPACE: string;
};
if (process.env.PA_READING_TEST_WORKSPACE) {
  paModule = await import(
    path.join(process.env.PA_READING_TEST_WORKSPACE, "apps/web/app/api/lib/brain-reading/ledger.js")
  );
}

type RawBody = { entries: LedgerRecord[] } & Record<string, unknown>;
interface Ledger {
  name: string;
  nsId: string;
  /** Superuser connection, for counting rows. */
  db: SQL;
  store: ReturnType<typeof postgresStore>;
  url: string;
  config: Parameters<typeof httpLedger>[0];
  client: LedgerClient;
  raw: (
    action: string,
    extra?: Record<string, unknown>,
  ) => Promise<{ status: number; body: RawBody }>;
  rows: () => Promise<number>;
  /** Appends through the SQL function directly (no HTTP admission limit), as a given namespace. */
  seed: (count: number, namespace: string) => Promise<void>;
  close: () => Promise<void>;
}

const open: Ledger[] = [];
afterEach(async () => {
  for (const ledger of open.splice(0)) await ledger.close();
});

const psqlEnv = () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PG")));
  if (process.env.PGUSER) env.PGUSER = process.env.PGUSER;
  return env as Record<string, string>;
};

/**
 * fresh:    schema.sql (installs the durability table and the tombstone chain at once).
 * upgraded: the production history - a legacy ledger (namespace + epoch tombstones only), then
 *           upgrade-durability.sql, then (chain removed again, because functions.sql is shared and
 *           already creates it) upgrade-tombstone.sql, which must create the chain.
 */
async function ledgerFixture(kind: "fresh" | "upgraded"): Promise<Ledger> {
  const suffix = randomUUID().replaceAll("-", "");
  const name = `lr_${suffix}`;
  const role = `lr_role_${suffix}`;
  const owner = `lr_owner_${suffix}`;
  const group = `lr_group_${suffix}`;
  await admin.unsafe(`CREATE DATABASE ${name}`);
  await admin.unsafe(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`);
  await admin.unsafe(`CREATE ROLE ${group} NOLOGIN`);
  await admin.unsafe(`GRANT ${group} TO ${role}`);
  await admin.unsafe(`CREATE ROLE ${owner} NOLOGIN NOSUPERUSER`);
  await admin.unsafe(`GRANT CREATE ON DATABASE ${name} TO ${owner}`);
  const db = new SQL({ hostname: "127.0.0.1", port: PORT, database: name, username: user, max: 1 });
  const text = (file: string) => Bun.file(new URL(`ops/deletion-ledger/${file}`, root)).text();
  const functions = await text("functions.sql");
  const prepare = (sql: string) =>
    sql.replace("\\ir functions.sql", () => functions).replaceAll("brain_deletion_client", group);
  const psql = (sql: string) => {
    const done = Bun.spawnSync(
      ["psql", "-X", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-p", String(PORT), "-d", name],
      {
        stdin: Buffer.from(`SET ROLE ${owner};\n${sql}`),
        stdout: "pipe",
        stderr: "pipe",
        env: { ...psqlEnv(), PGPASSFILE: `/tmp/${name}.no-pgpass`, PGCONNECT_TIMEOUT: "3" },
      },
    );
    expect(done.exitCode, done.stderr.toString()).toBe(0);
  };
  const schema = await text("schema.sql");
  if (kind === "fresh") psql(prepare(schema));
  else {
    const cut = schema.indexOf("CREATE TABLE deletion_private.durability");
    expect(cut).toBeGreaterThan(0);
    psql(
      `${schema.slice(0, cut)}\nGRANT USAGE ON SCHEMA deletion_private TO brain_deletion_client;\nCOMMIT;`.replaceAll(
        "brain_deletion_client",
        group,
      ),
    );
    psql(prepare(await text("upgrade-durability.sql")));
    psql("DROP TABLE deletion_private.brain_tombstone CASCADE;");
    const [gone] = await db`SELECT to_regclass('deletion_private.brain_tombstone') AS t`;
    expect(gone.t).toBeNull();
    psql(prepare(await text("upgrade-tombstone.sql")));
    const [made] = await db`SELECT to_regclass('deletion_private.brain_tombstone') AS t`;
    expect(made.t).not.toBeNull();
  }
  const [n] = await db`SELECT namespace_id FROM deletion_private.namespace`;
  const nsId = n.namespace_id as string;
  const sql = new SQL({
    hostname: "127.0.0.1",
    port: PORT,
    database: name,
    username: role,
    max: 4,
  });
  const store = postgresStore(sql);
  // The production composition of server.ts, on an ephemeral loopback port.
  const server = Bun.serve({
    development: false,
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 2048,
    error: () => new Response(null, { status: 503 }),
    fetch: ledgerAdmission(ledgerHandler(TOKEN, nsId, store)),
  });
  const url = `http://127.0.0.1:${server.port}/v1/deletion-ledger`;
  const config = { url, token: TOKEN, namespace_id: nsId, runtime_generation: 1, subject_key: KEY };
  const raw: Ledger["raw"] = async (action, extra = {}) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        protocol: "brain-deletion-ledger/1",
        action,
        namespace_id: nsId,
        runtime_generation: 1,
        ...extra,
      }),
    });
    return { status: response.status, body: await response.json() };
  };
  const ledger: Ledger = {
    name,
    nsId,
    db,
    store,
    url,
    config,
    client: httpLedger(config),
    raw,
    rows: async () =>
      (await db`SELECT count(*)::int AS n FROM deletion_private.brain_tombstone`)[0].n,
    async seed(count, namespace) {
      for (let i = 0; i < count; i++) {
        const head = (await store({
          protocol: "brain-deletion-ledger/1",
          action: "tombstone_head",
          namespace_id: nsId,
          runtime_generation: 1,
        })) as { hash: string };
        await store({
          protocol: "brain-deletion-ledger/1",
          action: "tombstone_append",
          namespace_id: nsId,
          runtime_generation: 1,
          namespace,
          op_id: randomUUID(),
          subject: "5".repeat(64),
          expected_prev_head_hash: head.hash,
          log_head_hash: createHash("sha256").update(`seed-${i}`).digest("hex"),
        });
      }
    },
    async close() {
      await server.stop(true);
      await sql.close();
      await db.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
      await admin.unsafe(`DROP ROLE IF EXISTS ${owner}`);
      await admin.unsafe(`DROP ROLE IF EXISTS ${group}`);
    },
  };
  open.push(ledger);
  return ledger;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});
const harness = (client: LedgerClient) =>
  eraseHarness((fn) => cleanups.push(fn), { ledgerClient: client });

/** Every record verifies on its own and links to the previous one, from the genesis head. */
function expectContinuousChain(records: LedgerRecord[]) {
  let prev = EMPTY_HEAD;
  records.forEach((record, i) => {
    expect(record.seq).toBe(i + 1);
    expect(record.prev_head_hash).toBe(prev);
    expect(record.created_at).toMatch(ISO_MICROS);
    expect(ledgerHash(record)).toBe(record.hash);
    expect(paRecipe(record)).toBe(record.hash);
    prev = record.hash;
  });
}

// No database needed: the error body the real handler produces (provider.ts) for a head conflict.
test("httpLedger maps the server's 409 {error: LEDGER_CONFLICT} to LEDGER_CONFLICT", async () => {
  const client = httpLedger(
    {
      url: "http://127.0.0.1:1/x",
      token: TOKEN,
      namespace_id: randomUUID(),
      runtime_generation: 1,
      subject_key: KEY,
    },
    (async () =>
      Response.json({ error: "LEDGER_CONFLICT" }, { status: 409 })) as unknown as typeof fetch,
  );
  await expect(client.head()).rejects.toMatchObject({ code: "LEDGER_CONFLICT" });
  const unavailable = httpLedger(
    {
      url: "http://127.0.0.1:1/x",
      token: TOKEN,
      namespace_id: randomUUID(),
      runtime_generation: 1,
      subject_key: KEY,
    },
    (async () =>
      Response.json({ error: "LEDGER_UNAVAILABLE" }, { status: 503 })) as unknown as typeof fetch,
  );
  await expect(unavailable.head()).rejects.toMatchObject({ code: "LEDGER_UNAVAILABLE" });
});

suite("deletion ledger, real HTTP server and PostgreSQL 17", () => {
  for (const kind of ["upgraded", "fresh"] as const) {
    test(`${kind}: empty chain head is 64 zeros and the chain call is empty`, async () => {
      const ledger = await ledgerFixture(kind);
      expect(await ledger.client.head()).toMatchObject({
        max_seq: 0,
        hash: EMPTY_HEAD,
        log_head_hash: EMPTY_HEAD,
      });
      expect(await ledger.client.chain(0)).toEqual([]);
    }, 60_000);
  }

  test("two consecutive erases produce seq 1 and 2 on one continuous, locally confirmed chain", async () => {
    const ledger = await ledgerFixture("upgraded");
    const h = harness(ledger.client);
    h.request(A, 1);
    h.request(B, 2);
    await h.runner.erase(A);
    await h.runner.erase(B);
    const chain = await ledger.client.chain(0);
    expect(chain.map((r) => [r.seq, r.namespace, r.op_id])).toEqual([
      [1, BRAIN_NAMESPACE, opId(1)],
      [2, BRAIN_NAMESPACE, opId(2)],
    ]);
    expectContinuousChain(chain);
    const local = h.tombstones.read();
    expect(chain.map((r) => r.log_head_hash)).toEqual(local.entries.map((e) => e.local_hash));
    expect(local.confirmations.get(opId(1))).toMatchObject({ seq: 1, ledger_hash: chain[0]?.hash });
    expect(local.confirmations.get(opId(2))).toMatchObject({ seq: 2, ledger_hash: chain[1]?.hash });
    expect(chain.map((r) => r.subject)).toEqual([
      h.ledger.client.subject(A),
      h.ledger.client.subject(B),
    ]);
    expect(h.pa.state.receipts.map((r) => r.seq)).toEqual([1, 2]);
    expect(await ledger.rows()).toBe(2);
    expect(await ledger.client.head()).toMatchObject({ max_seq: 2, hash: chain[1]?.hash });
  }, 60_000);

  test("an append whose response is lost is replayed by (namespace, op_id): same seq, no second row", async () => {
    const ledger = await ledgerFixture("upgraded");
    let lose = 1;
    const lossy: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetch(input, init);
      if (lose > 0 && String(init?.body).includes('"tombstone_append"')) {
        lose -= 1;
        throw new Error("response lost after commit");
      }
      return response;
    }) as typeof fetch;
    const h = harness(httpLedger(ledger.config, lossy));
    h.request(A, 1);
    h.request(B, 2);
    await expect(h.runner.erase(A)).rejects.toMatchObject({ code: "ledger_unavailable", step: 3 });
    expect(await ledger.rows()).toBe(1);
    // The head moves on before the retry: another operation completes first.
    await h.runner.erase(B);
    expect(await ledger.rows()).toBe(2);
    const resumed = await h.runner.resume(opId(1));
    const record = resumed.steps.find((s) => s.step === 3)?.data.record as LedgerRecord;
    expect(record).toMatchObject({ seq: 1, op_id: opId(1), replayed: true });
    expect(await ledger.rows()).toBe(2);
    const chain = await ledger.client.chain(0);
    expect(chain.map((r) => r.op_id)).toEqual([opId(1), opId(2)]);
    expectContinuousChain(chain);
    expect(h.tombstones.read().confirmations.get(opId(1))?.seq).toBe(1);

    // Replay comes BEFORE the CAS: the original expected head (genesis) is long stale, yet it replays.
    const original = h.tombstones.read().entries[0];
    const replay = await ledger.client.append({
      op_id: opId(1),
      user: A,
      expected_prev_head_hash: EMPTY_HEAD,
      log_head_hash: original?.local_hash as string,
    });
    expect(replay).toMatchObject({ seq: 1, hash: chain[0]?.hash, replayed: true });
    expect(await ledger.rows()).toBe(2);
    // The same operation with different content is a conflict, not a replay.
    await expect(
      ledger.client.append({
        op_id: opId(1),
        user: A,
        expected_prev_head_hash: EMPTY_HEAD,
        log_head_hash: "9".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "LEDGER_CONFLICT" });
    expect(await ledger.rows()).toBe(2);
  }, 60_000);

  test("a stale expected head is refused, and the erase runner re-reads the head and retries", async () => {
    const ledger = await ledgerFixture("upgraded");
    const first = await ledger.client.append({
      op_id: opId(7),
      user: A,
      expected_prev_head_hash: EMPTY_HEAD,
      log_head_hash: "1".repeat(64),
    });
    await expect(
      ledger.client.append({
        op_id: opId(8),
        user: B,
        expected_prev_head_hash: EMPTY_HEAD,
        log_head_hash: "2".repeat(64),
      }),
    ).rejects.toBeInstanceOf(LedgerError);
    await expect(
      ledger.client.append({
        op_id: opId(8),
        user: B,
        expected_prev_head_hash: "1".repeat(64),
        log_head_hash: "2".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "LEDGER_CONFLICT" });
    expect(await ledger.rows()).toBe(1);
    expect((await ledger.client.head()).hash).toBe(first.hash);

    // PA appends between the runner's head read and its append.
    let competed = false;
    const racing: LedgerClient = {
      ...ledger.client,
      append: async (input) => {
        if (!competed) {
          competed = true;
          const head = await ledger.client.head();
          const rival = await ledger.raw("tombstone_append", {
            namespace: "pa",
            op_id: opId(99),
            subject: "7".repeat(64),
            expected_prev_head_hash: head.hash,
            log_head_hash: "3".repeat(64),
          });
          expect(rival.status).toBe(200);
        }
        return ledger.client.append(input);
      },
    };
    const h = harness(racing);
    h.request(A, 1);
    const op = await h.runner.erase(A);
    expect(op.steps.map((s) => s.step)).toEqual([0, 1, 2, 3, 4]);
    const chain = await ledger.client.chain(0);
    expect(chain.map((r) => [r.seq, r.namespace])).toEqual([
      [1, BRAIN_NAMESPACE],
      [2, "pa"],
      [3, BRAIN_NAMESPACE],
    ]);
    expectContinuousChain(chain);
    expect(await ledger.rows()).toBe(3);
  }, 60_000);

  test("tombstone_chain pages at 200 and the client reassembles one verified chain", async () => {
    const ledger = await ledgerFixture("fresh");
    await ledger.seed(200, "pa");
    const exactly = await ledger.raw("tombstone_chain", { since_seq: 0 });
    expect(exactly.status).toBe(200);
    expect(exactly.body).toMatchObject({ max_seq: 200, truncated: false });
    expect(exactly.body.entries).toHaveLength(200);
    expect(await ledger.client.chain(0)).toHaveLength(200);

    await ledger.seed(1, "pa");
    const page = await ledger.raw("tombstone_chain", { since_seq: 0 });
    expect(page.body).toMatchObject({ max_seq: 201, truncated: true });
    expect(page.body.entries).toHaveLength(200);
    const tail = await ledger.raw("tombstone_chain", { since_seq: 200 });
    expect(tail.body).toMatchObject({ truncated: false });
    expect(tail.body.entries.map((e: LedgerRecord) => e.seq)).toEqual([201]);

    const all = await ledger.client.chain(0);
    expect(all).toHaveLength(201);
    expectContinuousChain(all);
    expect(await ledger.client.chain(150)).toHaveLength(51);
    // Another namespace's entries, with no Brain tombstone: the watermark holds over both pages.
    expect(
      verifyWatermark({
        log: new TombstoneLog(path.join(import.meta.dir, `.never-written-${randomUUID()}`)),
        ledger: all,
        keyUsers: [],
        subject: ledger.client.subject,
      }),
    ).toEqual({ local_entries: 0, ledger_entries: 0 });
  }, 120_000);

  test("verifyWatermark passes on the real chain and fails when the local log head differs", async () => {
    const ledger = await ledgerFixture("upgraded");
    const h = harness(ledger.client);
    h.request(A, 1);
    h.request(B, 2);
    await h.runner.erase(A);
    await h.runner.erase(B);
    const chain = await ledger.client.chain(0);
    const check = (log: TombstoneLog, ledgerRecords = chain) =>
      verifyWatermark({
        log,
        ledger: ledgerRecords,
        keyUsers: h.keys.users().filter((u) => h.keys.exists(u)),
        subject: ledger.client.subject,
      });
    expect(check(h.tombstones)).toEqual({ local_entries: 2, ledger_entries: 2 });

    // A restored log that was rewritten: same operations, different local content.
    const forged = new TombstoneLog(path.join(h.root, "forged.log"));
    const mac = (n: number, user: string, at: string) => {
      forged.append({ op_id: opId(n), user, key_version: 1, at });
    };
    mac(1, A, "2026-10-21T00:00:00.000Z");
    mac(2, B, "2026-10-22T00:00:00.000Z");
    expect(() => check(forged)).toThrow(WatermarkError);
    expect(() => check(forged)).toThrow("watermark_local_behind");

    // A restored log that is a stale prefix: the ledger has an erase the log never heard of.
    const behind = new TombstoneLog(path.join(h.root, "behind.log"));
    const first = h.tombstones.read().entries[0];
    behind.append({ op_id: opId(1), user: A, key_version: 1, at: first?.at as string });
    expect(() => check(behind)).toThrow("watermark_local_behind");

    // A key for an erased user on the restored host.
    expect(() =>
      verifyWatermark({
        log: h.tombstones,
        ledger: chain,
        keyUsers: [A],
        subject: ledger.client.subject,
      }),
    ).toThrow("watermark_erased_user_has_key");
    // Tampering with the ledger answer is caught by the hash, not trusted.
    const tampered = chain.map((r, i) => (i === 1 ? { ...r, log_head_hash: "8".repeat(64) } : r));
    expect(() => check(h.tombstones, tampered)).toThrow("watermark_chain_broken");
  }, 60_000);

  test("the chain hash and subject match PA's recipe", async () => {
    // Fixed vector, produced by PA's tombstoneHash / ledgerSubject (ledger.js).
    const vector = {
      seq: 7,
      namespace: BRAIN_NAMESPACE,
      op_id: "00000000-0000-4000-8000-000000000007",
      subject: "c928ca93d947d28297fa4dc0c031e5c49b7902c630e55f80b53346303934dcb4",
      prev_head_hash: "1".repeat(64),
      log_head_hash: "2".repeat(64),
      created_at: "2026-10-21T01:02:03.000123Z",
    };
    const expected = "3a72015234f14003a27c2db9c7e2983fa2354c8236e36ad96a0747911d15266f";
    expect(ledgerHash(vector)).toBe(expected);
    expect(subjectOf(KEY, A)).toBe(vector.subject);

    // And the real database computes the same bytes for a real record.
    const ledger = await ledgerFixture("upgraded");
    const record = await ledger.client.append({
      op_id: opId(1),
      user: A,
      expected_prev_head_hash: EMPTY_HEAD,
      log_head_hash: "2".repeat(64),
    });
    expect(record.created_at).toMatch(ISO_MICROS);
    expect(paRecipe(record)).toBe(record.hash);
    expect(ledgerHash(record)).toBe(record.hash);
  }, 60_000);

  // Only when PA's checkout is available (PA_READING_TEST_WORKSPACE): run PA's own functions.
  const withPa = paModule ? test : test.skip;
  withPa(
    "PA's tombstoneHash and ledgerSubject agree with the real chain",
    async () => {
      const ledger = await ledgerFixture("upgraded");
      const record = await ledger.client.append({
        op_id: opId(1),
        user: A,
        expected_prev_head_hash: EMPTY_HEAD,
        log_head_hash: "2".repeat(64),
      });
      expect(paModule.tombstoneHash(record)).toBe(record.hash);
      expect(paModule.ledgerSubject(KEY, A)).toBe(ledger.client.subject(A));
    },
    60_000,
  );
  // Cross-repo contract: PA's chain parser accepts only TOMBSTONE_NAMESPACE, so it must equal what this
  // client appends under. Red if either side drifts (PA side tracked by the W14 PR).
  withPa("PA and Brain use the same tombstone namespace and hash vector", () => {
    expect(paModule.TOMBSTONE_NAMESPACE).toBe(BRAIN_NAMESPACE);
    const vector = {
      seq: 7,
      namespace: paModule.TOMBSTONE_NAMESPACE,
      op_id: "00000000-0000-4000-8000-000000000007",
      subject: paModule.ledgerSubject(KEY, A),
      prev_head_hash: "1".repeat(64),
      log_head_hash: "2".repeat(64),
      created_at: "2026-10-21T01:02:03.000123Z",
    };
    expect(paModule.tombstoneHash(vector)).toBe(ledgerHash(vector));
    expect(ledgerHash(vector)).toBe(
      "3a72015234f14003a27c2db9c7e2983fa2354c8236e36ad96a0747911d15266f",
    );
  });
});
