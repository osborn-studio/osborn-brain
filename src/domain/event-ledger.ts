import Ajv from "ajv";

import eventSchema from "../../config/event.schema.json" with { type: "json" };

declare const eventIdBrand: unique symbol;

export type EventId = string & { readonly [eventIdBrand]: "EventId" };
export type JsonPrimitive = boolean | number | string | null;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | JsonObject;
export type JsonObject = Readonly<{ [key: string]: JsonValue }>;
export type Sha256Checksum = `sha256:${string}`;

export const CORE_EVENT_TYPES = [
  "capture.received",
  "canonical.created",
  "canonical.renamed",
  "canonical.moved",
  "canonical.merged",
  "canonical.split",
  "canonical.deleted",
  "canonical.restored",
  "decision.accepted",
  "decision.reversed",
  "supersede.accepted",
  "supersede.rejected",
  "card.shown",
  "card.opened",
  "card.acted",
  "card.dismissed",
  "card.snoozed",
  "card.expired",
  "card.undo",
  "provider_call.allowed",
  "provider_call.blocked",
  "projection.rebuilt",
  "projection.failed",
] as const;

export type CoreEventType = (typeof CORE_EVENT_TYPES)[number];
export type EventActorType = "connector" | "system" | "user";

export interface EventActor {
  readonly actor_type: EventActorType;
  readonly actor_id: string;
}

export interface AppendEventInput {
  readonly event_type: CoreEventType;
  readonly aggregate_type: string;
  readonly aggregate_id: string;
  readonly occurred_at: string;
  readonly actor: EventActor;
  readonly idempotency_key: string;
  readonly causation_event_id: EventId | null;
  readonly correlation_id: string;
  readonly payload: JsonObject;
}

export interface LedgerEvent extends AppendEventInput {
  readonly event_version: 1;
  readonly event_id: EventId;
  readonly offset: number;
  readonly recorded_at: string;
}

export type AppendEventResult =
  | { readonly status: "appended"; readonly event: LedgerEvent }
  | { readonly status: "duplicate"; readonly event: LedgerEvent };

export interface EventLedgerHead {
  readonly event_count: number;
  readonly last_offset: number;
}

export interface EventLedger {
  append(input: AppendEventInput): Promise<AppendEventResult>;
  getByIdempotencyKey(idempotencyKey: string): Promise<LedgerEvent | null>;
  readAfter(afterOffset: number, limit: number): Promise<readonly LedgerEvent[]>;
  getHead(): Promise<EventLedgerHead>;
}

export interface EventExportOptions {
  readonly startOffset: number;
  readonly previousChecksum: Sha256Checksum | null;
}

export interface EventExportManifest {
  readonly export_version: 1;
  readonly from_offset: number | null;
  readonly to_offset: number | null;
  readonly event_count: number;
  readonly previous_checksum: Sha256Checksum | null;
  readonly head_checksum: Sha256Checksum | null;
  readonly byte_checksum: Sha256Checksum;
}

export interface EventJsonlExport {
  readonly jsonl: string;
  readonly manifest: EventExportManifest;
}

export interface VerifiedEventJsonl {
  readonly events: readonly LedgerEvent[];
  readonly manifest: EventExportManifest;
}

interface EventExportLineBody {
  readonly event: LedgerEvent;
  readonly previous_checksum: Sha256Checksum | null;
}

interface EventExportLine extends EventExportLineBody {
  readonly checksum: Sha256Checksum;
}

export type EventLedgerContractErrorCode =
  | "checksum_chain_mismatch"
  | "checksum_mismatch"
  | "invalid_event"
  | "invalid_event_id"
  | "invalid_export"
  | "invalid_json_value"
  | "non_contiguous_offset";

export class EventLedgerContractError extends Error {
  constructor(
    readonly code: EventLedgerContractErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "EventLedgerContractError";
  }
}

const ajv = new Ajv({ allErrors: true, strict: true });
const validateEvent = ajv.compile<LedgerEvent>(eventSchema);
const eventIdPattern = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/;
const checksumPattern = /^sha256:[0-9a-f]{64}$/;

export function parseEventId(value: string): EventId {
  if (!eventIdPattern.test(value)) {
    throw new EventLedgerContractError(
      "invalid_event_id",
      "event_id must be an evt_ prefix followed by a 26-character Crockford ULID.",
    );
  }
  return value as EventId;
}

export function validateLedgerEvent(value: unknown): LedgerEvent {
  if (!validateEvent(value)) {
    const detail = ajv.errorsText(validateEvent.errors, { separator: "; " });
    throw new EventLedgerContractError("invalid_event", `Invalid ledger event: ${detail}`);
  }
  if (
    !Number.isFinite(Date.parse(value.occurred_at)) ||
    !Number.isFinite(Date.parse(value.recorded_at))
  ) {
    throw new EventLedgerContractError("invalid_event", "Invalid ledger event timestamp.");
  }
  if (!Number.isSafeInteger(value.offset)) {
    throw new EventLedgerContractError(
      "invalid_event",
      "Ledger event offset must be a safe integer.",
    );
  }
  stableJson(value);
  return value;
}

export function exportEventJsonl(
  events: readonly LedgerEvent[],
  options: EventExportOptions,
): EventJsonlExport {
  assertExportOptions(options);
  let previousChecksum = options.previousChecksum;
  const lines: string[] = [];

  for (const [index, candidate] of events.entries()) {
    const event = validateLedgerEvent(candidate);
    const expectedOffset = options.startOffset + index;
    if (event.offset !== expectedOffset) {
      throw new EventLedgerContractError(
        "non_contiguous_offset",
        `Expected event offset ${expectedOffset}, received ${event.offset}.`,
      );
    }

    const body: EventExportLineBody = { event, previous_checksum: previousChecksum };
    const checksum = sha256(stableJson(body));
    const line: EventExportLine = { ...body, checksum };
    lines.push(stableJson(line));
    previousChecksum = checksum;
  }

  const jsonl = lines.length === 0 ? "" : `${lines.join("\n")}\n`;
  return {
    jsonl,
    manifest: buildManifest(events, options, previousChecksum, jsonl),
  };
}

export function verifyEventJsonl(jsonl: string, options: EventExportOptions): EventExportManifest {
  assertExportOptions(options);
  if (jsonl.length > 0 && !jsonl.endsWith("\n")) {
    throw new EventLedgerContractError(
      "invalid_export",
      "Canonical event JSONL must end with a newline.",
    );
  }

  const rawLines = jsonl.length === 0 ? [] : jsonl.slice(0, -1).split("\n");
  const events: LedgerEvent[] = [];
  let previousChecksum = options.previousChecksum;

  for (const [index, rawLine] of rawLines.entries()) {
    const parsed = parseExportLine(rawLine);
    if (parsed.previous_checksum !== previousChecksum) {
      throw new EventLedgerContractError(
        "checksum_chain_mismatch",
        `Checksum chain diverged before offset ${options.startOffset + index}.`,
      );
    }
    const event = validateLedgerEvent(parsed.event);
    const expectedOffset = options.startOffset + index;
    if (event.offset !== expectedOffset) {
      throw new EventLedgerContractError(
        "non_contiguous_offset",
        `Expected event offset ${expectedOffset}, received ${event.offset}.`,
      );
    }

    const expectedChecksum = sha256(
      stableJson({
        event,
        previous_checksum: parsed.previous_checksum,
      } satisfies EventExportLineBody),
    );
    if (parsed.checksum !== expectedChecksum) {
      throw new EventLedgerContractError(
        "checksum_mismatch",
        `Checksum mismatch at event offset ${event.offset}.`,
      );
    }
    if (stableJson(parsed) !== rawLine) {
      throw new EventLedgerContractError(
        "invalid_export",
        `Event offset ${event.offset} is not encoded as canonical JSON.`,
      );
    }

    events.push(event);
    previousChecksum = parsed.checksum;
  }

  return buildManifest(events, options, previousChecksum, jsonl);
}

export function decodeVerifiedEventJsonl(
  jsonl: string,
  options: EventExportOptions,
): VerifiedEventJsonl {
  const manifest = verifyEventJsonl(jsonl, options);
  const events =
    jsonl.length === 0
      ? []
      : jsonl
          .slice(0, -1)
          .split("\n")
          .map((line) => validateLedgerEvent(parseExportLine(line).event));
  return { events, manifest };
}

function buildManifest(
  events: readonly LedgerEvent[],
  options: EventExportOptions,
  headChecksum: Sha256Checksum | null,
  jsonl: string,
): EventExportManifest {
  return {
    export_version: 1,
    from_offset: events[0]?.offset ?? null,
    to_offset: events.at(-1)?.offset ?? null,
    event_count: events.length,
    previous_checksum: options.previousChecksum,
    head_checksum: headChecksum,
    byte_checksum: sha256(jsonl),
  };
}

function parseExportLine(rawLine: string): EventExportLine {
  let value: unknown;
  try {
    value = JSON.parse(rawLine);
  } catch {
    throw new EventLedgerContractError("invalid_export", "Event export contains invalid JSON.");
  }
  if (!isPlainObject(value)) {
    throw new EventLedgerContractError("invalid_export", "Event export line must be an object.");
  }
  const keys = Object.keys(value).sort();
  if (keys.join(",") !== "checksum,event,previous_checksum") {
    throw new EventLedgerContractError(
      "invalid_export",
      "Event export line has an unexpected envelope shape.",
    );
  }
  if (typeof value.checksum !== "string" || !checksumPattern.test(value.checksum)) {
    throw new EventLedgerContractError("invalid_export", "Event export checksum is invalid.");
  }
  if (
    value.previous_checksum !== null &&
    (typeof value.previous_checksum !== "string" || !checksumPattern.test(value.previous_checksum))
  ) {
    throw new EventLedgerContractError(
      "invalid_export",
      "Event export previous checksum is invalid.",
    );
  }
  return {
    event: value.event as LedgerEvent,
    previous_checksum: value.previous_checksum as Sha256Checksum | null,
    checksum: value.checksum as Sha256Checksum,
  };
}

function assertExportOptions(options: EventExportOptions): void {
  if (!Number.isSafeInteger(options.startOffset) || options.startOffset < 1) {
    throw new EventLedgerContractError(
      "non_contiguous_offset",
      "Export startOffset must be a positive safe integer.",
    );
  }
  if (options.previousChecksum !== null && !checksumPattern.test(options.previousChecksum)) {
    throw new EventLedgerContractError(
      "checksum_chain_mismatch",
      "Export previous checksum must be null or sha256:<64 lowercase hex characters>.",
    );
  }
}

function sha256(value: string): Sha256Checksum {
  const digest = new Bun.CryptoHasher("sha256").update(value).digest("hex");
  return `sha256:${digest}`;
}

function stableJson(value: unknown, ancestors = new Set<object>()): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new EventLedgerContractError("invalid_json_value", "JSON numbers must be finite.");
    }
    return JSON.stringify(value);
  }
  if (typeof value !== "object") {
    throw new EventLedgerContractError(
      "invalid_json_value",
      `Unsupported JSON value type: ${typeof value}.`,
    );
  }
  if (ancestors.has(value)) {
    throw new EventLedgerContractError("invalid_json_value", "JSON value contains a cycle.");
  }
  ancestors.add(value);

  let encoded: string;
  if (Array.isArray(value)) {
    encoded = `[${value.map((item) => stableJson(item, ancestors)).join(",")}]`;
  } else {
    if (!isPlainObject(value)) {
      throw new EventLedgerContractError(
        "invalid_json_value",
        "JSON objects must use Object.prototype or a null prototype.",
      );
    }
    encoded = `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key], ancestors)}`)
      .join(",")}}`;
  }

  ancestors.delete(value);
  return encoded;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
