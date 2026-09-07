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

export interface PostgresEventLedgerTransaction {
  lockHead(): Promise<EventLedgerHead>;
  findByIdempotencyKey(idempotencyKey: string): Promise<LedgerEvent | null>;
  insert(event: LedgerEvent): Promise<void>;
  advanceHead(head: EventLedgerHead): Promise<void>;
}

export interface PostgresEventLedgerStore {
  withinTransaction<T>(
    operation: (transaction: PostgresEventLedgerTransaction) => Promise<T>,
  ): Promise<T>;
  findByIdempotencyKey(idempotencyKey: string): Promise<LedgerEvent | null>;
  readAfter(afterOffset: number, limit: number): Promise<readonly LedgerEvent[]>;
  getHead(): Promise<EventLedgerHead>;
}

export interface PostgresEventLedgerOptions {
  readonly store: PostgresEventLedgerStore;
  readonly eventIdFactory?: () => EventId;
  readonly now?: () => string;
}

export type PostgresLedgerErrorCode =
  | "corrupt_head"
  | "import_requires_empty_ledger"
  | "invalid_read_range"
  | "rollback_confirmation_required"
  | "storage_error"
  | "unsupported_schema_version";

export class PostgresLedgerError extends Error {
  constructor(
    readonly code: PostgresLedgerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PostgresLedgerError";
  }
}

const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export class PostgresEventLedger implements EventLedger {
  readonly #store: PostgresEventLedgerStore;
  readonly #eventIdFactory: () => EventId;
  readonly #now: () => string;

  constructor(options: PostgresEventLedgerOptions) {
    this.#store = options.store;
    this.#eventIdFactory = options.eventIdFactory ?? createEventId;
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  async append(input: AppendEventInput): Promise<AppendEventResult> {
    return this.#store.withinTransaction(async (transaction) => {
      const head = await transaction.lockHead();
      assertContinuousHead(head);
      const duplicate = await transaction.findByIdempotencyKey(input.idempotency_key);
      if (duplicate) {
        return { status: "duplicate", event: duplicate };
      }

      const event = validateLedgerEvent({
        event_version: 1,
        event_id: this.#eventIdFactory(),
        offset: head.last_offset + 1,
        recorded_at: this.#now(),
        ...input,
      });
      await transaction.insert(event);
      await transaction.advanceHead({
        event_count: head.event_count + 1,
        last_offset: event.offset,
      });
      return { status: "appended", event };
    });
  }

  async getByIdempotencyKey(idempotencyKey: string): Promise<LedgerEvent | null> {
    return this.#store.findByIdempotencyKey(idempotencyKey);
  }

  async readAfter(afterOffset: number, limit: number): Promise<readonly LedgerEvent[]> {
    assertReadRange(afterOffset, limit);
    return this.#store.readAfter(afterOffset, limit);
  }

  async getHead(): Promise<EventLedgerHead> {
    const head = await this.#store.getHead();
    assertContinuousHead(head);
    return head;
  }

  async importJsonl(jsonl: string, options: EventExportOptions): Promise<EventExportManifest> {
    const verified = decodeVerifiedEventJsonl(jsonl, options);
    await this.#store.withinTransaction(async (transaction) => {
      const head = await transaction.lockHead();
      assertContinuousHead(head);
      if (
        head.event_count !== 0 ||
        head.last_offset !== 0 ||
        options.startOffset !== 1 ||
        options.previousChecksum !== null
      ) {
        throw new PostgresLedgerError(
          "import_requires_empty_ledger",
          "Recovery import requires an empty ledger starting at offset 1 with a null previous checksum.",
        );
      }

      let importedCount = 0;
      for (const event of verified.events) {
        await transaction.insert(event);
        importedCount += 1;
        await transaction.advanceHead({
          event_count: importedCount,
          last_offset: event.offset,
        });
      }
    });
    return verified.manifest;
  }
}

function assertReadRange(afterOffset: number, limit: number): void {
  if (
    !Number.isSafeInteger(afterOffset) ||
    afterOffset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 10_000
  ) {
    throw new PostgresLedgerError(
      "invalid_read_range",
      "readAfter requires afterOffset >= 0 and limit between 1 and 10000.",
    );
  }
}

function assertContinuousHead(head: EventLedgerHead): void {
  if (
    !Number.isSafeInteger(head.event_count) ||
    !Number.isSafeInteger(head.last_offset) ||
    head.event_count < 0 ||
    head.last_offset < 0 ||
    head.event_count !== head.last_offset
  ) {
    throw new PostgresLedgerError(
      "corrupt_head",
      "Postgres ledger head must contain equal nonnegative safe event count and offset.",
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
