import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  type AppendEventInput,
  exportEventJsonl,
  parseEventId,
} from "../../src/domain/event-ledger.ts";
import { SQLiteEventLedger } from "../../src/storage/sqlite-event-ledger.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function createDatabasePath(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "osborn-ledger-test-"));
  temporaryDirectories.push(directory);
  return path.join(directory, "ledger.sqlite");
}

function eventIdFactory(): () => ReturnType<typeof parseEventId> {
  let index = 0;
  return () => {
    const suffix = String(index++).padStart(2, "0");
    return parseEventId(`evt_01J300000000000000000000${suffix}`);
  };
}

function input(index: number, idempotencyKey = `fixture:event:${index}`): AppendEventInput {
  return {
    event_type: index % 2 === 0 ? "canonical.created" : "canonical.renamed",
    aggregate_type: "canonical",
    aggregate_id: "cnt_01J20000000000000000000000",
    occurred_at: `2026-07-18T10:${String(index).padStart(2, "0")}:00.000Z`,
    actor: { actor_type: "system", actor_id: "sqlite-contract" },
    idempotency_key: idempotencyKey,
    causation_event_id: null,
    correlation_id: `cor_sqlite_${index}`,
    payload: { fixture_index: index },
  };
}

describe("SQLiteEventLedger", () => {
  it("persists continuous events, returns the original duplicate, and survives reopen", async () => {
    const databasePath = await createDatabasePath();
    const ledger = new SQLiteEventLedger({
      path: databasePath,
      eventIdFactory: eventIdFactory(),
      now: () => "2026-07-18T12:00:00.000Z",
    });
    const first = await ledger.append(input(0));
    const second = await ledger.append(input(1));
    const duplicate = await ledger.append({ ...input(0), payload: { changed: true } });

    expect(first.status).toBe("appended");
    expect(second.status).toBe("appended");
    expect(duplicate).toEqual({ status: "duplicate", event: first.event });
    expect(await ledger.getHead()).toEqual({ event_count: 2, last_offset: 2 });
    ledger.close();

    const reopened = new SQLiteEventLedger({ path: databasePath });
    expect(await reopened.readAfter(0, 10)).toEqual([first.event, second.event]);
    expect(await reopened.getByIdempotencyKey(input(0).idempotency_key)).toEqual(first.event);
    reopened.close();
  });

  it("rejects UPDATE and DELETE even through a direct SQLite connection", async () => {
    const databasePath = await createDatabasePath();
    const ledger = new SQLiteEventLedger({
      path: databasePath,
      eventIdFactory: eventIdFactory(),
      now: () => "2026-07-18T12:00:00.000Z",
    });
    const appended = await ledger.append(input(0));
    ledger.close();

    const raw = new Database(databasePath);
    expect(() =>
      raw.run("UPDATE events SET idempotency_key = ? WHERE offset = 1", ["changed"]),
    ).toThrow("events are append-only");
    expect(() => raw.run("DELETE FROM events WHERE offset = 1")).toThrow("events are append-only");
    const gapEvent = {
      ...appended.event,
      offset: 3,
      event_id: "evt_01J30000000000000000000099",
      idempotency_key: "fixture:event:gap",
    };
    expect(() =>
      raw.run(
        "INSERT INTO events (offset, event_id, idempotency_key, event_json) VALUES (?, ?, ?, ?)",
        [gapEvent.offset, gapEvent.event_id, gapEvent.idempotency_key, JSON.stringify(gapEvent)],
      ),
    ).toThrow("event offset must be contiguous");
    raw.close(true);
  });

  it("round-trips a verified JSONL export into a fresh database", async () => {
    const sourcePath = await createDatabasePath();
    const source = new SQLiteEventLedger({
      path: sourcePath,
      eventIdFactory: eventIdFactory(),
      now: () => "2026-07-18T12:00:00.000Z",
    });
    await source.append(input(0));
    await source.append(input(1));
    const sourceEvents = await source.readAfter(0, 10);
    const exported = exportEventJsonl(sourceEvents, { startOffset: 1, previousChecksum: null });
    source.close();

    const destinationPath = await createDatabasePath();
    const destination = new SQLiteEventLedger({ path: destinationPath });
    const importedManifest = await destination.importJsonl(exported.jsonl, {
      startOffset: 1,
      previousChecksum: null,
    });
    const importedEvents = await destination.readAfter(0, 10);

    expect(importedManifest).toEqual(exported.manifest);
    expect(importedEvents).toEqual(sourceEvents);
    expect(exportEventJsonl(importedEvents, { startOffset: 1, previousChecksum: null })).toEqual(
      exported,
    );
    destination.close();
  });

  it("rolls back a tampered import without consuming an offset", async () => {
    const sourcePath = await createDatabasePath();
    const source = new SQLiteEventLedger({
      path: sourcePath,
      eventIdFactory: eventIdFactory(),
      now: () => "2026-07-18T12:00:00.000Z",
    });
    await source.append(input(0));
    const exported = exportEventJsonl(await source.readAfter(0, 10), {
      startOffset: 1,
      previousChecksum: null,
    });
    source.close();

    const destinationPath = await createDatabasePath();
    const destination = new SQLiteEventLedger({ path: destinationPath });
    await expect(
      destination.importJsonl(exported.jsonl.replace("fixture_index", "tampered_index"), {
        startOffset: 1,
        previousChecksum: null,
      }),
    ).rejects.toThrow("Checksum mismatch");
    expect(await destination.getHead()).toEqual({ event_count: 0, last_offset: 0 });
    destination.close();
  });

  it("preserves one offset per unique idempotency key across a generated replay set", async () => {
    const databasePath = await createDatabasePath();
    const ledger = new SQLiteEventLedger({
      path: databasePath,
      eventIdFactory: eventIdFactory(),
      now: () => "2026-07-18T12:00:00.000Z",
    });

    for (let index = 0; index < 50; index++) {
      await ledger.append(input(index));
      await ledger.append(input(index));
    }

    const events = await ledger.readAfter(0, 100);
    expect(events).toHaveLength(50);
    expect(events.map((event) => event.offset)).toEqual(
      Array.from({ length: 50 }, (_, index) => index + 1),
    );
    expect(await ledger.getHead()).toEqual({ event_count: 50, last_offset: 50 });
    ledger.close();
  });
});
