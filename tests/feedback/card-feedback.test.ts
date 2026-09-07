import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import Ajv from "ajv";

import feedbackEventSchema from "../../config/card-feedback-event.schema.json" with {
  type: "json",
};
import { parseCanonicalId } from "../../src/domain/canonical-identity.ts";
import { parseEventId } from "../../src/domain/event-ledger.ts";
import {
  CardFeedbackError,
  type CardFeedbackRequest,
  type CardFeedbackSubject,
  projectCardFeedback,
  recordCardFeedback,
} from "../../src/feedback/card-feedback.ts";
import { SQLiteEventLedger } from "../../src/storage/sqlite-event-ledger.ts";

const SUBJECT: CardFeedbackSubject = {
  cardId: "card_6fa91ccc562fb8262eb5db45c99c306a",
  canonicalId: parseCanonicalId("cnt_01J20000000000000000000026"),
  sourceEventOffset: 56,
};
const temporaryDirectories: string[] = [];
const validateFeedbackEvent = new Ajv({ allErrors: true, strict: true }).compile(
  feedbackEventSchema,
);

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function eventIdFactory(): () => ReturnType<typeof parseEventId> {
  let index = 0;
  return () => {
    const suffix = String(index++).padStart(2, "0");
    return parseEventId(`evt_01J400000000000000000000${suffix}`);
  };
}

async function ledger(): Promise<SQLiteEventLedger> {
  const root = process.env.TEST_TMPDIR ?? tmpdir();
  const directory = await mkdtemp(path.join(root, "osborn-feedback-test-"));
  temporaryDirectories.push(directory);
  return new SQLiteEventLedger({
    path: path.join(directory, "ledger.sqlite"),
    eventIdFactory: eventIdFactory(),
    now: () => "2026-07-18T12:00:00.000Z",
  });
}

function request(
  eventLedger: SQLiteEventLedger,
  command: CardFeedbackRequest["command"],
  index: number,
  overrides: Partial<CardFeedbackRequest> = {},
): CardFeedbackRequest {
  return {
    ledger: eventLedger,
    subject: SUBJECT,
    command,
    occurredAt: `2026-07-18T${String(13 + index).padStart(2, "0")}:00:00.000Z`,
    actor: {
      actor_type: command.type === "shown" || command.type === "expired" ? "system" : "user",
      actor_id: command.type === "shown" || command.type === "expired" ? "today-service" : "osborn",
    },
    idempotencyKey: `feedback:${SUBJECT.cardId}:${index}`,
    correlationId: "cor_today_fixture",
    ...overrides,
  };
}

async function shown(eventLedger: SQLiteEventLedger, index = 0) {
  return recordCardFeedback(request(eventLedger, { type: "shown" }, index));
}

describe("card feedback lifecycle", () => {
  it("records schema-valid shown/opened/dismissed events with structured reasons", async () => {
    const eventLedger = await ledger();
    const sourceSnapshot = Object.freeze({ ...SUBJECT });
    const sourcePath = path.join(
      import.meta.dir,
      "../../fixtures/canonical/03_project-decisions/pd-07-summit-july-decision.md",
    );
    const sourceBytesBefore = await Bun.file(sourcePath).bytes();
    await shown(eventLedger);
    await recordCardFeedback(request(eventLedger, { type: "opened" }, 1));
    const dismissed = await recordCardFeedback(
      request(
        eventLedger,
        { type: "dismissed", reason: { code: "irrelevant", detail: "No longer applies." } },
        2,
      ),
    );
    const events = await eventLedger.readAfter(0, 100);

    expect(events.map((event) => event.event_type)).toEqual([
      "card.shown",
      "card.opened",
      "card.dismissed",
    ]);
    expect(events.every((event) => validateFeedbackEvent(event))).toBe(true);
    expect(dismissed.event.payload).toMatchObject({
      before_state: "opened",
      after_state: "dismissed",
      reason: { code: "irrelevant", detail: "No longer applies." },
    });
    expect(
      validateFeedbackEvent({
        ...dismissed.event,
        payload: {
          ...dismissed.event.payload,
          reason: { code: "other", detail: null },
        },
      }),
    ).toBe(false);
    expect(dismissed.projection.state).toBe("dismissed");
    expect(dismissed.projection.active_undo_token).toMatch(/^undo_[0-9a-f]{32}$/);
    expect(SUBJECT).toEqual(sourceSnapshot);
    expect(await Bun.file(sourcePath).bytes()).toEqual(sourceBytesBefore);
    eventLedger.close();
  });

  it("enforces the transition table and does not append invalid terminal transitions", async () => {
    const invalidInitial = await ledger();
    await expect(
      recordCardFeedback(request(invalidInitial, { type: "opened" }, 0)),
    ).rejects.toMatchObject({ code: "invalid_transition" });
    expect(await invalidInitial.getHead()).toEqual({ event_count: 0, last_offset: 0 });
    invalidInitial.close();

    const eventLedger = await ledger();
    await shown(eventLedger);
    await expect(
      recordCardFeedback(
        request(eventLedger, { type: "opened" }, 1, {
          occurredAt: "2026-07-18T12:59:59.999Z",
        }),
      ),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await recordCardFeedback(request(eventLedger, { type: "acted" }, 1));
    await expect(
      recordCardFeedback(
        request(
          eventLedger,
          { type: "dismissed", reason: { code: "already_known", detail: null } },
          2,
        ),
      ),
    ).rejects.toBeInstanceOf(CardFeedbackError);
    expect(await eventLedger.getHead()).toEqual({ event_count: 2, last_offset: 2 });
    eventLedger.close();

    const expiresUnshown = await ledger();
    const expired = await recordCardFeedback(
      request(expiresUnshown, { type: "expired", reason: { code: "window_ended" } }, 0),
    );
    expect(expired.projection.state).toBe("expired");
    expiresUnshown.close();
  });

  it("returns the original event for an idempotent retry and rejects key collisions", async () => {
    const eventLedger = await ledger();
    const firstRequest = request(eventLedger, { type: "shown" }, 0);
    const first = await recordCardFeedback(firstRequest);
    const duplicate = await recordCardFeedback(firstRequest);

    expect(first.status).toBe("appended");
    expect(duplicate).toMatchObject({ status: "duplicate", event: first.event });
    expect(await eventLedger.getHead()).toEqual({ event_count: 1, last_offset: 1 });
    await expect(
      recordCardFeedback(
        request(eventLedger, { type: "opened" }, 1, {
          idempotencyKey: firstRequest.idempotencyKey,
        }),
      ),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect(await eventLedger.getHead()).toEqual({ event_count: 1, last_offset: 1 });
    eventLedger.close();
  });

  it("supports due resurfacing and undo by appending history", async () => {
    const eventLedger = await ledger();
    await shown(eventLedger);
    const snoozed = await recordCardFeedback(
      request(eventLedger, { type: "snoozed", snoozeUntil: "2026-07-21T00:00:00.000Z" }, 1),
    );
    await expect(
      recordCardFeedback(
        request(eventLedger, { type: "shown" }, 2, {
          occurredAt: "2026-07-20T23:59:59.999Z",
        }),
      ),
    ).rejects.toMatchObject({ code: "snooze_not_due" });

    const undone = await recordCardFeedback(
      request(
        eventLedger,
        {
          type: "undo",
          targetEventId: snoozed.event.event_id,
          undoToken: snoozed.projection.active_undo_token ?? "",
        },
        3,
      ),
    );
    expect(undone.projection.state).toBe("shown");
    expect(undone.projection.undone_event_ids).toEqual([snoozed.event.event_id]);

    const snoozedAgain = await recordCardFeedback(
      request(eventLedger, { type: "snoozed", snoozeUntil: "2026-07-22T00:00:00.000Z" }, 4),
    );
    const resurfaced = await recordCardFeedback(
      request(eventLedger, { type: "shown" }, 5, {
        occurredAt: "2026-07-22T00:00:00.000Z",
      }),
    );
    expect(snoozedAgain.projection.state).toBe("snoozed");
    expect(resurfaced.projection.state).toBe("shown");
    expect(await eventLedger.getHead()).toEqual({ event_count: 5, last_offset: 5 });
    eventLedger.close();
  });

  it("undoes only the latest active transition with its matching token", async () => {
    const eventLedger = await ledger();
    const presented = await shown(eventLedger);
    const opened = await recordCardFeedback(request(eventLedger, { type: "opened" }, 1));
    const acted = await recordCardFeedback(request(eventLedger, { type: "acted" }, 2));

    await expect(
      recordCardFeedback(
        request(
          eventLedger,
          {
            type: "undo",
            targetEventId: opened.event.event_id,
            undoToken: opened.event.payload.undo_token as string,
          },
          3,
        ),
      ),
    ).rejects.toMatchObject({ code: "invalid_undo_target" });
    await expect(
      recordCardFeedback(
        request(
          eventLedger,
          { type: "undo", targetEventId: acted.event.event_id, undoToken: "undo_deadbeef" },
          4,
        ),
      ),
    ).rejects.toMatchObject({ code: "invalid_undo_token" });

    const undoActed = await recordCardFeedback(
      request(
        eventLedger,
        {
          type: "undo",
          targetEventId: acted.event.event_id,
          undoToken: acted.event.payload.undo_token as string,
        },
        5,
      ),
    );
    expect(undoActed.projection.state).toBe("opened");
    const undoOpened = await recordCardFeedback(
      request(
        eventLedger,
        {
          type: "undo",
          targetEventId: opened.event.event_id,
          undoToken: opened.event.payload.undo_token as string,
        },
        6,
      ),
    );
    expect(undoOpened.projection.state).toBe("shown");

    const events = await eventLedger.readAfter(0, 100);
    expect(events).toHaveLength(5);
    expect(events.filter((event) => event.event_type === "card.undo")).toHaveLength(2);
    expect(projectCardFeedback(SUBJECT, events)).toEqual(undoOpened.projection);
    expect(undoOpened.projection.latest_transition_event_id).toBe(presented.event.event_id);
    eventLedger.close();
  });

  it("serializes concurrent terminal commands so only one can append", async () => {
    const eventLedger = await ledger();
    await shown(eventLedger);
    const outcomes = await Promise.allSettled([
      recordCardFeedback(request(eventLedger, { type: "acted" }, 1)),
      recordCardFeedback(
        request(eventLedger, { type: "dismissed", reason: { code: "privacy", detail: null } }, 2),
      ),
    ]);

    expect(outcomes.map((outcome) => outcome.status)).toEqual(["fulfilled", "rejected"]);
    expect(await eventLedger.getHead()).toEqual({ event_count: 2, last_offset: 2 });
    expect(projectCardFeedback(SUBJECT, await eventLedger.readAfter(0, 100)).state).toBe("acted");
    eventLedger.close();
  });
});
