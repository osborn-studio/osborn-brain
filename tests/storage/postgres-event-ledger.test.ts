import { describe, expect, it } from "bun:test";

import {
  type AppendEventInput,
  exportEventJsonl,
  type LedgerEvent,
  parseEventId,
} from "../../src/domain/event-ledger.ts";
import {
  PostgresEventLedger,
  type PostgresEventLedgerStore,
  type PostgresEventLedgerTransaction,
  PostgresLedgerError,
} from "../../src/storage/postgres-event-ledger.ts";

function eventIdFactory(): () => ReturnType<typeof parseEventId> {
  let index = 0;
  return () => {
    const suffix = String(index++).padStart(2, "0");
    return parseEventId(`evt_01J400000000000000000000${suffix}`);
  };
}

function input(index: number, idempotencyKey = `fixture:postgres:${index}`): AppendEventInput {
  return {
    event_type: index % 2 === 0 ? "canonical.created" : "canonical.renamed",
    aggregate_type: "canonical",
    aggregate_id: "cnt_01J20000000000000000000000",
    occurred_at: `2026-07-18T14:${String(index).padStart(2, "0")}:00.000Z`,
    actor: { actor_type: "system", actor_id: "postgres-contract" },
    idempotency_key: idempotencyKey,
    causation_event_id: null,
    correlation_id: `cor_postgres_${index}`,
    payload: { fixture_index: index },
  };
}

describe("PostgresEventLedger", () => {
  it("preserves the P0 continuous-offset and duplicate contract", async () => {
    const store = new MemoryPostgresStore();
    const ledger = new PostgresEventLedger({
      store,
      eventIdFactory: eventIdFactory(),
      now: () => "2026-07-18T15:00:00.000Z",
    });

    const first = await ledger.append(input(0));
    const second = await ledger.append(input(1));
    const duplicate = await ledger.append(input(99, "fixture:postgres:0"));

    expect(first.status).toBe("appended");
    expect(second.status).toBe("appended");
    expect(duplicate).toEqual({ status: "duplicate", event: first.event });
    expect(await ledger.getHead()).toEqual({ event_count: 2, last_offset: 2 });
    expect((await ledger.readAfter(0, 10)).map((event) => event.offset)).toEqual([1, 2]);
    expect(await ledger.getByIdempotencyKey("fixture:postgres:0")).toEqual(first.event);
  });

  it("imports a verified P0 JSONL export only into an empty authority", async () => {
    const sourceStore = new MemoryPostgresStore();
    const source = new PostgresEventLedger({
      store: sourceStore,
      eventIdFactory: eventIdFactory(),
      now: () => "2026-07-18T15:00:00.000Z",
    });
    await source.append(input(0));
    await source.append(input(1));
    const events = await source.readAfter(0, 10);
    const exported = exportEventJsonl(events, { startOffset: 1, previousChecksum: null });

    const target = new PostgresEventLedger({ store: new MemoryPostgresStore() });
    const manifest = await target.importJsonl(exported.jsonl, {
      startOffset: 1,
      previousChecksum: null,
    });

    expect(manifest).toEqual(exported.manifest);
    expect(await target.readAfter(0, 10)).toEqual(events);
    await expect(
      target.importJsonl(exported.jsonl, { startOffset: 1, previousChecksum: null }),
    ).rejects.toMatchObject({ code: "import_requires_empty_ledger" });
  });

  it("validates read ranges before touching the store", async () => {
    const store = new MemoryPostgresStore();
    const ledger = new PostgresEventLedger({ store });

    await expect(ledger.readAfter(-1, 1)).rejects.toBeInstanceOf(PostgresLedgerError);
    await expect(ledger.readAfter(0, 10_001)).rejects.toMatchObject({
      code: "invalid_read_range",
    });
    expect(store.readCount).toBe(0);
  });
});

class MemoryPostgresStore implements PostgresEventLedgerStore {
  #events: LedgerEvent[] = [];
  #transactionTail: Promise<void> = Promise.resolve();
  readCount = 0;

  async withinTransaction<T>(
    operation: (transaction: PostgresEventLedgerTransaction) => Promise<T>,
  ): Promise<T> {
    let release = (): void => {};
    const previous = this.#transactionTail;
    this.#transactionTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    const snapshot = structuredClone(this.#events);
    try {
      return await operation({
        lockHead: async () => this.getHead(),
        findByIdempotencyKey: async (key) =>
          this.#events.find((event) => event.idempotency_key === key) ?? null,
        insert: async (event) => {
          if (this.#events.some((candidate) => candidate.offset === event.offset)) {
            throw new Error("duplicate offset");
          }
          this.#events.push(structuredClone(event));
        },
        advanceHead: async (head) => {
          if (
            head.event_count !== this.#events.length ||
            head.last_offset !== this.#events.length
          ) {
            throw new Error("invalid head");
          }
        },
      });
    } catch (error) {
      this.#events = snapshot;
      throw error;
    } finally {
      release();
    }
  }

  async findByIdempotencyKey(key: string): Promise<LedgerEvent | null> {
    return this.#events.find((event) => event.idempotency_key === key) ?? null;
  }

  async readAfter(afterOffset: number, limit: number): Promise<readonly LedgerEvent[]> {
    this.readCount += 1;
    return this.#events.filter((event) => event.offset > afterOffset).slice(0, limit);
  }

  async getHead(): Promise<{ event_count: number; last_offset: number }> {
    return { event_count: this.#events.length, last_offset: this.#events.at(-1)?.offset ?? 0 };
  }
}
