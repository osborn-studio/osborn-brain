import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadValueObservationSet } from "../../src/evaluation/value-observation.ts";
import {
  SameDayValueObservationStore,
  ValueObservationStoreError,
} from "../../src/evaluation/value-observation-store.ts";

const temporaryDirectories: string[] = [];
const NOW = "2026-07-18T17:03:00.000Z";

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function store(now = NOW): Promise<{
  readonly filePath: string;
  readonly store: SameDayValueObservationStore;
}> {
  const directory = await mkdtemp(path.join(tmpdir(), "osborn-value-store-test-"));
  temporaryDirectories.push(directory);
  const filePath = path.join(directory, "value-observations.json");
  return {
    filePath,
    store: new SameDayValueObservationStore({ filePath, now: () => now }),
  };
}

function receipt(overrides: Record<string, unknown> = {}) {
  return {
    morningFlowSeconds: 90,
    maintenanceMinutes: 0,
    queue: { opening: 2, arrivals: 0, handled: 1, closing: 1 },
    cards: [
      {
        cardId: "card_6fa91ccc562fb8262eb5db45c99c306a",
        shownAt: "2026-07-18T17:00:00.000Z",
        positiveAction: true,
        useful: true,
        irrelevantOrFalsePositive: false,
        undo: false,
      },
    ],
    ...overrides,
  };
}

describe("SameDayValueObservationStore", () => {
  it("derives the local date and immutable evidence provenance from the trusted clock", async () => {
    const target = await store();
    const result = await target.store.record(receipt());
    const saved = await loadValueObservationSet(target.filePath, NOW);

    expect(result.status).toBe("appended");
    expect(saved).toMatchObject({
      schema_version: "osborn-value-observation-v1",
      data_origin: "real",
      receipt_mode: "same_day",
      time_zone: "America/Los_Angeles",
      observations: [
        {
          observation_date: "2026-07-18",
          recorded_at: NOW,
          morning_flow_seconds: 90,
          maintenance_minutes: 0,
          queue: { opening: 2, arrivals: 0, handled: 1, closing: 1 },
        },
      ],
    });
    expect((await stat(target.filePath)).mode & 0o777).toBe(0o600);
    expect((await readFile(target.filePath, "utf8")).endsWith("\n")).toBe(true);
  });

  it("fails closed before writing an invalid, future, or cross-day receipt", async () => {
    const target = await store();
    await expect(
      target.store.record(receipt({ queue: { opening: 2, arrivals: 0, handled: 2, closing: 1 } })),
    ).rejects.toBeInstanceOf(ValueObservationStoreError);
    await expect(
      target.store.record(
        receipt({
          cards: [
            {
              ...receipt().cards[0],
              shownAt: "2026-07-19T06:59:59.000Z",
            },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: "invalid_receipt" });
    expect(await Bun.file(target.filePath).exists()).toBe(false);
  });

  it("merges same-day card updates monotonically and makes retries byte-idempotent", async () => {
    const target = await store();
    await target.store.record(receipt());
    const secondReceipt = receipt({
      maintenanceMinutes: 3,
      queue: { opening: 2, arrivals: 0, handled: 2, closing: 0 },
      cards: [
        {
          cardId: "card_5c7c0c0a2f971f8a3455022a4f38b3c0",
          shownAt: "2026-07-18T17:00:01.000Z",
          positiveAction: false,
          useful: false,
          irrelevantOrFalsePositive: true,
          undo: false,
        },
      ],
    });
    const updated = await target.store.record(secondReceipt);
    const beforeRetry = await readFile(target.filePath, "utf8");
    const duplicate = await target.store.record(secondReceipt);
    const saved = await loadValueObservationSet(target.filePath, NOW);

    expect(updated.status).toBe("updated");
    expect(duplicate.status).toBe("duplicate");
    expect(await readFile(target.filePath, "utf8")).toBe(beforeRetry);
    expect(saved.observations).toHaveLength(1);
    expect(saved.observations[0]?.cards).toHaveLength(2);
    expect(saved.observations[0]).toMatchObject({
      recorded_at: NOW,
      morning_flow_seconds: 90,
      maintenance_minutes: 3,
      queue: { opening: 2, arrivals: 0, handled: 2, closing: 0 },
    });
  });

  it("serializes concurrent additions without losing either real card", async () => {
    const target = await store();
    const first = receipt({
      queue: { opening: 2, arrivals: 0, handled: 1, closing: 1 },
    });
    const second = receipt({
      queue: { opening: 2, arrivals: 0, handled: 1, closing: 1 },
      cards: [
        {
          cardId: "card_5c7c0c0a2f971f8a3455022a4f38b3c0",
          shownAt: "2026-07-18T17:00:01.000Z",
          positiveAction: false,
          useful: true,
          irrelevantOrFalsePositive: false,
          undo: false,
        },
      ],
    });

    await Promise.all([target.store.record(first), target.store.record(second)]);
    const saved = await loadValueObservationSet(target.filePath, NOW);

    expect(saved.observations[0]?.cards.map((card) => card.card_id).sort()).toEqual([
      "card_5c7c0c0a2f971f8a3455022a4f38b3c0",
      "card_6fa91ccc562fb8262eb5db45c99c306a",
    ]);
  });

  it("rejects unsafe output paths and immutable-card timestamp conflicts", async () => {
    expect(
      () => new SameDayValueObservationStore({ filePath: "runtime/value-observations.json" }),
    ).toThrow(ValueObservationStoreError);

    const target = await store();
    await target.store.record(receipt());
    await expect(
      target.store.record(
        receipt({
          cards: [
            {
              ...receipt().cards[0],
              shownAt: "2026-07-18T17:00:02.000Z",
            },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: "immutable_card_conflict" });
  });
});
