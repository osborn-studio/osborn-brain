import { expect, test } from "bun:test";
import Ajv from "ajv";
import feedbackEventSchema from "../../config/feedback-event.schema.json" with { type: "json" };
import { projectFeedbackEvents } from "../../src/reading/feedback-events.ts";

const scope = { user_id: "u1", workspace_id: null };
const pa = (event_type: string, over: Record<string, unknown> = {}) => ({
  actor_ref: "pa:owner",
  brain_canonical_id: "cnt_01HZX0000000000000000000A1",
  event_id: "11111111-1111-4111-8111-111111111111",
  event_type,
  history_completeness: "complete",
  idempotency_key: "k1",
  occurred_at: "2026-09-20T01:00:00.000Z",
  origin: "pa_reader",
  owner_scope: scope,
  pa_item_id: "pa-item-1",
  producer: "pa",
  producer_sequence: 1,
  reason: "因为相关",
  ...over,
});
const local = (
  decision: string,
  stage: string,
  version_id = "ver_1",
  created_at = Date.parse("2026-09-21T02:00:00.000Z"),
) => ({
  feedback_id: `fb-${decision}-${stage}`,
  idempotency_key: `i-${decision}-${stage}`,
  plan_id: "plan_1",
  version_id,
  decision,
  stage,
  reason: "本地标签",
  author: "owner" as const,
  created_at,
});
const candidates = [
  { version_id: "ver_1", canonical_id: "cnt_01HZX0000000000000000000A1" },
  { version_id: "ver_2", canonical_id: null },
];

test("maps PA reader events and local labels onto the §5.8 shape with phases and channels", () => {
  const rows = projectFeedbackEvents({
    bridgeEvents: [
      pa("knowledge.read"),
      pa("knowledge.starred", { occurred_at: "2026-09-20T01:01:00.000Z" }),
      pa("reading.value.worth_reading", {
        phase: "before_reading",
        occurred_at: "2026-09-20T01:02:00.000Z",
      }),
      pa("reading.value.not_relevant", {
        phase: "after_reading",
        occurred_at: "2026-09-20T01:03:00.000Z",
      }),
      pa("reading.value.changed_view", {
        phase: "after_reading",
        occurred_at: "2026-09-20T01:04:00.000Z",
      }),
      // Not reading feedback: never projected.
      pa("rights.changed", { occurred_at: "2026-09-20T01:05:00.000Z" }),
    ],
    localFeedback: [
      local("worth_reading", "before_reading"),
      local("defer", "after_reading", "ver_2"),
    ],
    candidates,
  });
  expect(rows.map((r) => `${r.event_type}|${r.phase}|${r.source_channel}|${r.item_id}`)).toEqual([
    "read|null|pa_reader|cnt_01HZX0000000000000000000A1",
    "star|null|pa_reader|cnt_01HZX0000000000000000000A1",
    "worth_reading|pre_read|pa_reader|cnt_01HZX0000000000000000000A1",
    "irrelevant|post_read|pa_reader|cnt_01HZX0000000000000000000A1",
    "owner_judgment|post_read|pa_reader|cnt_01HZX0000000000000000000A1",
    "worth_reading|pre_read|brain_local|cnt_01HZX0000000000000000000A1",
    // No canonical id yet: transitional key derived from the version.
    "defer|post_read|brain_local|sha256:ver_2",
  ]);
  expect(rows[0]).toMatchObject({ reason: "因为相关", occurred_at: "2026-09-20T01:00:00.000Z" });
  expect(rows[5]).toMatchObject({ reason: "本地标签", occurred_at: "2026-09-21T02:00:00.000Z" });
  const ajv = new Ajv({ strict: true });
  for (const row of rows) expect(ajv.validate(feedbackEventSchema, row)).toBe(true);
});

test("deduplicates identical events, sorts deterministically, and tolerates malformed bridge rows", () => {
  const rows = projectFeedbackEvents({
    bridgeEvents: [
      pa("knowledge.read"),
      pa("knowledge.read", { event_id: "22222222-2222-4222-8222-222222222222" }),
      { garbage: true },
      pa("knowledge.unread", { occurred_at: "2026-09-19T00:00:00.000Z" }),
    ],
    localFeedback: [],
    candidates,
  });
  expect(rows.map((r) => `${r.event_type}@${r.occurred_at}`)).toEqual([
    "unread@2026-09-19T00:00:00.000Z",
    "read@2026-09-20T01:00:00.000Z",
  ]);
});
