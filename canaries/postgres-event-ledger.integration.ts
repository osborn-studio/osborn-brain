import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { SQL } from "bun";

import { type AppendEventInput, parseEventId } from "../src/domain/event-ledger.ts";
import {
  BunSqlPostgresEventStore,
  migratePostgresEventLedger,
  POSTGRES_LEDGER_ROLLBACK_CONFIRMATION,
  rollbackPostgresEventLedger,
} from "../src/storage/bun-sql-postgres-store.ts";
import { PostgresEventLedger, PostgresLedgerError } from "../src/storage/postgres-event-ledger.ts";

const databaseUrl = Bun.env.OSBORN_POSTGRES_LEDGER_CANARY_URL;
if (!databaseUrl) {
  throw new Error("OSBORN_POSTGRES_LEDGER_CANARY_URL is required for this explicit canary");
}
const sql = new SQL(databaseUrl, { max: 4, prepare: true });

function eventIdFactory(seed: number): () => ReturnType<typeof parseEventId> {
  let index = seed;
  return () => {
    const suffix = String(index++).padStart(2, "0");
    return parseEventId(`evt_01J500000000000000000000${suffix}`);
  };
}

function input(index: number, key = `fixture:postgres-real:${index}`): AppendEventInput {
  return {
    event_type: index % 2 === 0 ? "canonical.created" : "canonical.renamed",
    aggregate_type: "canonical",
    aggregate_id: "cnt_01J20000000000000000000000",
    occurred_at: `2026-07-18T16:${String(index).padStart(2, "0")}:00.000Z`,
    actor: { actor_type: "system", actor_id: "postgres-real-canary" },
    idempotency_key: key,
    causation_event_id: null,
    correlation_id: `cor_postgres_real_${index}`,
    payload: { fixture_index: index },
  };
}

beforeEach(async () => {
  await rollbackPostgresEventLedger(sql, POSTGRES_LEDGER_ROLLBACK_CONFIRMATION);
  await migratePostgresEventLedger(sql);
});

afterAll(async () => {
  await rollbackPostgresEventLedger(sql, POSTGRES_LEDGER_ROLLBACK_CONFIRMATION);
  await sql.close({ timeout: 1 });
});

describe("Bun SQL Postgres event store canary", () => {
  it("persists continuous offsets, duplicate identity, reopen, and append-only controls", async () => {
    const firstLedger = new PostgresEventLedger({
      store: new BunSqlPostgresEventStore(sql),
      eventIdFactory: eventIdFactory(0),
      now: () => "2026-07-18T17:00:00.000Z",
    });
    const first = await firstLedger.append(input(0));
    const second = await firstLedger.append(input(1));
    const duplicate = await firstLedger.append(input(99, "fixture:postgres-real:0"));

    const reopened = new PostgresEventLedger({ store: new BunSqlPostgresEventStore(sql) });
    expect(first.status).toBe("appended");
    expect(second.event.offset).toBe(2);
    expect(duplicate).toEqual({ status: "duplicate", event: first.event });
    expect(await reopened.getHead()).toEqual({ event_count: 2, last_offset: 2 });
    expect(await reopened.readAfter(0, 10)).toEqual([first.event, second.event]);

    await expectDatabaseRejection(sql`UPDATE osborn_brain.events SET idempotency_key = 'mutated'`);
    await expectDatabaseRejection(sql`DELETE FROM osborn_brain.events`);
    expect(await reopened.getHead()).toEqual({ event_count: 2, last_offset: 2 });
  });

  it("serializes concurrent same-key appends into one event without an offset gap", async () => {
    const left = new PostgresEventLedger({
      store: new BunSqlPostgresEventStore(sql),
      eventIdFactory: eventIdFactory(10),
      now: () => "2026-07-18T17:01:00.000Z",
    });
    const right = new PostgresEventLedger({
      store: new BunSqlPostgresEventStore(sql),
      eventIdFactory: eventIdFactory(20),
      now: () => "2026-07-18T17:01:00.000Z",
    });

    const results = await Promise.all([
      left.append(input(2, "fixture:postgres-real:concurrent")),
      right.append(input(2, "fixture:postgres-real:concurrent")),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual(["appended", "duplicate"]);
    expect(results[0]?.event).toEqual(results[1]?.event);
    expect(await left.getHead()).toEqual({ event_count: 1, last_offset: 1 });
  });

  it("rolls back an event-id collision and exposes no raw Postgres detail", async () => {
    const fixedEventId = parseEventId("evt_01J50000000000000000000030");
    const ledger = new PostgresEventLedger({
      store: new BunSqlPostgresEventStore(sql),
      eventIdFactory: () => fixedEventId,
      now: () => "2026-07-18T17:02:00.000Z",
    });
    await ledger.append(input(3));

    let failure: unknown;
    try {
      await ledger.append(input(4));
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(PostgresLedgerError);
    expect(failure).toMatchObject({ code: "storage_error" });
    expect(String(failure)).not.toContain("fixture_index");
    expect(String(failure)).not.toContain("events_event_id_key");
    expect(await ledger.getHead()).toEqual({ event_count: 1, last_offset: 1 });
  });

  it("keeps migration and rollback explicit, idempotent, and schema-confined", async () => {
    await migratePostgresEventLedger(sql);
    const [{ schema_name: migrated }] = await sql<{ schema_name: string | null }[]>`
      SELECT to_regnamespace('osborn_brain')::text AS schema_name
    `;
    expect(migrated).toBe("osborn_brain");

    await expect(rollbackPostgresEventLedger(sql, "wrong-confirmation")).rejects.toThrow(
      /confirmation/,
    );
    await rollbackPostgresEventLedger(sql, POSTGRES_LEDGER_ROLLBACK_CONFIRMATION);
    const [{ schema_name: rolledBack }] = await sql<{ schema_name: string | null }[]>`
      SELECT to_regnamespace('osborn_brain')::text AS schema_name
    `;
    expect(rolledBack).toBeNull();

    const migrationPath = resolve(
      import.meta.dir,
      "../migrations/postgres/001_osborn_brain_event_ledger.sql",
    );
    const rollbackPath = resolve(
      import.meta.dir,
      "../migrations/postgres/001_osborn_brain_event_ledger.rollback.sql",
    );
    const fileSql = new SQL(databaseUrl, { max: 1, prepare: false });
    await fileSql.file(migrationPath);
    const [{ schema_name: fileMigrated }] = await sql<{ schema_name: string | null }[]>`
      SELECT to_regnamespace('osborn_brain')::text AS schema_name
    `;
    expect(fileMigrated).toBe("osborn_brain");
    await fileSql.file(rollbackPath);
    const [{ schema_name: fileRolledBack }] = await sql<{ schema_name: string | null }[]>`
      SELECT to_regnamespace('osborn_brain')::text AS schema_name
    `;
    expect(fileRolledBack).toBeNull();
    await fileSql.close({ timeout: 1 });
  });
});

async function expectDatabaseRejection(query: Promise<unknown>): Promise<void> {
  let rejected = false;
  try {
    await query;
  } catch {
    rejected = true;
  }
  expect(rejected).toBeTrue();
}
