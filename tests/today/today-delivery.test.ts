import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseCanonicalId } from "../../src/domain/canonical-identity.ts";
import { loadValueObservationSet } from "../../src/evaluation/value-observation.ts";
import { SQLiteEventLedger } from "../../src/storage/sqlite-event-ledger.ts";
import type { TodayBriefResult } from "../../src/today/today-brief.ts";
import {
  type BrainTodayTelegramMessage,
  type BrainTodayTelegramTransport,
  TodayDeliveryService,
} from "../../src/today/today-delivery.ts";

const temporaryDirectories: string[] = [];
const NOW = "2026-07-18T17:02:00.000Z";

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

class FakeTransport implements BrainTodayTelegramTransport {
  readonly messages: BrainTodayTelegramMessage[] = [];
  fail = false;

  async deliver(message: BrainTodayTelegramMessage) {
    this.messages.push(message);
    if (this.fail) return { status: "failed" as const, reason: "unavailable" };
    return {
      status: "delivered" as const,
      messageId: String(900 + this.messages.length),
    };
  }
}

async function service(transport = new FakeTransport()) {
  const runtimeDirectory = await mkdtemp(path.join(tmpdir(), "osborn-today-delivery-test-"));
  temporaryDirectories.push(runtimeDirectory);
  let currentNow = "2026-07-18T17:00:00.000Z";
  return {
    runtimeDirectory,
    transport,
    setNow(value: string) {
      currentNow = value;
    },
    service: new TodayDeliveryService({
      runtimeDirectory,
      transport,
      now: () => currentNow,
    }),
  };
}

function brief(cardCount = 2): TodayBriefResult {
  const cards = [
    {
      card_id: "card_6fa91ccc562fb8262eb5db45c99c306a",
      canonical_id: parseCanonicalId("cnt_01J30000000000000000000001"),
      category: "gap" as const,
      kind: "evidence_gap" as const,
      title: "Q3 thesis still lacks a disconfirming source",
      path: "investment/q3-thesis.md",
      trigger_at: "2026-07-18T16:30:00.000Z",
      severity: null,
      time_critical: true,
      reason: {
        code: "actionable_evidence_gap" as const,
        detail: "Actionable time-critical gap is due within the UTC seven-day window.",
        priority_tier: 1,
        window_start: "2026-07-18T00:00:00.000Z",
        window_end: "2026-07-25T00:00:00.000Z",
      },
      provenance: [
        {
          source_event_id: "evt_01J30000000000000000000001",
          source_url: "capture://telegram/real-1",
          captured_at: "2026-07-17T16:00:00.000Z",
        },
      ],
      actions: ["open_source", "mark_acted", "snooze", "dismiss"] as const,
    },
    {
      card_id: "card_5c7c0c0a2f971f8a3455022a4f38b3c0",
      canonical_id: parseCanonicalId("cnt_01J30000000000000000000002"),
      category: "forgotten" as const,
      kind: "explicit_reminder" as const,
      title: "Revisit the July scope decision",
      path: "decisions/july-scope.md",
      trigger_at: "2026-07-20T08:00:00.000Z",
      severity: null,
      time_critical: false,
      reason: {
        code: "explicit_reminder_due" as const,
        detail: "Explicit remind_at is due within the UTC seven-day window.",
        priority_tier: 3,
        window_start: "2026-07-18T00:00:00.000Z",
        window_end: "2026-07-25T00:00:00.000Z",
      },
      provenance: [
        {
          source_event_id: "evt_01J30000000000000000000002",
          source_url: "capture://manual/real-2",
          captured_at: "2026-07-16T16:00:00.000Z",
        },
      ],
      actions: ["open_source", "mark_acted", "snooze", "dismiss"] as const,
    },
  ].slice(0, cardCount);
  return {
    schema_version: "osborn-today-brief-v1",
    state: cards.length === 0 ? "empty" : "brief",
    cards,
    source_event_offset: 80,
    generated_at: "2026-07-18T17:00:00.000Z",
    empty_message: cards.length === 0 ? "今天没有值得打扰你的内容" : null,
    decision: {
      budget: 3,
      eligible: cards.length,
      selected: cards.length,
      omitted_by_category_limit: {},
      omitted_by_budget: {},
      displacements: [],
    },
  };
}

describe("TodayDeliveryService", () => {
  it("renders a dry run without network, ledger, delivery state, or C-09 evidence", async () => {
    const target = await service();
    const result = await target.service.deliver({ brief: brief(), mode: "dry_run" });

    expect(result).toMatchObject({ state: "dry_run", delivered: 0, skipped: 0 });
    expect(result.previews).toHaveLength(2);
    expect(result.previews[0]?.buttons.map((button) => button.label)).toEqual([
      "有用",
      "仍重要",
      "稍后",
      "不相关",
      "撤销",
    ]);
    expect(result.previews[0]?.buttons.map((button) => button.callbackData.split(":")[1])).toEqual([
      "o",
      "a",
      "s",
      "d",
      "u",
    ]);
    expect(target.transport.messages).toHaveLength(0);
    expect(await Bun.file(path.join(target.runtimeDirectory, "ledger.sqlite")).exists()).toBe(
      false,
    );
    expect(
      await Bun.file(path.join(target.runtimeDirectory, "value-observations.json")).exists(),
    ).toBe(false);
  });

  it("records shown events only after successful real delivery and never duplicates a retry", async () => {
    const target = await service();
    const first = await target.service.deliver({ brief: brief(), mode: "live" });
    const retry = await target.service.deliver({ brief: brief(), mode: "live" });
    const ledger = new SQLiteEventLedger({
      path: path.join(target.runtimeDirectory, "ledger.sqlite"),
    });
    const events = await ledger.readAfter(0, 100);

    expect(first).toMatchObject({ state: "delivered", delivered: 2, skipped: 0 });
    expect(retry).toMatchObject({ state: "already_delivered", delivered: 0, skipped: 2 });
    expect(target.transport.messages).toHaveLength(2);
    expect(events.map((event) => event.event_type)).toEqual(["card.shown", "card.shown"]);
    expect(new Set(events.map((event) => event.idempotency_key)).size).toBe(2);
    expect((await stat(target.runtimeDirectory)).mode & 0o777).toBe(0o700);
    expect(
      (await stat(path.join(target.runtimeDirectory, "today-delivery.sqlite"))).mode & 0o777,
    ).toBe(0o600);
    expect((await stat(path.join(target.runtimeDirectory, "ledger.sqlite"))).mode & 0o777).toBe(
      0o600,
    );
    ledger.close();
  });

  it("never sends the same stable card identity again on a later local day", async () => {
    const target = await service();
    await target.service.deliver({ brief: brief(1), mode: "live" });
    target.setNow("2026-07-19T17:00:00.000Z");
    const nextDayBrief = {
      ...brief(1),
      generated_at: "2026-07-19T17:00:00.000Z",
    };

    const repeated = await target.service.deliver({ brief: nextDayBrief, mode: "live" });

    expect(repeated).toMatchObject({ state: "already_delivered", delivered: 0, skipped: 1 });
    expect(target.transport.messages).toHaveLength(1);
  });

  it("does not write shown events when the transport fails or the brief is empty", async () => {
    const transport = new FakeTransport();
    transport.fail = true;
    const target = await service(transport);

    await expect(target.service.deliver({ brief: brief(1), mode: "live" })).rejects.toMatchObject({
      code: "delivery_failed",
    });
    const empty = await target.service.deliver({ brief: brief(0), mode: "live" });

    expect(empty).toMatchObject({ state: "empty", delivered: 0 });
    expect(await Bun.file(path.join(target.runtimeDirectory, "ledger.sqlite")).exists()).toBe(
      false,
    );
  });

  it("turns a same-day Telegram action into feedback and a conservative real-use receipt", async () => {
    const target = await service();
    await target.service.deliver({ brief: brief(), mode: "live" });
    target.setNow(NOW);
    await target.service.recordOperations({
      maintenanceMinutes: 4,
      queue: { opening: 7, arrivals: 2, handled: 3, closing: 6 },
    });
    const result = await target.service.applyReceipts([
      {
        receiptId: "tgcb_01J50000000000000000000001",
        cardId: "card_6fa91ccc562fb8262eb5db45c99c306a",
        action: "opened",
        occurredAt: NOW,
      },
    ]);
    const evidence = await loadValueObservationSet(
      path.join(target.runtimeDirectory, "value-observations.json"),
      NOW,
    );
    const ledger = new SQLiteEventLedger({
      path: path.join(target.runtimeDirectory, "ledger.sqlite"),
    });
    const events = await ledger.readAfter(0, 100);

    expect(result).toEqual({ applied: 1, duplicates: 0, rejected: 0 });
    expect(events.map((event) => event.event_type)).toEqual([
      "card.shown",
      "card.shown",
      "card.opened",
    ]);
    expect(evidence.observations[0]).toMatchObject({
      observation_date: "2026-07-18",
      morning_flow_seconds: 120,
      maintenance_minutes: 4,
      queue: { opening: 7, arrivals: 2, handled: 3, closing: 6 },
    });
    expect(evidence.observations[0]?.cards).toEqual([
      {
        card_id: "card_5c7c0c0a2f971f8a3455022a4f38b3c0",
        shown_at: "2026-07-18T17:00:00.000Z",
        positive_action: false,
        useful: false,
        irrelevant_or_false_positive: false,
        undo: false,
      },
      {
        card_id: "card_6fa91ccc562fb8262eb5db45c99c306a",
        shown_at: "2026-07-18T17:00:00.000Z",
        positive_action: false,
        useful: true,
        irrelevant_or_false_positive: false,
        undo: false,
      },
    ]);
    ledger.close();
  });

  it("defers C-09 evidence until explicit same-day maintenance and queue facts exist", async () => {
    const target = await service();
    await target.service.deliver({ brief: brief(1), mode: "live" });
    target.setNow(NOW);

    const receipt = await target.service.applyReceipts([
      {
        receiptId: "tgcb_01J50000000000000000000004",
        cardId: "card_6fa91ccc562fb8262eb5db45c99c306a",
        action: "opened",
        occurredAt: NOW,
      },
    ]);

    expect(receipt).toEqual({ applied: 1, duplicates: 0, rejected: 0 });
    expect(
      await Bun.file(path.join(target.runtimeDirectory, "value-observations.json")).exists(),
    ).toBe(false);

    const operations = await target.service.recordOperations({
      maintenanceMinutes: 0,
      queue: { opening: 1, arrivals: 0, handled: 1, closing: 0 },
    });
    expect(operations).toEqual({ state: "recorded", observationUpdated: true });
    expect(
      await Bun.file(path.join(target.runtimeDirectory, "value-observations.json")).exists(),
    ).toBe(true);
  });

  it("undoes the latest user transition and recomputes the observation from active state", async () => {
    const target = await service();
    await target.service.deliver({ brief: brief(1), mode: "live" });
    target.setNow(NOW);
    await target.service.recordOperations({
      maintenanceMinutes: 1,
      queue: { opening: 1, arrivals: 0, handled: 1, closing: 0 },
    });

    const result = await target.service.applyReceipts([
      {
        receiptId: "tgcb_01J50000000000000000000005",
        cardId: "card_6fa91ccc562fb8262eb5db45c99c306a",
        action: "acted",
        occurredAt: "2026-07-18T17:01:00.000Z",
      },
      {
        receiptId: "tgcb_01J50000000000000000000006",
        cardId: "card_6fa91ccc562fb8262eb5db45c99c306a",
        action: "undo",
        occurredAt: NOW,
      },
    ]);
    const evidence = await loadValueObservationSet(
      path.join(target.runtimeDirectory, "value-observations.json"),
      NOW,
    );
    const ledger = new SQLiteEventLedger({
      path: path.join(target.runtimeDirectory, "ledger.sqlite"),
    });
    const events = await ledger.readAfter(0, 100);

    expect(result).toEqual({ applied: 2, duplicates: 0, rejected: 0 });
    expect(events.map((event) => event.event_type)).toEqual([
      "card.shown",
      "card.acted",
      "card.undo",
    ]);
    expect(evidence.observations[0]?.cards[0]).toMatchObject({
      positive_action: false,
      useful: false,
      irrelevant_or_false_positive: false,
      undo: true,
    });
    ledger.close();
  });

  it("rejects unreconciled or decreasing operational counters", async () => {
    const target = await service();
    await target.service.deliver({ brief: brief(1), mode: "live" });
    target.setNow(NOW);
    await target.service.recordOperations({
      maintenanceMinutes: 3,
      queue: { opening: 4, arrivals: 2, handled: 1, closing: 5 },
    });

    await expect(
      target.service.recordOperations({
        maintenanceMinutes: 2,
        queue: { opening: 4, arrivals: 2, handled: 1, closing: 5 },
      }),
    ).rejects.toMatchObject({ code: "invalid_operations" });
    await expect(
      target.service.recordOperations({
        maintenanceMinutes: 4,
        queue: { opening: 4, arrivals: 2, handled: 3, closing: 4 },
      }),
    ).rejects.toMatchObject({ code: "invalid_operations" });
  });

  it("deduplicates cloud receipt retries and rejects cross-day callbacks without backfilling", async () => {
    const target = await service();
    await target.service.deliver({ brief: brief(1), mode: "live" });
    target.setNow(NOW);
    const same = {
      receiptId: "tgcb_01J50000000000000000000002",
      cardId: "card_6fa91ccc562fb8262eb5db45c99c306a",
      action: "acted" as const,
      occurredAt: NOW,
    };
    const first = await target.service.applyReceipts([same, same]);
    const lateTarget = await service();
    await lateTarget.service.deliver({ brief: brief(1), mode: "live" });
    lateTarget.setNow("2026-07-19T07:00:00.000Z");
    const late = await lateTarget.service.applyReceipts([
      {
        ...same,
        receiptId: "tgcb_01J50000000000000000000003",
        occurredAt: "2026-07-19T07:00:00.000Z",
      },
    ]);

    expect(first).toEqual({ applied: 1, duplicates: 1, rejected: 0 });
    expect(late).toEqual({ applied: 0, duplicates: 0, rejected: 1 });
    expect(
      await Bun.file(path.join(lateTarget.runtimeDirectory, "value-observations.json")).exists(),
    ).toBe(false);
  });
});
