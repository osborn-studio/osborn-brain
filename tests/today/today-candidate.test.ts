import { describe, expect, it } from "bun:test";

import Ajv from "ajv";

import todayResultSchema from "../../config/today-result.schema.json" with { type: "json" };
import reminderFixture from "../../fixtures/today/p0-reminders.json" with { type: "json" };
import {
  type CanonicalRegistry,
  createCanonicalObject,
  createEmptyCanonicalRegistry,
  deleteCanonicalObject,
  parseCanonicalId,
} from "../../src/domain/canonical-identity.ts";
import {
  generateTodayCandidate,
  type TodayCandidateInput,
  TodayCandidateValidationError,
  type TodayReminderSource,
} from "../../src/today/today-candidate.ts";

const ALPHA = parseCanonicalId("cnt_01J20000000000000000000026");
const BETA = parseCanonicalId("cnt_01J20000000000000000000027");
const validateTodayResult = new Ajv({ allErrors: true, strict: true }).compile(todayResultSchema);

function registry(): CanonicalRegistry {
  let value = createCanonicalObject(createEmptyCanonicalRegistry(), {
    canonicalId: ALPHA,
    objectType: "decision",
    path: "03_project-decisions/pd-07-summit-july-decision.md",
    slug: "03_project-decisions/pd-07-summit-july-decision",
    occurredAt: "2026-07-16T08:30:00.000Z",
  });
  value = createCanonicalObject(value, {
    canonicalId: BETA,
    objectType: "decision",
    path: "decisions/beta.md",
    slug: "decisions/beta",
    occurredAt: "2026-07-16T09:00:00.000Z",
  });
  return value;
}

function fixtureReminder(): TodayReminderSource {
  const fixture = reminderFixture.reminders[0];
  if (!fixture) throw new Error("Missing Today reminder fixture");
  if (
    fixture.sensitivity !== "public" &&
    fixture.sensitivity !== "internal" &&
    fixture.sensitivity !== "sensitive" &&
    fixture.sensitivity !== "restricted"
  ) {
    throw new Error("Invalid Today reminder fixture sensitivity");
  }
  return {
    canonicalId: parseCanonicalId(fixture.canonical_id),
    title: fixture.title,
    path: fixture.path,
    remindAt: fixture.remind_at,
    sensitivity: fixture.sensitivity,
    provenance: fixture.provenance.map((source) => ({
      sourceEventId: source.source_event_id,
      sourceUrl: source.source_url,
      capturedAt: source.captured_at,
    })),
  };
}

function input(overrides: Partial<TodayCandidateInput> = {}): TodayCandidateInput {
  return {
    now: "2026-07-18T12:00:00.000Z",
    sourceEventOffset: 56,
    registry: registry(),
    authorizedCanonicalIds: [ALPHA, BETA],
    reminders: [fixtureReminder()],
    ...overrides,
  };
}

describe("generateTodayCandidate", () => {
  it("emits the grounded reminder fixture with provenance, reason, and actions", () => {
    const result = generateTodayCandidate(input());

    expect(result.state).toBe("candidate");
    expect(result.card).toMatchObject({
      canonical_id: ALPHA,
      kind: "explicit_reminder",
      remind_at: "2026-07-20T08:30:00.000Z",
      reason: { code: "explicit_reminder_due" },
      actions: ["open_source", "mark_acted", "snooze", "dismiss"],
    });
    expect(result.card?.provenance[0]?.source_event_id).toBe("evt_01J20000000000000000000026");
    expect(validateTodayResult(result)).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/decay|stability|last_interaction/i);
  });

  it("selects at most one earliest candidate independent of input order", () => {
    const later = fixtureReminder();
    const earlier: TodayReminderSource = {
      ...later,
      canonicalId: BETA,
      title: "Synthetic Beta reminder",
      path: "decisions/beta.md",
      remindAt: "2026-07-19T09:00:00.000Z",
      provenance: [
        {
          sourceEventId: "evt_01J20000000000000000000027",
          sourceUrl: "fixture://today/beta",
          capturedAt: "2026-07-16T09:00:00.000Z",
        },
      ],
    };

    const forward = generateTodayCandidate(input({ reminders: [later, earlier] }));
    const reverse = generateTodayCandidate(input({ reminders: [earlier, later] }));

    expect(forward.card?.canonical_id).toBe(BETA);
    expect(reverse.card?.canonical_id).toBe(BETA);
    expect(forward.card?.card_id).toBe(reverse.card?.card_id);
    expect(Array.isArray(forward.card)).toBe(false);

    const tiedForward = generateTodayCandidate(
      input({ reminders: [later, { ...earlier, remindAt: later.remindAt }] }),
    );
    const tiedReverse = generateTodayCandidate(
      input({ reminders: [{ ...earlier, remindAt: later.remindAt }, later] }),
    );
    expect(tiedForward.card?.canonical_id).toBe(ALPHA);
    expect(tiedReverse.card?.canonical_id).toBe(ALPHA);
  });

  it("includes both closed boundaries and returns an explicit empty state outside them", () => {
    const reminder = fixtureReminder();
    const atStart = generateTodayCandidate(
      input({ reminders: [{ ...reminder, remindAt: "2026-07-18" }] }),
    );
    const atEnd = generateTodayCandidate(
      input({ reminders: [{ ...reminder, remindAt: "2026-07-25T00:00:00.000Z" }] }),
    );
    const before = generateTodayCandidate(
      input({ reminders: [{ ...reminder, remindAt: "2026-07-17T23:59:59.999Z" }] }),
    );
    const after = generateTodayCandidate(
      input({ reminders: [{ ...reminder, remindAt: "2026-07-25T00:00:00.001Z" }] }),
    );

    expect(atStart.state).toBe("candidate");
    expect(atEnd.state).toBe("candidate");
    expect(before).toMatchObject({
      state: "empty",
      card: null,
      empty_message: "今天没有值得打扰你的内容",
    });
    expect(after).toMatchObject({ state: "empty", card: null });
    expect(validateTodayResult(before)).toBe(true);
  });

  it("omits deleted, unauthorized, restricted, and P0-sensitive sources", () => {
    const reminder = fixtureReminder();
    const deletedRegistry = deleteCanonicalObject(registry(), {
      canonicalId: ALPHA,
      occurredAt: "2026-07-18T12:00:00.000Z",
    });

    expect(generateTodayCandidate(input({ registry: deletedRegistry })).state).toBe("empty");
    expect(generateTodayCandidate(input({ authorizedCanonicalIds: [] })).state).toBe("empty");
    expect(
      generateTodayCandidate(input({ reminders: [{ ...reminder, sensitivity: "restricted" }] }))
        .state,
    ).toBe("empty");
    expect(
      generateTodayCandidate(input({ reminders: [{ ...reminder, sensitivity: "sensitive" }] }))
        .state,
    ).toBe("empty");
  });

  it("rejects calendar-normalized timestamps instead of silently changing them", () => {
    expect(() => generateTodayCandidate(input({ now: "2026-02-30T12:00:00.000Z" }))).toThrow(
      TodayCandidateValidationError,
    );
    expect(() =>
      generateTodayCandidate(
        input({
          reminders: [{ ...fixtureReminder(), remindAt: "2026-02-30T12:00:00.000Z" }],
        }),
      ),
    ).toThrow(TodayCandidateValidationError);
  });
});
