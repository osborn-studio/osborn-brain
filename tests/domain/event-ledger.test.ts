import { describe, expect, it } from "bun:test";

import eventSchema from "../../config/event.schema.json" with { type: "json" };
import {
  type AppendEventInput,
  type AppendEventResult,
  CORE_EVENT_TYPES,
  type EventLedger,
  EventLedgerContractError,
  type EventLedgerContractErrorCode,
  type EventLedgerHead,
  exportEventJsonl,
  type LedgerEvent,
  parseEventId,
  validateLedgerEvent,
  verifyEventJsonl,
} from "../../src/domain/event-ledger.ts";
import canonicalCreatedFixture from "../fixtures/events/canonical-created.json" with {
  type: "json",
};
import canonicalDeletedFixture from "../fixtures/events/canonical-deleted.json" with {
  type: "json",
};

const EVENT_IDS = [
  parseEventId("evt_01J00000000000000000000000"),
  parseEventId("evt_01J00000000000000000000001"),
];

const createdInput = {
  event_type: "canonical.created",
  aggregate_type: "canonical",
  aggregate_id: "cnt_01J00000000000000000000000",
  occurred_at: "2026-07-18T10:00:00.000Z",
  actor: { actor_type: "system", actor_id: "osborn-brain" },
  idempotency_key: "canonical:create:alpha",
  causation_event_id: null,
  correlation_id: "cor_fixture_alpha",
  payload: {
    canonical_id: "cnt_01J00000000000000000000000",
    object_type: "decision",
    path: "decisions/alpha.md",
    slug: "decisions/alpha",
  },
} satisfies AppendEventInput;

function expectContractError(code: EventLedgerContractErrorCode, action: () => unknown): void {
  try {
    action();
    throw new Error(`Expected EventLedgerContractError(${code})`);
  } catch (error) {
    expect(error).toBeInstanceOf(EventLedgerContractError);
    expect((error as EventLedgerContractError).code).toBe(code);
  }
}

class ContractLedger implements EventLedger {
  readonly #events: LedgerEvent[] = [];
  readonly #byIdempotencyKey = new Map<string, LedgerEvent>();

  async append(input: AppendEventInput): Promise<AppendEventResult> {
    const duplicate = this.#byIdempotencyKey.get(input.idempotency_key);
    if (duplicate) return { status: "duplicate", event: duplicate };

    const offset = this.#events.length + 1;
    const eventId = EVENT_IDS[offset - 1];
    if (!eventId) throw new Error("Contract fixture exhausted event IDs");
    const event = validateLedgerEvent({
      event_version: 1,
      event_id: eventId,
      offset,
      recorded_at: `2026-07-18T10:00:0${offset}.000Z`,
      ...input,
    });
    this.#events.push(event);
    this.#byIdempotencyKey.set(input.idempotency_key, event);
    return { status: "appended", event };
  }

  async getByIdempotencyKey(idempotencyKey: string): Promise<LedgerEvent | null> {
    return this.#byIdempotencyKey.get(idempotencyKey) ?? null;
  }

  async readAfter(afterOffset: number, limit: number): Promise<readonly LedgerEvent[]> {
    return this.#events.filter((event) => event.offset > afterOffset).slice(0, limit);
  }

  async getHead(): Promise<EventLedgerHead> {
    return {
      event_count: this.#events.length,
      last_offset: this.#events.at(-1)?.offset ?? 0,
    };
  }
}

describe("event ledger contract", () => {
  it("validates both ADR fixtures and rejects unknown envelope fields", () => {
    const event = validateLedgerEvent(canonicalCreatedFixture);
    expect(event.event_type).toBe("canonical.created");
    expect(validateLedgerEvent(canonicalDeletedFixture).event_type).toBe("canonical.deleted");

    expect(() => validateLedgerEvent({ ...event, api_key: "must-not-fit-schema" })).toThrow(
      "Invalid ledger event",
    );
  });

  it("keeps the TypeScript event-type contract aligned with the JSON Schema", () => {
    expect(eventSchema.properties.event_type.enum).toEqual([...CORE_EVENT_TYPES]);
  });

  it("makes idempotency keys unique and returns the original event for a duplicate request", async () => {
    const ledger = new ContractLedger();
    const first = await ledger.append(createdInput);
    const duplicate = await ledger.append({
      ...createdInput,
      payload: { canonical_id: "must-not-replace-original" },
    });

    expect(first.status).toBe("appended");
    expect(duplicate).toEqual({ status: "duplicate", event: first.event });
    expect(await ledger.getHead()).toEqual({ event_count: 1, last_offset: 1 });
    expect(await ledger.getByIdempotencyKey(createdInput.idempotency_key)).toEqual(first.event);
  });

  it("assigns continuous offsets and exposes only append/read/head operations", async () => {
    const ledger = new ContractLedger();
    const first = await ledger.append(createdInput);
    const second = await ledger.append({
      ...createdInput,
      event_type: "canonical.renamed",
      occurred_at: "2026-07-18T10:01:00.000Z",
      idempotency_key: "canonical:rename:alpha:1",
      causation_event_id: first.event.event_id,
      payload: { canonical_id: createdInput.aggregate_id, old_slug: "alpha", new_slug: "alpha-2" },
    });

    expect(second.status).toBe("appended");
    expect((await ledger.readAfter(0, 10)).map((event) => event.offset)).toEqual([1, 2]);
    expect((await ledger.readAfter(1, 10)).map((event) => event.offset)).toEqual([2]);
    expect(await ledger.getHead()).toEqual({ event_count: 2, last_offset: 2 });
  });

  it("exports byte-identical canonical JSONL with a chained checksum", async () => {
    const ledger = new ContractLedger();
    const first = await ledger.append(createdInput);
    await ledger.append({
      ...createdInput,
      event_type: "canonical.renamed",
      occurred_at: "2026-07-18T10:01:00.000Z",
      idempotency_key: "canonical:rename:alpha:1",
      causation_event_id: first.event.event_id,
      payload: { canonical_id: createdInput.aggregate_id, old_slug: "alpha", new_slug: "alpha-2" },
    });
    const events = await ledger.readAfter(0, 10);

    const firstExport = exportEventJsonl(events, { startOffset: 1, previousChecksum: null });
    const secondExport = exportEventJsonl(events, { startOffset: 1, previousChecksum: null });

    expect(secondExport).toEqual(firstExport);
    expect(firstExport.jsonl.endsWith("\n")).toBe(true);
    expect(firstExport.manifest).toMatchObject({
      export_version: 1,
      from_offset: 1,
      to_offset: 2,
      event_count: 2,
      previous_checksum: null,
    });
    expect(firstExport.manifest.head_checksum).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(firstExport.manifest.byte_checksum).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(verifyEventJsonl(firstExport.jsonl, { startOffset: 1, previousChecksum: null })).toEqual(
      firstExport.manifest,
    );

    const firstEvent = events[0];
    const secondEvent = events[1];
    if (!firstEvent || !secondEvent) throw new Error("Expected two contract events");
    const firstChunk = exportEventJsonl([firstEvent], {
      startOffset: 1,
      previousChecksum: null,
    });
    const secondChunk = exportEventJsonl([secondEvent], {
      startOffset: 2,
      previousChecksum: firstChunk.manifest.head_checksum,
    });
    expect(secondChunk.manifest.previous_checksum).toBe(firstChunk.manifest.head_checksum);
    expect(
      verifyEventJsonl(secondChunk.jsonl, {
        startOffset: 2,
        previousChecksum: firstChunk.manifest.head_checksum,
      }),
    ).toEqual(secondChunk.manifest);
  });

  it("rejects offset gaps, checksum tampering, and a broken cross-export chain", async () => {
    const ledger = new ContractLedger();
    const first = await ledger.append(createdInput);
    const second = await ledger.append({
      ...createdInput,
      event_type: "canonical.renamed",
      occurred_at: "2026-07-18T10:01:00.000Z",
      idempotency_key: "canonical:rename:alpha:1",
      causation_event_id: first.event.event_id,
      payload: { canonical_id: createdInput.aggregate_id, old_slug: "alpha", new_slug: "alpha-2" },
    });

    expectContractError("non_contiguous_offset", () =>
      exportEventJsonl(
        [
          { ...first.event, offset: 1 },
          { ...second.event, offset: 3 },
        ],
        {
          startOffset: 1,
          previousChecksum: null,
        },
      ),
    );

    const exported = exportEventJsonl([first.event, second.event], {
      startOffset: 1,
      previousChecksum: null,
    });
    expectContractError("checksum_mismatch", () =>
      verifyEventJsonl(exported.jsonl.replace("decisions/alpha.md", "decisions/tampered.md"), {
        startOffset: 1,
        previousChecksum: null,
      }),
    );
    expectContractError("checksum_chain_mismatch", () =>
      verifyEventJsonl(exported.jsonl, {
        startOffset: 1,
        previousChecksum: `sha256:${"0".repeat(64)}`,
      }),
    );
  });
});
