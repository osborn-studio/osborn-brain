import {
  type CanonicalId,
  type CanonicalRegistry,
  parseCanonicalId,
  validateCanonicalRegistry,
} from "../domain/canonical-identity.ts";
import { parseEventId } from "../domain/event-ledger.ts";
import { containsSecretLikeContent } from "../materialization/markdown-materializer.ts";
import { SENSITIVITIES, type Sensitivity } from "../security/provider-policy.ts";

export interface TodayCandidateProvenanceInput {
  readonly sourceEventId: string;
  readonly sourceUrl: string;
  readonly capturedAt: string;
}

export interface TodayReminderSource {
  readonly canonicalId: CanonicalId;
  readonly title: string;
  readonly path: string;
  readonly remindAt: string;
  readonly sensitivity: Sensitivity;
  readonly provenance: readonly TodayCandidateProvenanceInput[];
}

export interface TodayCandidateInput {
  readonly now: string;
  readonly sourceEventOffset: number;
  readonly registry: CanonicalRegistry;
  readonly authorizedCanonicalIds: readonly CanonicalId[];
  readonly reminders: readonly TodayReminderSource[];
  readonly sensitiveSourcesEnabled?: boolean;
}

export interface TodayCandidateProvenance {
  readonly source_event_id: string;
  readonly source_url: string;
  readonly captured_at: string;
}

export const TODAY_ACTIONS = ["open_source", "mark_acted", "snooze", "dismiss"] as const;
export type TodayAction = (typeof TODAY_ACTIONS)[number];

export interface TodayCard {
  readonly card_id: string;
  readonly canonical_id: CanonicalId;
  readonly kind: "explicit_reminder";
  readonly title: string;
  readonly path: string;
  readonly remind_at: string;
  readonly reason: {
    readonly code: "explicit_reminder_due";
    readonly detail: "Explicit remind_at is due within the UTC seven-day window.";
    readonly window_start: string;
    readonly window_end: string;
  };
  readonly provenance: readonly TodayCandidateProvenance[];
  readonly actions: typeof TODAY_ACTIONS;
}

export type TodayCandidateResult =
  | {
      readonly state: "candidate";
      readonly card: TodayCard;
      readonly source_event_offset: number;
      readonly generated_at: string;
      readonly empty_message: null;
    }
  | {
      readonly state: "empty";
      readonly card: null;
      readonly source_event_offset: number;
      readonly generated_at: string;
      readonly empty_message: "今天没有值得打扰你的内容";
    };

export type TodayCandidateValidationErrorCode =
  | "invalid_authorization"
  | "invalid_now"
  | "invalid_offset"
  | "invalid_reminder";

export class TodayCandidateValidationError extends Error {
  constructor(
    readonly code: TodayCandidateValidationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TodayCandidateValidationError";
  }
}

interface ValidatedReminder extends TodayReminderSource {
  readonly normalizedRemindAt: string;
  readonly remindAtMs: number;
}

const utcTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const MAX_REMINDERS = 10_000;
const DAY_MS = 86_400_000;

export function generateTodayCandidate(input: TodayCandidateInput): TodayCandidateResult {
  const validated = validateInput(input);
  const now = new Date(input.now);
  const generatedAt = now.toISOString();
  const windowStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const windowEndMs = windowStartMs + 7 * DAY_MS;
  const windowStart = new Date(windowStartMs).toISOString();
  const windowEnd = new Date(windowEndMs).toISOString();
  const objects = new Map(validated.registry.objects.map((object) => [object.canonicalId, object]));
  const eligible = validated.reminders
    .filter((reminder) => {
      const object = objects.get(reminder.canonicalId);
      return (
        validated.authorizedIds.has(reminder.canonicalId) &&
        object?.lifecycle === "active" &&
        object.currentPath === reminder.path &&
        reminder.sensitivity !== "restricted" &&
        (reminder.sensitivity !== "sensitive" || input.sensitiveSourcesEnabled === true) &&
        reminder.remindAtMs >= windowStartMs &&
        reminder.remindAtMs <= windowEndMs
      );
    })
    .sort((left, right) =>
      left.remindAtMs !== right.remindAtMs
        ? left.remindAtMs - right.remindAtMs
        : compareText(left.canonicalId, right.canonicalId),
    );
  const selected = eligible[0];
  if (!selected) {
    return {
      state: "empty",
      card: null,
      source_event_offset: input.sourceEventOffset,
      generated_at: generatedAt,
      empty_message: "今天没有值得打扰你的内容",
    };
  }

  return {
    state: "candidate",
    card: {
      card_id: createCardId(selected.canonicalId, selected.normalizedRemindAt),
      canonical_id: selected.canonicalId,
      kind: "explicit_reminder",
      title: selected.title,
      path: selected.path,
      remind_at: selected.normalizedRemindAt,
      reason: {
        code: "explicit_reminder_due",
        detail: "Explicit remind_at is due within the UTC seven-day window.",
        window_start: windowStart,
        window_end: windowEnd,
      },
      provenance: [...selected.provenance]
        .sort((left, right) =>
          compareText(
            `${left.capturedAt}\u0000${left.sourceEventId}`,
            `${right.capturedAt}\u0000${right.sourceEventId}`,
          ),
        )
        .map((source) => ({
          source_event_id: source.sourceEventId,
          source_url: source.sourceUrl,
          captured_at: normalizeUtcTimestamp(source.capturedAt, "invalid provenance timestamp"),
        })),
      actions: TODAY_ACTIONS,
    },
    source_event_offset: input.sourceEventOffset,
    generated_at: generatedAt,
    empty_message: null,
  };
}

function validateInput(input: TodayCandidateInput): {
  readonly registry: CanonicalRegistry;
  readonly authorizedIds: ReadonlySet<CanonicalId>;
  readonly reminders: readonly ValidatedReminder[];
} {
  if (!input || !isUtcTimestamp(input.now)) {
    throw new TodayCandidateValidationError("invalid_now", "Today generation time is invalid.");
  }
  if (!Number.isSafeInteger(input.sourceEventOffset) || input.sourceEventOffset < 0) {
    throw new TodayCandidateValidationError(
      "invalid_offset",
      "Today source event offset is invalid.",
    );
  }
  const registry = validateCanonicalRegistry(input.registry);
  if (
    !Array.isArray(input.authorizedCanonicalIds) ||
    input.authorizedCanonicalIds.length > MAX_REMINDERS
  ) {
    throw new TodayCandidateValidationError(
      "invalid_authorization",
      "Today authorization set is invalid.",
    );
  }
  let authorizedIds: Set<CanonicalId>;
  try {
    authorizedIds = new Set(
      input.authorizedCanonicalIds.map((canonicalId) => parseCanonicalId(canonicalId)),
    );
  } catch {
    throw new TodayCandidateValidationError(
      "invalid_authorization",
      "Today authorization set contains an invalid canonical ID.",
    );
  }
  if (authorizedIds.size !== input.authorizedCanonicalIds.length) {
    throw new TodayCandidateValidationError(
      "invalid_authorization",
      "Today authorization set contains a duplicate canonical ID.",
    );
  }
  if (!Array.isArray(input.reminders) || input.reminders.length > MAX_REMINDERS) {
    throw new TodayCandidateValidationError("invalid_reminder", "Today reminders are invalid.");
  }
  const ids = new Set<CanonicalId>();
  const reminders = input.reminders.map((reminder) => {
    try {
      const canonicalId = parseCanonicalId(reminder.canonicalId);
      if (ids.has(canonicalId)) throw new Error("duplicate reminder canonical ID");
      ids.add(canonicalId);
      validateTitle(reminder.title);
      validatePath(reminder.path);
      if (!SENSITIVITIES.includes(reminder.sensitivity)) throw new Error("invalid sensitivity");
      validateProvenance(reminder.provenance);
      const normalizedRemindAt = normalizeReminderAt(reminder.remindAt);
      return {
        ...reminder,
        canonicalId,
        normalizedRemindAt,
        remindAtMs: Date.parse(normalizedRemindAt),
      };
    } catch {
      throw new TodayCandidateValidationError(
        "invalid_reminder",
        "Today reminder contains invalid metadata.",
      );
    }
  });
  return { registry, authorizedIds, reminders };
}

function validateTitle(value: string): void {
  if (
    typeof value !== "string" ||
    value.trim() !== value ||
    value.length < 1 ||
    value.length > 200 ||
    value.includes("\u0000") ||
    containsSecretLikeContent(value)
  ) {
    throw new Error("invalid reminder title");
  }
}

function validatePath(value: string): void {
  if (
    typeof value !== "string" ||
    value.trim() !== value ||
    value.length < 4 ||
    value.length > 1_024 ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes("\u0000") ||
    value.includes("\r") ||
    value.includes("\n") ||
    !value.endsWith(".md") ||
    value.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error("invalid reminder path");
  }
}

function validateProvenance(value: readonly TodayCandidateProvenanceInput[]): void {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) {
    throw new Error("invalid reminder provenance");
  }
  const eventIds = new Set<string>();
  for (const source of value) {
    parseEventId(source.sourceEventId);
    if (
      eventIds.has(source.sourceEventId) ||
      typeof source.sourceUrl !== "string" ||
      source.sourceUrl.trim() !== source.sourceUrl ||
      source.sourceUrl.length < 1 ||
      source.sourceUrl.length > 2_048 ||
      source.sourceUrl.includes("\u0000") ||
      containsSecretLikeContent(source.sourceUrl) ||
      !isUtcTimestamp(source.capturedAt)
    ) {
      throw new Error("invalid reminder provenance");
    }
    eventIds.add(source.sourceEventId);
  }
}

function normalizeReminderAt(value: string): string {
  if (datePattern.test(value)) {
    const date = new Date(`${value}T00:00:00.000Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
      throw new Error("invalid remind_at date");
    }
    return date.toISOString();
  }
  return normalizeUtcTimestamp(value, "invalid remind_at timestamp");
}

function normalizeUtcTimestamp(value: string, message: string): string {
  if (!isUtcTimestamp(value)) throw new Error(message);
  return new Date(value).toISOString();
}

function isUtcTimestamp(value: string): boolean {
  if (typeof value !== "string" || !utcTimestampPattern.test(value)) return false;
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

function createCardId(canonicalId: CanonicalId, remindAt: string): string {
  const hash = new Bun.CryptoHasher("sha256")
    .update(`today-explicit-reminder-v1\u0000${canonicalId}\u0000${remindAt}`)
    .digest("hex");
  return `card_${hash.slice(0, 32)}`;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
