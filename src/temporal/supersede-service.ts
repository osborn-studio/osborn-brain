import { type CanonicalId, parseCanonicalId } from "../domain/canonical-identity.ts";
import {
  type AppendEventInput,
  type EventId,
  type EventLedger,
  type JsonObject,
  type JsonValue,
  type LedgerEvent,
  parseEventId,
} from "../domain/event-ledger.ts";
import {
  defineTemporalSupersedePayload,
  type SQLiteTemporalProjection,
  type TemporalSupersedeDraft,
} from "./temporal-projection.ts";

interface ManualSupersedeCommon {
  readonly ledger: EventLedger;
  readonly projection: SQLiteTemporalProjection;
  readonly priorAssertionEventId: EventId;
  readonly subjectCanonicalId: CanonicalId;
  readonly predicate: string;
  readonly reason: string;
  readonly occurredAt: string;
  readonly actorId: string;
  readonly idempotencyKey: string;
  readonly correlationId: string;
  readonly markdownProjectionOffset?: number | null;
}

export interface AcceptManualSupersedeInput extends ManualSupersedeCommon {
  readonly value: JsonValue;
  readonly validFrom: string;
  readonly evidence: TemporalSupersedeDraft["evidence"];
}

export interface RejectManualSupersedeInput extends ManualSupersedeCommon {}

export type SupersedeConvergenceState = "converged" | "projection_pending";

export interface ManualSupersedeResult {
  readonly schema_version: "osborn-manual-supersede-v1";
  readonly command: "accept" | "reject";
  readonly authority_state: "accepted" | "rejected";
  readonly write_status: "appended" | "duplicate";
  readonly event_id: EventId;
  readonly event_offset: number;
  readonly convergence: {
    readonly state: SupersedeConvergenceState;
    readonly required_event_offset: number;
    readonly temporal: {
      readonly state: "converged" | "pending";
      readonly projection_offset: number | null;
    };
    readonly markdown: {
      readonly state: "converged" | "not_required" | "pending";
      readonly projection_offset: number | null;
    };
  };
}

export type SupersedeCommandErrorCode =
  | "idempotency_conflict"
  | "invalid_command"
  | "stale_projection"
  | "unknown_assertion";

export class SupersedeCommandError extends Error {
  constructor(
    readonly code: SupersedeCommandErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SupersedeCommandError";
  }
}

export async function acceptManualSupersede(
  input: AcceptManualSupersedeInput,
): Promise<ManualSupersedeResult> {
  const validated = await validateCommon(input);
  const payload = defineTemporalSupersedePayload({
    priorAssertionEventId: validated.priorAssertionEventId,
    subjectCanonicalId: validated.subjectCanonicalId,
    predicate: validated.predicate,
    value: input.value,
    validFrom: input.validFrom,
    reason: validated.reason,
    evidence: input.evidence,
  });
  if (payload.temporal_supersede.valid_from <= validated.prior.valid_from) {
    throw new SupersedeCommandError(
      "invalid_command",
      "Supersede valid_from must be later than the prior assertion start.",
    );
  }
  const appendInput = eventInput(input, validated, "supersede.accepted", payload);
  const write = await appendIdempotently(input.ledger, appendInput);
  return converge(input, write.event, "accept", write.status);
}

export async function rejectManualSupersede(
  input: RejectManualSupersedeInput,
): Promise<ManualSupersedeResult> {
  const validated = await validateCommon(input);
  const payload: JsonObject = {
    temporal_supersede_rejection: {
      prior_assertion_event_id: validated.priorAssertionEventId,
      subject_canonical_id: validated.subjectCanonicalId,
      predicate: validated.predicate,
      reason: validated.reason,
    },
  };
  const appendInput = eventInput(input, validated, "supersede.rejected", payload);
  const write = await appendIdempotently(input.ledger, appendInput);
  return converge(input, write.event, "reject", write.status);
}

async function validateCommon(input: ManualSupersedeCommon) {
  if (!input?.ledger || !input.projection) {
    throw new SupersedeCommandError("invalid_command", "Supersede command is invalid.");
  }
  let priorAssertionEventId: EventId;
  let subjectCanonicalId: CanonicalId;
  try {
    priorAssertionEventId = parseEventId(input.priorAssertionEventId);
    subjectCanonicalId = parseCanonicalId(input.subjectCanonicalId);
  } catch {
    throw new SupersedeCommandError(
      "invalid_command",
      "Supersede event or canonical ID is invalid.",
    );
  }
  if (
    typeof input.reason !== "string" ||
    input.reason.trim() !== input.reason ||
    input.reason.length < 1 ||
    input.reason.length > 500 ||
    input.reason.includes("\u0000")
  ) {
    throw new SupersedeCommandError("invalid_command", "Supersede reason is invalid.");
  }
  if (
    typeof input.actorId !== "string" ||
    input.actorId.length < 1 ||
    input.actorId.length > 128 ||
    input.actorId.includes("\u0000") ||
    typeof input.idempotencyKey !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(input.idempotencyKey) ||
    typeof input.correlationId !== "string" ||
    !/^cor_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(input.correlationId) ||
    !isTimestamp(input.occurredAt)
  ) {
    throw new SupersedeCommandError("invalid_command", "Supersede command metadata is invalid.");
  }
  if (
    input.markdownProjectionOffset !== undefined &&
    input.markdownProjectionOffset !== null &&
    (!Number.isSafeInteger(input.markdownProjectionOffset) || input.markdownProjectionOffset < 0)
  ) {
    throw new SupersedeCommandError(
      "invalid_command",
      "Markdown projection checkpoint is invalid.",
    );
  }
  const [head, checkpoint, existingCommand] = await Promise.all([
    input.ledger.getHead(),
    Promise.resolve(input.projection.readCheckpoint()),
    input.ledger.getByIdempotencyKey(input.idempotencyKey),
  ]);
  if (!checkpoint || checkpoint.last_offset !== head.last_offset) {
    throw new SupersedeCommandError(
      "stale_projection",
      "Manual supersede requires a temporal projection at the current ledger head.",
    );
  }
  const prior = input.projection.readAssertionByEventId(priorAssertionEventId);
  if (!prior || (prior.valid_to !== null && existingCommand === null)) {
    throw new SupersedeCommandError(
      "unknown_assertion",
      "Manual supersede requires an open prior assertion.",
    );
  }
  if (prior.subject_canonical_id !== subjectCanonicalId || prior.predicate !== input.predicate) {
    throw new SupersedeCommandError(
      "invalid_command",
      "Supersede subject or predicate does not match the prior assertion.",
    );
  }
  return {
    priorAssertionEventId,
    subjectCanonicalId,
    predicate: prior.predicate,
    reason: input.reason,
    prior,
  };
}

function eventInput(
  input: ManualSupersedeCommon,
  validated: Awaited<ReturnType<typeof validateCommon>>,
  eventType: "supersede.accepted" | "supersede.rejected",
  payload: JsonObject,
): AppendEventInput {
  return {
    event_type: eventType,
    aggregate_type: "decision",
    aggregate_id: validated.subjectCanonicalId,
    occurred_at: input.occurredAt,
    actor: { actor_type: "user", actor_id: input.actorId },
    idempotency_key: input.idempotencyKey,
    causation_event_id: validated.priorAssertionEventId,
    correlation_id: input.correlationId,
    payload,
  };
}

async function appendIdempotently(ledger: EventLedger, input: AppendEventInput) {
  const existing = await ledger.getByIdempotencyKey(input.idempotency_key);
  if (existing && !sameCommand(existing, input)) {
    throw new SupersedeCommandError(
      "idempotency_conflict",
      "Supersede idempotency key belongs to a different command.",
    );
  }
  return ledger.append(input);
}

function sameCommand(existing: LedgerEvent, input: AppendEventInput): boolean {
  return (
    existing.event_type === input.event_type &&
    existing.aggregate_type === input.aggregate_type &&
    existing.aggregate_id === input.aggregate_id &&
    existing.occurred_at === input.occurred_at &&
    existing.actor.actor_type === input.actor.actor_type &&
    existing.actor.actor_id === input.actor.actor_id &&
    existing.causation_event_id === input.causation_event_id &&
    existing.correlation_id === input.correlation_id &&
    canonicalJson(existing.payload) === canonicalJson(input.payload)
  );
}

async function converge(
  input: ManualSupersedeCommon,
  event: LedgerEvent,
  command: "accept" | "reject",
  writeStatus: "appended" | "duplicate",
): Promise<ManualSupersedeResult> {
  let temporalOffset = input.projection.readCheckpoint()?.last_offset ?? null;
  try {
    temporalOffset = (await input.projection.rebuild(input.ledger)).last_offset;
  } catch {
    temporalOffset = input.projection.readCheckpoint()?.last_offset ?? null;
  }
  const temporalConverged = temporalOffset !== null && temporalOffset >= event.offset;
  const markdownOffset = input.markdownProjectionOffset ?? null;
  const markdownConverged = markdownOffset !== null && markdownOffset >= event.offset;
  const markdownRequired = command === "accept";
  const state =
    temporalConverged && (!markdownRequired || markdownConverged)
      ? "converged"
      : "projection_pending";
  return {
    schema_version: "osborn-manual-supersede-v1",
    command,
    authority_state: command === "accept" ? "accepted" : "rejected",
    write_status: writeStatus,
    event_id: event.event_id,
    event_offset: event.offset,
    convergence: {
      state,
      required_event_offset: event.offset,
      temporal: {
        state: temporalConverged ? "converged" : "pending",
        projection_offset: temporalOffset,
      },
      markdown: {
        state: markdownRequired ? (markdownConverged ? "converged" : "pending") : "not_required",
        projection_offset: markdownOffset,
      },
    },
  };
}

function canonicalJson(value: JsonValue): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const objectValue = value as Readonly<Record<string, JsonValue>>;
  return `{${Object.keys(objectValue)
    .sort(compareText)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(objectValue[key] ?? null)}`)
    .join(",")}}`;
}

function isTimestamp(value: string): boolean {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)
  ) {
    return false;
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return false;
  const [datePart, timePart] = value.split("T");
  const [year, month, day] = (datePart ?? "").split("-").map(Number);
  const [hour, minute, secondPart] = (timePart ?? "").replace(/Z$/, "").split(":");
  const second = Number((secondPart ?? "").split(".")[0]);
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() + 1 === month &&
    parsed.getUTCDate() === day &&
    parsed.getUTCHours() === Number(hour) &&
    parsed.getUTCMinutes() === Number(minute) &&
    parsed.getUTCSeconds() === second
  );
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
