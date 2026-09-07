import Ajv from "ajv";

import feedbackEventSchema from "../../config/card-feedback-event.schema.json" with {
  type: "json",
};
import { type CanonicalId, parseCanonicalId } from "../domain/canonical-identity.ts";
import {
  type AppendEventInput,
  type EventActor,
  type EventId,
  type EventLedger,
  type JsonObject,
  type LedgerEvent,
  parseEventId,
  validateLedgerEvent,
} from "../domain/event-ledger.ts";
import { containsSecretLikeContent } from "../materialization/markdown-materializer.ts";

export const CARD_FEEDBACK_EVENT_TYPES = [
  "card.shown",
  "card.opened",
  "card.acted",
  "card.dismissed",
  "card.snoozed",
  "card.expired",
  "card.undo",
] as const;

export type CardFeedbackEventType = (typeof CARD_FEEDBACK_EVENT_TYPES)[number];
export type CardFeedbackState =
  | "candidate"
  | "shown"
  | "opened"
  | "acted"
  | "dismissed"
  | "snoozed"
  | "expired";
export type CardDismissReasonCode =
  | "irrelevant"
  | "wrong_time"
  | "already_known"
  | "false_positive"
  | "privacy"
  | "other";
export type CardExpirationReasonCode = "window_ended" | "source_unavailable";

export type CardFeedbackReason = Readonly<{
  code:
    | "candidate_presented"
    | "source_opened"
    | "marked_acted"
    | CardDismissReasonCode
    | "user_snoozed"
    | CardExpirationReasonCode
    | "user_undo";
  detail: string | null;
}> &
  JsonObject;

export interface CardFeedbackSubject {
  readonly cardId: string;
  readonly canonicalId: CanonicalId;
  readonly sourceEventOffset: number;
}

export type CardFeedbackCommand =
  | { readonly type: "shown" }
  | { readonly type: "opened" }
  | { readonly type: "acted" }
  | {
      readonly type: "dismissed";
      readonly reason: {
        readonly code: CardDismissReasonCode;
        readonly detail: string | null;
      };
    }
  | { readonly type: "snoozed"; readonly snoozeUntil: string }
  | {
      readonly type: "expired";
      readonly reason: { readonly code: CardExpirationReasonCode };
    }
  | {
      readonly type: "undo";
      readonly targetEventId: EventId;
      readonly undoToken: string;
    };

export interface CardFeedbackRequest {
  readonly ledger: EventLedger;
  readonly subject: CardFeedbackSubject;
  readonly command: CardFeedbackCommand;
  readonly occurredAt: string;
  readonly actor: EventActor;
  readonly idempotencyKey: string;
  readonly correlationId: string;
}

export interface CardFeedbackProjection {
  readonly card_id: string;
  readonly canonical_id: CanonicalId;
  readonly source_event_offset: number;
  readonly state: CardFeedbackState;
  readonly snooze_until: string | null;
  readonly event_count: number;
  readonly last_event_offset: number | null;
  readonly latest_transition_event_id: EventId | null;
  readonly active_undo_token: string | null;
  readonly undone_event_ids: readonly EventId[];
}

export interface CardFeedbackResult {
  readonly status: "appended" | "duplicate";
  readonly event: LedgerEvent;
  readonly projection: CardFeedbackProjection;
}

export type CardFeedbackErrorCode =
  | "history_gap"
  | "idempotency_conflict"
  | "invalid_actor"
  | "invalid_dismiss_reason"
  | "invalid_event"
  | "invalid_request"
  | "invalid_snooze"
  | "invalid_subject"
  | "invalid_transition"
  | "invalid_undo_target"
  | "invalid_undo_token"
  | "snooze_not_due";

export class CardFeedbackError extends Error {
  constructor(
    readonly code: CardFeedbackErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CardFeedbackError";
  }
}

interface FeedbackWire {
  readonly event_type: CardFeedbackEventType;
  readonly aggregate_type: "today_card";
  readonly aggregate_id: string;
  readonly payload: FeedbackPayload;
}

interface FeedbackPayload {
  readonly feedback_version: 1;
  readonly card_id: string;
  readonly canonical_id: CanonicalId;
  readonly source_event_offset: number;
  readonly before_state: CardFeedbackState;
  readonly after_state: CardFeedbackState;
  readonly reason: CardFeedbackReason;
  readonly snooze_until: string | null;
  readonly target_event_id: EventId | null;
  readonly undo_token: string;
}

interface TransitionFrame {
  readonly event: LedgerEvent;
  readonly payload: FeedbackPayload;
}

interface InternalProjection {
  readonly projection: CardFeedbackProjection;
  readonly stack: readonly TransitionFrame[];
  readonly lastEvent: LedgerEvent | null;
}

const ajv = new Ajv({ allErrors: true, strict: true });
const validateFeedbackEvent = ajv.compile<FeedbackWire>(feedbackEventSchema);
const cardIdPattern = /^card_[0-9a-f]{32}$/;
const undoTokenPattern = /^undo_[0-9a-f]{32}$/;
const idempotencyPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const correlationPattern = /^cor_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const actorIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const utcTimestampPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;
const cardLocks = new WeakMap<EventLedger, Map<string, Promise<void>>>();

export async function recordCardFeedback(
  request: CardFeedbackRequest,
): Promise<CardFeedbackResult> {
  const subject = validateSubject(request.subject);
  return withCardLock(request.ledger, subject.cardId, () => recordUnlocked(request, subject));
}

export function projectCardFeedback(
  subjectInput: CardFeedbackSubject,
  events: readonly LedgerEvent[],
): CardFeedbackProjection {
  return projectInternal(validateSubject(subjectInput), events).projection;
}

async function recordUnlocked(
  request: CardFeedbackRequest,
  subject: CardFeedbackSubject,
): Promise<CardFeedbackResult> {
  validateRequestEnvelope(request);
  const eventType = eventTypeFor(request.command);
  const duplicate = await request.ledger.getByIdempotencyKey(request.idempotencyKey);
  if (duplicate) {
    assertDuplicateCompatible(duplicate, subject, eventType);
    return {
      status: "duplicate",
      event: duplicate,
      projection: projectInternal(subject, await readAllEvents(request.ledger)).projection,
    };
  }

  const priorEvents = await readAllEvents(request.ledger);
  const current = projectInternal(subject, priorEvents);
  const input = buildEventInput(request, subject, eventType, current);
  validateFeedbackWire(input);
  const result = await request.ledger.append(input);
  assertDuplicateCompatible(result.event, subject, eventType);

  const refreshedEvents = priorEvents.some((event) => event.event_id === result.event.event_id)
    ? priorEvents
    : [...priorEvents, result.event].sort((left, right) => left.offset - right.offset);
  return {
    status: result.status,
    event: result.event,
    projection: projectInternal(subject, refreshedEvents).projection,
  };
}

function buildEventInput(
  request: CardFeedbackRequest,
  subject: CardFeedbackSubject,
  eventType: CardFeedbackEventType,
  current: InternalProjection,
): AppendEventInput {
  const occurredAt = normalizeUtcTimestamp(request.occurredAt, "invalid_request");
  if (current.lastEvent && Date.parse(occurredAt) < Date.parse(current.lastEvent.occurred_at)) {
    throw new CardFeedbackError(
      "invalid_request",
      "Feedback event time cannot precede the prior card event.",
    );
  }
  const currentState = current.projection.state;
  let afterState: CardFeedbackState;
  let reason: CardFeedbackReason;
  let snoozeUntil: string | null = null;
  let targetEventId: EventId | null = null;
  let undoToken: string;
  let causationEventId = current.lastEvent?.event_id ?? null;

  switch (request.command.type) {
    case "shown":
      assertTransition(eventType, currentState, occurredAt, current.projection.snooze_until);
      afterState = "shown";
      reason = { code: "candidate_presented", detail: null };
      undoToken = createUndoToken(subject.cardId, request.idempotencyKey);
      break;
    case "opened":
      assertTransition(eventType, currentState, occurredAt, current.projection.snooze_until);
      afterState = "opened";
      reason = { code: "source_opened", detail: null };
      undoToken = createUndoToken(subject.cardId, request.idempotencyKey);
      break;
    case "acted":
      assertTransition(eventType, currentState, occurredAt, current.projection.snooze_until);
      afterState = "acted";
      reason = { code: "marked_acted", detail: null };
      undoToken = createUndoToken(subject.cardId, request.idempotencyKey);
      break;
    case "dismissed":
      assertTransition(eventType, currentState, occurredAt, current.projection.snooze_until);
      afterState = "dismissed";
      reason = validateDismissReason(request.command.reason);
      undoToken = createUndoToken(subject.cardId, request.idempotencyKey);
      break;
    case "snoozed":
      assertTransition(eventType, currentState, occurredAt, current.projection.snooze_until);
      afterState = "snoozed";
      snoozeUntil = normalizeUtcTimestamp(request.command.snoozeUntil, "invalid_snooze");
      if (Date.parse(snoozeUntil) <= Date.parse(occurredAt)) {
        throw new CardFeedbackError("invalid_snooze", "Snooze time must be after the event time.");
      }
      reason = { code: "user_snoozed", detail: null };
      undoToken = createUndoToken(subject.cardId, request.idempotencyKey);
      break;
    case "expired":
      assertTransition(eventType, currentState, occurredAt, current.projection.snooze_until);
      afterState = "expired";
      reason = { code: request.command.reason.code, detail: null };
      undoToken = createUndoToken(subject.cardId, request.idempotencyKey);
      break;
    case "undo": {
      const target = current.stack.at(-1);
      targetEventId = parseUndoTarget(request.command.targetEventId);
      if (!target || target.event.event_id !== targetEventId) {
        throw new CardFeedbackError(
          "invalid_undo_target",
          "Undo must target the latest active card transition.",
        );
      }
      if (!undoTokenPattern.test(request.command.undoToken)) {
        throw new CardFeedbackError("invalid_undo_token", "Undo token is invalid.");
      }
      if (target.payload.undo_token !== request.command.undoToken) {
        throw new CardFeedbackError("invalid_undo_token", "Undo token does not match the target.");
      }
      afterState = target.payload.before_state;
      reason = { code: "user_undo", detail: null };
      snoozeUntil = current.stack.at(-2)?.payload.snooze_until ?? null;
      undoToken = request.command.undoToken;
      causationEventId = targetEventId;
      break;
    }
  }

  const payload = {
    feedback_version: 1,
    card_id: subject.cardId,
    canonical_id: subject.canonicalId,
    source_event_offset: subject.sourceEventOffset,
    before_state: currentState,
    after_state: afterState,
    reason,
    snooze_until: snoozeUntil,
    target_event_id: targetEventId,
    undo_token: undoToken,
  } as const;
  return {
    event_type: eventType,
    aggregate_type: "today_card",
    aggregate_id: subject.cardId,
    occurred_at: occurredAt,
    actor: request.actor,
    idempotency_key: request.idempotencyKey,
    causation_event_id: causationEventId,
    correlation_id: request.correlationId,
    payload,
  };
}

function projectInternal(
  subject: CardFeedbackSubject,
  events: readonly LedgerEvent[],
): InternalProjection {
  const relevant = events.filter(
    (event) => event.aggregate_type === "today_card" && event.aggregate_id === subject.cardId,
  );
  const stack: TransitionFrame[] = [];
  const undone: EventId[] = [];
  let lastEvent: LedgerEvent | null = null;
  let previousOffset = 0;

  for (const candidate of relevant) {
    const event = validateLedgerEvent(candidate);
    if (event.offset <= previousOffset) {
      throw new CardFeedbackError(
        "history_gap",
        "Card feedback events must be projected in ledger offset order.",
      );
    }
    previousOffset = event.offset;
    if (lastEvent && Date.parse(event.occurred_at) < Date.parse(lastEvent.occurred_at)) {
      throw new CardFeedbackError("invalid_event", "Feedback history event time moved backwards.");
    }
    const wire = validateFeedbackWire(event);
    const payload = wire.payload;
    assertSubjectPayload(subject, payload);
    assertActor(event.event_type as CardFeedbackEventType, event.actor);
    assertReasonSemantics(event.event_type as CardFeedbackEventType, payload.reason);
    const currentState = stack.at(-1)?.payload.after_state ?? "candidate";
    const currentSnooze = stack.at(-1)?.payload.snooze_until ?? null;

    if (event.event_type === "card.undo") {
      const target = stack.at(-1);
      if (!target || payload.target_event_id !== target.event.event_id) {
        throw new CardFeedbackError(
          "invalid_undo_target",
          "Feedback history contains a non-latest undo target.",
        );
      }
      if (payload.undo_token !== target.payload.undo_token) {
        throw new CardFeedbackError(
          "invalid_undo_token",
          "Feedback history contains a mismatched undo token.",
        );
      }
      if (event.causation_event_id !== target.event.event_id) {
        throw new CardFeedbackError(
          "invalid_event",
          "Undo causation does not match its target transition.",
        );
      }
      if (payload.before_state !== currentState) {
        throw new CardFeedbackError("invalid_event", "Undo before_state does not match history.");
      }
      stack.pop();
      const restoredState = stack.at(-1)?.payload.after_state ?? "candidate";
      const restoredSnooze = stack.at(-1)?.payload.snooze_until ?? null;
      if (payload.after_state !== restoredState || payload.snooze_until !== restoredSnooze) {
        throw new CardFeedbackError("invalid_event", "Undo did not restore the prior read state.");
      }
      undone.push(target.event.event_id);
    } else {
      if (payload.before_state !== currentState) {
        throw new CardFeedbackError(
          "invalid_event",
          "Feedback before_state does not match projected history.",
        );
      }
      if (event.causation_event_id !== (lastEvent?.event_id ?? null)) {
        throw new CardFeedbackError(
          "invalid_event",
          "Feedback causation does not match the preceding card event.",
        );
      }
      const expectedAfter = assertTransition(
        event.event_type as CardFeedbackEventType,
        currentState,
        event.occurred_at,
        currentSnooze,
      );
      if (payload.after_state !== expectedAfter) {
        throw new CardFeedbackError("invalid_event", "Feedback after_state is invalid.");
      }
      if (event.event_type === "card.snoozed") {
        if (
          !payload.snooze_until ||
          normalizeUtcTimestamp(payload.snooze_until, "invalid_snooze") !== payload.snooze_until ||
          Date.parse(payload.snooze_until) <= Date.parse(event.occurred_at)
        ) {
          throw new CardFeedbackError("invalid_snooze", "Feedback snooze time is invalid.");
        }
      } else if (payload.snooze_until !== null) {
        throw new CardFeedbackError("invalid_event", "Unexpected snooze time in feedback event.");
      }
      stack.push({ event, payload });
    }
    lastEvent = event;
  }

  const active = stack.at(-1);
  return {
    projection: {
      card_id: subject.cardId,
      canonical_id: subject.canonicalId,
      source_event_offset: subject.sourceEventOffset,
      state: active?.payload.after_state ?? "candidate",
      snooze_until: active?.payload.snooze_until ?? null,
      event_count: relevant.length,
      last_event_offset: lastEvent?.offset ?? null,
      latest_transition_event_id: active?.event.event_id ?? null,
      active_undo_token: active?.payload.undo_token ?? null,
      undone_event_ids: undone,
    },
    stack,
    lastEvent,
  };
}

function assertTransition(
  eventType: CardFeedbackEventType,
  state: CardFeedbackState,
  occurredAt: string,
  snoozeUntil: string | null,
): CardFeedbackState {
  if (normalizeUtcTimestamp(occurredAt, "invalid_event") !== occurredAt) {
    throw new CardFeedbackError("invalid_event", "Feedback timestamp is not normalized UTC.");
  }
  switch (eventType) {
    case "card.shown":
      if (state !== "candidate" && state !== "snoozed") break;
      if (
        state === "snoozed" &&
        (!snoozeUntil || Date.parse(occurredAt) < Date.parse(snoozeUntil))
      ) {
        throw new CardFeedbackError("snooze_not_due", "Snoozed card is not due yet.");
      }
      return "shown";
    case "card.opened":
      if (state === "shown") return "opened";
      break;
    case "card.acted":
      if (state === "shown" || state === "opened") return "acted";
      break;
    case "card.dismissed":
      if (state === "shown" || state === "opened") return "dismissed";
      break;
    case "card.snoozed":
      if (state === "shown" || state === "opened") return "snoozed";
      break;
    case "card.expired":
      if (state === "candidate" || state === "shown" || state === "opened" || state === "snoozed") {
        return "expired";
      }
      break;
    case "card.undo":
      throw new CardFeedbackError("invalid_event", "Undo requires a target transition.");
  }
  throw new CardFeedbackError(
    "invalid_transition",
    `Event ${eventType} is not allowed from state ${state}.`,
  );
}

function validateRequestEnvelope(request: CardFeedbackRequest): void {
  if (!request?.ledger || typeof request.ledger.getHead !== "function") {
    throw new CardFeedbackError("invalid_request", "Feedback ledger is invalid.");
  }
  if (!idempotencyPattern.test(request.idempotencyKey)) {
    throw new CardFeedbackError("invalid_request", "Feedback idempotency key is invalid.");
  }
  if (!correlationPattern.test(request.correlationId)) {
    throw new CardFeedbackError("invalid_request", "Feedback correlation ID is invalid.");
  }
  normalizeUtcTimestamp(request.occurredAt, "invalid_request");
  assertActor(eventTypeFor(request.command), request.actor);
}

function validateSubject(input: CardFeedbackSubject): CardFeedbackSubject {
  if (
    !input ||
    !cardIdPattern.test(input.cardId) ||
    !Number.isSafeInteger(input.sourceEventOffset) ||
    input.sourceEventOffset < 0
  ) {
    throw new CardFeedbackError("invalid_subject", "Feedback subject is invalid.");
  }
  try {
    return {
      cardId: input.cardId,
      canonicalId: parseCanonicalId(input.canonicalId),
      sourceEventOffset: input.sourceEventOffset,
    };
  } catch {
    throw new CardFeedbackError("invalid_subject", "Feedback subject is invalid.");
  }
}

function validateDismissReason(input: {
  readonly code: CardDismissReasonCode;
  readonly detail: string | null;
}): CardFeedbackReason {
  if (
    !input ||
    !["irrelevant", "wrong_time", "already_known", "false_positive", "privacy", "other"].includes(
      input.code,
    )
  ) {
    throw new CardFeedbackError("invalid_dismiss_reason", "Dismiss reason code is invalid.");
  }
  let detail: string | null = null;
  if (input.detail !== null) {
    if (typeof input.detail !== "string") {
      throw new CardFeedbackError("invalid_dismiss_reason", "Dismiss reason detail is invalid.");
    }
    detail = input.detail.trim();
    if (
      detail.length < 1 ||
      detail.length > 200 ||
      detail.includes("\u0000") ||
      containsSecretLikeContent(detail)
    ) {
      throw new CardFeedbackError("invalid_dismiss_reason", "Dismiss reason detail is invalid.");
    }
  }
  if (input.code === "other" && detail === null) {
    throw new CardFeedbackError(
      "invalid_dismiss_reason",
      "Dismiss reason 'other' requires a detail.",
    );
  }
  return { code: input.code, detail };
}

function assertReasonSemantics(eventType: CardFeedbackEventType, reason: CardFeedbackReason): void {
  if (eventType === "card.dismissed") {
    const validated = validateDismissReason({
      code: reason.code as CardDismissReasonCode,
      detail: reason.detail,
    });
    if (validated.detail !== reason.detail) {
      throw new CardFeedbackError(
        "invalid_dismiss_reason",
        "Dismiss reason detail must already be normalized.",
      );
    }
    return;
  }
  if (reason.detail !== null) {
    throw new CardFeedbackError("invalid_event", "Non-dismiss feedback detail must be null.");
  }
}

function assertActor(eventType: CardFeedbackEventType, actor: EventActor): void {
  const expectedType =
    eventType === "card.shown" || eventType === "card.expired" ? "system" : "user";
  if (
    !actor ||
    actor.actor_type !== expectedType ||
    typeof actor.actor_id !== "string" ||
    !actorIdPattern.test(actor.actor_id)
  ) {
    throw new CardFeedbackError(
      "invalid_actor",
      `${eventType} requires a valid ${expectedType} actor.`,
    );
  }
}

function assertSubjectPayload(subject: CardFeedbackSubject, payload: FeedbackPayload): void {
  if (
    payload.card_id !== subject.cardId ||
    payload.canonical_id !== subject.canonicalId ||
    payload.source_event_offset !== subject.sourceEventOffset
  ) {
    throw new CardFeedbackError("invalid_event", "Feedback payload subject does not match.");
  }
}

function assertDuplicateCompatible(
  event: LedgerEvent,
  subject: CardFeedbackSubject,
  eventType: CardFeedbackEventType,
): void {
  if (
    event.aggregate_type !== "today_card" ||
    event.aggregate_id !== subject.cardId ||
    event.event_type !== eventType
  ) {
    throw new CardFeedbackError(
      "idempotency_conflict",
      "Feedback idempotency key is already owned by another operation.",
    );
  }
  const wire = validateFeedbackWire(event);
  assertSubjectPayload(subject, wire.payload);
}

function validateFeedbackWire(value: unknown): FeedbackWire {
  if (!validateFeedbackEvent(value)) {
    throw new CardFeedbackError("invalid_event", "Card feedback event does not match v1 Schema.");
  }
  return value;
}

function eventTypeFor(command: CardFeedbackCommand): CardFeedbackEventType {
  switch (command?.type) {
    case "shown":
      return "card.shown";
    case "opened":
      return "card.opened";
    case "acted":
      return "card.acted";
    case "dismissed":
      return "card.dismissed";
    case "snoozed":
      return "card.snoozed";
    case "expired":
      return "card.expired";
    case "undo":
      return "card.undo";
    default:
      throw new CardFeedbackError("invalid_request", "Feedback command is invalid.");
  }
}

function parseUndoTarget(value: EventId): EventId {
  try {
    return parseEventId(value);
  } catch {
    throw new CardFeedbackError("invalid_undo_target", "Undo target event ID is invalid.");
  }
}

function normalizeUtcTimestamp(value: string, code: CardFeedbackErrorCode): string {
  const match = typeof value === "string" ? utcTimestampPattern.exec(value) : null;
  if (!match) throw new CardFeedbackError(code, "Feedback timestamp is invalid.");
  const parsed = new Date(value);
  if (
    !Number.isFinite(parsed.getTime()) ||
    parsed.getUTCFullYear() !== Number(match[1]) ||
    parsed.getUTCMonth() + 1 !== Number(match[2]) ||
    parsed.getUTCDate() !== Number(match[3]) ||
    parsed.getUTCHours() !== Number(match[4]) ||
    parsed.getUTCMinutes() !== Number(match[5]) ||
    parsed.getUTCSeconds() !== Number(match[6])
  ) {
    throw new CardFeedbackError(code, "Feedback timestamp is invalid.");
  }
  return parsed.toISOString();
}

function createUndoToken(cardId: string, idempotencyKey: string): string {
  const hash = new Bun.CryptoHasher("sha256")
    .update(`card-feedback-undo-v1\u0000${cardId}\u0000${idempotencyKey}`)
    .digest("hex");
  return `undo_${hash.slice(0, 32)}`;
}

async function readAllEvents(ledger: EventLedger): Promise<readonly LedgerEvent[]> {
  const head = await ledger.getHead();
  const events: LedgerEvent[] = [];
  let afterOffset = 0;
  while (afterOffset < head.last_offset) {
    const batch = await ledger.readAfter(afterOffset, 10_000);
    if (batch.length === 0) {
      throw new CardFeedbackError("history_gap", "Ledger ended before its recorded head offset.");
    }
    events.push(...batch);
    afterOffset = batch.at(-1)?.offset ?? afterOffset;
  }
  return events;
}

async function withCardLock<T>(
  ledger: EventLedger,
  cardId: string,
  action: () => Promise<T>,
): Promise<T> {
  let locks = cardLocks.get(ledger);
  if (!locks) {
    locks = new Map();
    cardLocks.set(ledger, locks);
  }
  const prior = locks.get(cardId) ?? Promise.resolve();
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prior.then(() => gate);
  locks.set(cardId, tail);
  await prior;
  try {
    return await action();
  } finally {
    release();
    if (locks.get(cardId) === tail) locks.delete(cardId);
  }
}
