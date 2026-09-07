import type { SQL, TransactionSQL } from "bun";

import {
  EventLedgerContractError,
  type EventLedgerHead,
  type LedgerEvent,
  validateLedgerEvent,
} from "../domain/event-ledger.ts";
import {
  type PostgresEventLedgerStore,
  type PostgresEventLedgerTransaction,
  PostgresLedgerError,
} from "./postgres-event-ledger.ts";

interface EventTextRow {
  readonly event_json: string;
}

interface HeadRow {
  readonly event_count: bigint | number | string;
  readonly last_offset: bigint | number | string;
}

interface VersionRow {
  readonly schema_version: bigint | number | string;
}

const schemaVersion = 1;

export const POSTGRES_LEDGER_ROLLBACK_CONFIRMATION = "DROP_OSBORN_BRAIN_CANARY_SCHEMA";

export class BunSqlPostgresEventStore implements PostgresEventLedgerStore {
  readonly #sql: SQL;

  constructor(sql: SQL) {
    this.#sql = sql;
  }

  async withinTransaction<T>(
    operation: (transaction: PostgresEventLedgerTransaction) => Promise<T>,
  ): Promise<T> {
    return safePostgresOperation(() =>
      this.#sql.begin(async (transaction) =>
        operation(new BunSqlPostgresEventTransaction(transaction)),
      ),
    );
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<LedgerEvent | null> {
    return safePostgresOperation(async () => {
      const rows = await this.#sql<EventTextRow[]>`
        SELECT event_json::text AS event_json
        FROM osborn_brain.events
        WHERE idempotency_key = ${idempotencyKey}
        LIMIT 1
      `;
      return rows[0] ? eventFromRow(rows[0]) : null;
    });
  }

  async readAfter(afterOffset: number, limit: number): Promise<readonly LedgerEvent[]> {
    return safePostgresOperation(async () => {
      const rows = await this.#sql<EventTextRow[]>`
        SELECT event_json::text AS event_json
        FROM osborn_brain.events
        WHERE "offset" > ${afterOffset}
        ORDER BY "offset" ASC
        LIMIT ${limit}
      `;
      return rows.map(eventFromRow);
    });
  }

  async getHead(): Promise<EventLedgerHead> {
    return safePostgresOperation(async () => {
      const rows = await this.#sql<HeadRow[]>`
        SELECT event_count, last_offset
        FROM osborn_brain.ledger_head
        WHERE authority_key = 1
        LIMIT 1
      `;
      return headFromRow(rows[0]);
    });
  }
}

class BunSqlPostgresEventTransaction implements PostgresEventLedgerTransaction {
  readonly #sql: TransactionSQL;

  constructor(sql: TransactionSQL) {
    this.#sql = sql;
  }

  async lockHead(): Promise<EventLedgerHead> {
    const rows = await this.#sql<HeadRow[]>`
      SELECT event_count, last_offset
      FROM osborn_brain.ledger_head
      WHERE authority_key = 1
      FOR UPDATE
    `;
    return headFromRow(rows[0]);
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<LedgerEvent | null> {
    const rows = await this.#sql<EventTextRow[]>`
      SELECT event_json::text AS event_json
      FROM osborn_brain.events
      WHERE idempotency_key = ${idempotencyKey}
      LIMIT 1
    `;
    return rows[0] ? eventFromRow(rows[0]) : null;
  }

  async insert(event: LedgerEvent): Promise<void> {
    await this.#sql`
      INSERT INTO osborn_brain.events (
        "offset",
        event_id,
        idempotency_key,
        event_json
      ) VALUES (
        ${event.offset},
        ${event.event_id},
        ${event.idempotency_key},
        ${event}::jsonb
      )
    `;
  }

  async advanceHead(head: EventLedgerHead): Promise<void> {
    const rows = await this.#sql<HeadRow[]>`
      UPDATE osborn_brain.ledger_head
      SET event_count = ${head.event_count}, last_offset = ${head.last_offset}
      WHERE authority_key = 1
      RETURNING event_count, last_offset
    `;
    const persisted = headFromRow(rows[0]);
    if (persisted.event_count !== head.event_count || persisted.last_offset !== head.last_offset) {
      throw new PostgresLedgerError("corrupt_head", "Postgres ledger head update diverged.");
    }
  }
}

export async function migratePostgresEventLedger(sql: SQL): Promise<void> {
  await sql`CREATE SCHEMA IF NOT EXISTS osborn_brain`;
  await sql`
    CREATE TABLE IF NOT EXISTS osborn_brain.ledger_head (
      authority_key smallint PRIMARY KEY CHECK (authority_key = 1),
      schema_version integer NOT NULL,
      event_count bigint NOT NULL CHECK (event_count >= 0),
      last_offset bigint NOT NULL CHECK (last_offset >= 0),
      CHECK (event_count = last_offset)
    )
  `;
  await sql`
    INSERT INTO osborn_brain.ledger_head (
      authority_key,
      schema_version,
      event_count,
      last_offset
    ) VALUES (1, 1, 0, 0)
    ON CONFLICT (authority_key) DO NOTHING
  `;
  const versions = await sql<VersionRow[]>`
    SELECT schema_version
    FROM osborn_brain.ledger_head
    WHERE authority_key = 1
  `;
  if (parseSafeInteger(versions[0]?.schema_version, "schema_version") !== schemaVersion) {
    throw new PostgresLedgerError(
      "unsupported_schema_version",
      "Postgres event ledger schema version is unsupported.",
    );
  }

  await sql`
    CREATE TABLE IF NOT EXISTS osborn_brain.events (
      "offset" bigint PRIMARY KEY,
      event_id text NOT NULL UNIQUE,
      idempotency_key text NOT NULL UNIQUE,
      event_json jsonb NOT NULL,
      CHECK (event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$'),
      CHECK (event_json->>'offset' = "offset"::text),
      CHECK (event_json->>'event_id' = event_id),
      CHECK (event_json->>'idempotency_key' = idempotency_key)
    )
  `;
  await sql`
    CREATE OR REPLACE FUNCTION osborn_brain.enforce_contiguous_event_offset()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    DECLARE expected_offset bigint;
    BEGIN
      SELECT last_offset + 1
      INTO expected_offset
      FROM osborn_brain.ledger_head
      WHERE authority_key = 1
      FOR UPDATE;
      IF NEW."offset" <> expected_offset THEN
        RAISE EXCEPTION 'event offset must be contiguous' USING ERRCODE = '55000';
      END IF;
      RETURN NEW;
    END;
    $$
  `;
  await sql`
    CREATE OR REPLACE FUNCTION osborn_brain.reject_event_mutation()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
      RAISE EXCEPTION 'events are append-only' USING ERRCODE = '55000';
    END;
    $$
  `;
  await sql`DROP TRIGGER IF EXISTS events_require_contiguous_insert ON osborn_brain.events`;
  await sql`
    CREATE TRIGGER events_require_contiguous_insert
    BEFORE INSERT ON osborn_brain.events
    FOR EACH ROW EXECUTE FUNCTION osborn_brain.enforce_contiguous_event_offset()
  `;
  await sql`DROP TRIGGER IF EXISTS events_reject_update ON osborn_brain.events`;
  await sql`
    CREATE TRIGGER events_reject_update
    BEFORE UPDATE ON osborn_brain.events
    FOR EACH ROW EXECUTE FUNCTION osborn_brain.reject_event_mutation()
  `;
  await sql`DROP TRIGGER IF EXISTS events_reject_delete ON osborn_brain.events`;
  await sql`
    CREATE TRIGGER events_reject_delete
    BEFORE DELETE ON osborn_brain.events
    FOR EACH ROW EXECUTE FUNCTION osborn_brain.reject_event_mutation()
  `;
}

export async function rollbackPostgresEventLedger(sql: SQL, confirmation: string): Promise<void> {
  if (confirmation !== POSTGRES_LEDGER_ROLLBACK_CONFIRMATION) {
    throw new PostgresLedgerError(
      "rollback_confirmation_required",
      "Postgres ledger rollback requires the exact disposable-schema confirmation.",
    );
  }
  await sql`DROP SCHEMA IF EXISTS osborn_brain CASCADE`;
}

function eventFromRow(row: EventTextRow): LedgerEvent {
  return validateLedgerEvent(JSON.parse(row.event_json) as unknown);
}

function headFromRow(row: HeadRow | undefined): EventLedgerHead {
  if (!row) {
    throw new PostgresLedgerError("corrupt_head", "Postgres ledger head row is missing.");
  }
  return {
    event_count: parseSafeInteger(row.event_count, "event_count"),
    last_offset: parseSafeInteger(row.last_offset, "last_offset"),
  };
}

function parseSafeInteger(value: bigint | number | string | undefined, field: string): number {
  const parsed = typeof value === "bigint" ? Number(value) : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new PostgresLedgerError("corrupt_head", `Postgres ledger ${field} is invalid.`);
  }
  return parsed;
}

async function safePostgresOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof PostgresLedgerError || error instanceof EventLedgerContractError) {
      throw error;
    }
    throw new PostgresLedgerError(
      "storage_error",
      "Postgres event ledger operation failed without exposing database detail.",
    );
  }
}
