import { Database } from "bun:sqlite";
import path from "node:path";

import {
  type AppendEventInput,
  type AppendEventResult,
  decodeVerifiedEventJsonl,
  type EventExportManifest,
  type EventExportOptions,
  type EventId,
  type EventLedger,
  type EventLedgerHead,
  type LedgerEvent,
  parseEventId,
  validateLedgerEvent,
} from "../domain/event-ledger.ts";

export interface SQLiteEventLedgerOptions {
  readonly path: string;
  readonly eventIdFactory?: () => EventId;
  readonly now?: () => string;
}

export type SQLiteLedgerErrorCode =
  | "import_requires_empty_ledger"
  | "invalid_database_path"
  | "invalid_read_range"
  | "unsupported_schema_version";

export class SQLiteLedgerError extends Error {
  constructor(
    readonly code: SQLiteLedgerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SQLiteLedgerError";
  }
}

interface EventRow {
  readonly event_json: string;
}

interface HeadRow {
  readonly event_count: number;
  readonly last_offset: number;
}

interface VersionRow {
  readonly user_version: number;
}

const schemaVersion = 1;
const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export class SQLiteEventLedger implements EventLedger {
  readonly #database: Database;
  readonly #eventIdFactory: () => EventId;
  readonly #now: () => string;

  constructor(options: SQLiteEventLedgerOptions) {
    assertDatabasePath(options.path);
    this.#database = new Database(options.path, {
      create: true,
      readwrite: true,
      safeIntegers: false,
      strict: true,
    });
    this.#eventIdFactory = options.eventIdFactory ?? createEventId;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#configureAndMigrate();
  }

  async append(input: AppendEventInput): Promise<AppendEventResult> {
    const appendImmediate = this.#database.transaction((): AppendEventResult => {
      const duplicate = this.#database
        .query<EventRow, [string]>(
          "SELECT event_json FROM events WHERE idempotency_key = ? LIMIT 1",
        )
        .get(input.idempotency_key);
      if (duplicate) {
        return { status: "duplicate", event: eventFromRow(duplicate) };
      }

      const head = this.#database
        .query<HeadRow, []>(
          "SELECT COUNT(*) AS event_count, COALESCE(MAX(offset), 0) AS last_offset FROM events",
        )
        .get();
      const offset = (head?.last_offset ?? 0) + 1;
      const event = validateLedgerEvent({
        event_version: 1,
        event_id: this.#eventIdFactory(),
        offset,
        recorded_at: this.#now(),
        ...input,
      });
      this.#database.run(
        "INSERT INTO events (offset, event_id, idempotency_key, event_json) VALUES (?, ?, ?, ?)",
        [event.offset, event.event_id, event.idempotency_key, JSON.stringify(event)],
      );
      return { status: "appended", event };
    });

    return appendImmediate.immediate();
  }

  async getByIdempotencyKey(idempotencyKey: string): Promise<LedgerEvent | null> {
    const row = this.#database
      .query<EventRow, [string]>("SELECT event_json FROM events WHERE idempotency_key = ? LIMIT 1")
      .get(idempotencyKey);
    return row ? eventFromRow(row) : null;
  }

  async readAfter(afterOffset: number, limit: number): Promise<readonly LedgerEvent[]> {
    if (
      !Number.isSafeInteger(afterOffset) ||
      afterOffset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 10_000
    ) {
      throw new SQLiteLedgerError(
        "invalid_read_range",
        "readAfter requires afterOffset >= 0 and limit between 1 and 10000.",
      );
    }
    return this.#database
      .query<EventRow, [number, number]>(
        "SELECT event_json FROM events WHERE offset > ? ORDER BY offset ASC LIMIT ?",
      )
      .all(afterOffset, limit)
      .map(eventFromRow);
  }

  async getHead(): Promise<EventLedgerHead> {
    const row = this.#database
      .query<HeadRow, []>(
        "SELECT COUNT(*) AS event_count, COALESCE(MAX(offset), 0) AS last_offset FROM events",
      )
      .get();
    return {
      event_count: row?.event_count ?? 0,
      last_offset: row?.last_offset ?? 0,
    };
  }

  async importJsonl(jsonl: string, options: EventExportOptions): Promise<EventExportManifest> {
    const verified = decodeVerifiedEventJsonl(jsonl, options);
    const importImmediate = this.#database.transaction(() => {
      const head = this.#database
        .query<HeadRow, []>(
          "SELECT COUNT(*) AS event_count, COALESCE(MAX(offset), 0) AS last_offset FROM events",
        )
        .get();
      if (
        (head?.event_count ?? 0) !== 0 ||
        options.startOffset !== 1 ||
        options.previousChecksum !== null
      ) {
        throw new SQLiteLedgerError(
          "import_requires_empty_ledger",
          "Recovery import requires an empty ledger starting at offset 1 with a null previous checksum.",
        );
      }

      for (const event of verified.events) {
        this.#database.run(
          "INSERT INTO events (offset, event_id, idempotency_key, event_json) VALUES (?, ?, ?, ?)",
          [event.offset, event.event_id, event.idempotency_key, JSON.stringify(event)],
        );
      }
    });
    importImmediate.immediate();
    return verified.manifest;
  }

  close(): void {
    this.#database.close(true);
  }

  #configureAndMigrate(): void {
    this.#database.run("PRAGMA foreign_keys = ON");
    this.#database.run("PRAGMA busy_timeout = 5000");
    this.#database.run("PRAGMA synchronous = FULL");
    if (this.#database.filename !== ":memory:") {
      this.#database.run("PRAGMA journal_mode = WAL");
    }

    const version =
      this.#database.query<VersionRow, []>("PRAGMA user_version").get()?.user_version ?? 0;
    if (version > schemaVersion) {
      throw new SQLiteLedgerError(
        "unsupported_schema_version",
        `Ledger schema ${version} is newer than supported schema ${schemaVersion}.`,
      );
    }
    if (version < schemaVersion) {
      this.#database.run(`
        CREATE TABLE IF NOT EXISTS events (
          offset INTEGER PRIMARY KEY,
          event_id TEXT NOT NULL UNIQUE,
          idempotency_key TEXT NOT NULL UNIQUE,
          event_json TEXT NOT NULL CHECK (json_valid(event_json)),
          CHECK (json_extract(event_json, '$.offset') = offset),
          CHECK (json_extract(event_json, '$.event_id') = event_id),
          CHECK (json_extract(event_json, '$.idempotency_key') = idempotency_key)
        ) STRICT
      `);
      this.#database.run(`
        CREATE TRIGGER IF NOT EXISTS events_require_contiguous_insert
        BEFORE INSERT ON events
        WHEN NEW.offset != (SELECT COALESCE(MAX(offset), 0) + 1 FROM events)
        BEGIN
          SELECT RAISE(ABORT, 'event offset must be contiguous');
        END
      `);
      this.#database.run(`
        CREATE TRIGGER IF NOT EXISTS events_reject_update
        BEFORE UPDATE ON events
        BEGIN
          SELECT RAISE(ABORT, 'events are append-only');
        END
      `);
      this.#database.run(`
        CREATE TRIGGER IF NOT EXISTS events_reject_delete
        BEFORE DELETE ON events
        BEGIN
          SELECT RAISE(ABORT, 'events are append-only');
        END
      `);
      this.#database.run(`PRAGMA user_version = ${schemaVersion}`);
    }
  }
}

function eventFromRow(row: EventRow): LedgerEvent {
  return validateLedgerEvent(JSON.parse(row.event_json) as unknown);
}

function assertDatabasePath(databasePath: string): void {
  if (
    databasePath !== ":memory:" &&
    (!path.isAbsolute(databasePath) || path.parse(databasePath).root === databasePath)
  ) {
    throw new SQLiteLedgerError(
      "invalid_database_path",
      "SQLite ledger path must be :memory: or an absolute non-root file path.",
    );
  }
}

function createEventId(): EventId {
  let remaining = Date.now();
  let timePart = "";
  for (let index = 0; index < 10; index++) {
    timePart = crockford[remaining % 32] + timePart;
    remaining = Math.floor(remaining / 32);
  }
  const random = crypto.getRandomValues(new Uint8Array(16));
  const randomPart = [...random].map((value) => crockford[value & 31]).join("");
  return parseEventId(`evt_${timePart}${randomPart}`);
}
