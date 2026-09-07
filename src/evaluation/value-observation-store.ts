import { chmod, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";

import {
  emptyValueObservationSet,
  loadValueObservationSet,
  type ValueObservationCard,
  type ValueObservationDay,
  type ValueObservationSet,
  validateValueObservationSet,
} from "./value-observation.ts";

export interface SameDayValueObservationCardReceipt {
  readonly cardId: string;
  readonly shownAt: string;
  readonly positiveAction: boolean;
  readonly useful: boolean;
  readonly irrelevantOrFalsePositive: boolean;
  readonly undo: boolean;
}

export interface SameDayValueObservationReceipt {
  readonly morningFlowSeconds: number;
  readonly maintenanceMinutes: number;
  readonly queue: {
    readonly opening: number;
    readonly arrivals: number;
    readonly handled: number;
    readonly closing: number;
  };
  readonly cards: readonly SameDayValueObservationCardReceipt[];
}

export interface SameDayValueObservationStoreOptions {
  readonly filePath: string;
  readonly now?: () => string;
}

export interface SameDayValueObservationStoreResult {
  readonly status: "appended" | "duplicate" | "updated";
  readonly observation: ValueObservationDay;
  readonly set: ValueObservationSet;
}

export type ValueObservationStoreErrorCode =
  | "immutable_card_conflict"
  | "invalid_output_path"
  | "invalid_receipt"
  | "unsafe_output_target";

export class ValueObservationStoreError extends Error {
  constructor(
    readonly code: ValueObservationStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ValueObservationStoreError";
  }
}

const timeZone = "America/Los_Angeles";
const cardIdPattern = /^card_[0-9a-f]{32}$/;
const pathLocks = new Map<string, Promise<void>>();

export class SameDayValueObservationStore {
  readonly #filePath: string;
  readonly #now: () => string;

  constructor(options: SameDayValueObservationStoreOptions) {
    this.#filePath = validateOutputPath(options.filePath);
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  async record(
    receiptInput: SameDayValueObservationReceipt,
  ): Promise<SameDayValueObservationStoreResult> {
    return withPathLock(this.#filePath, async () => {
      const now = validateNow(this.#now());
      const receipt = validateReceipt(receiptInput, now);
      await rejectSymlinkTarget(this.#filePath);
      const existing = await readExistingSet(this.#filePath, now);
      const observationDate = dateInTimeZone(now, timeZone);
      const existingDay = existing.observations.find(
        (day) => day.observation_date === observationDate,
      );
      const mergedDay = mergeDay(existingDay, receipt, observationDate, now);
      const observations = existing.observations
        .filter((day) => day.observation_date !== observationDate)
        .concat(mergedDay)
        .sort((left, right) => left.observation_date.localeCompare(right.observation_date));
      const candidate: ValueObservationSet = { ...existing, observations };
      validateValueObservationSet(candidate, now);

      if (existingDay && stableJson(existingDay) === stableJson(mergedDay)) {
        return { status: "duplicate", observation: existingDay, set: existing };
      }

      await writeAtomicJson(this.#filePath, candidate);
      return {
        status: existingDay ? "updated" : "appended",
        observation: mergedDay,
        set: candidate,
      };
    });
  }
}

interface ValidatedReceipt {
  readonly morningFlowSeconds: number;
  readonly maintenanceMinutes: number;
  readonly queue: SameDayValueObservationReceipt["queue"];
  readonly cards: readonly ValueObservationCard[];
}

function validateReceipt(value: SameDayValueObservationReceipt, now: string): ValidatedReceipt {
  if (!value || typeof value !== "object") invalidReceipt("Receipt must be an object.");
  assertInteger(value.morningFlowSeconds, 0, 3_600, "morningFlowSeconds");
  assertInteger(value.maintenanceMinutes, 0, 1_440, "maintenanceMinutes");
  if (!value.queue || typeof value.queue !== "object") {
    invalidReceipt("Receipt queue must be an object.");
  }
  assertInteger(value.queue.opening, 0, Number.MAX_SAFE_INTEGER, "queue.opening");
  assertInteger(value.queue.arrivals, 0, Number.MAX_SAFE_INTEGER, "queue.arrivals");
  assertInteger(value.queue.handled, 0, Number.MAX_SAFE_INTEGER, "queue.handled");
  assertInteger(value.queue.closing, 0, Number.MAX_SAFE_INTEGER, "queue.closing");
  if (value.queue.opening + value.queue.arrivals - value.queue.handled !== value.queue.closing) {
    invalidReceipt("Receipt queue arithmetic does not reconcile.");
  }
  if (!Array.isArray(value.cards) || value.cards.length < 1 || value.cards.length > 100) {
    invalidReceipt("Receipt must contain 1 to 100 real cards.");
  }

  const date = dateInTimeZone(now, timeZone);
  const nowMs = Date.parse(now);
  const ids = new Set<string>();
  const cards = value.cards.map((card): ValueObservationCard => {
    if (!card || typeof card !== "object" || !cardIdPattern.test(card.cardId)) {
      invalidReceipt("Receipt contains an invalid card ID.");
    }
    if (ids.has(card.cardId)) invalidReceipt("Receipt contains a duplicate card ID.");
    ids.add(card.cardId);
    const shownMs = Date.parse(card.shownAt);
    if (
      !Number.isFinite(shownMs) ||
      shownMs > nowMs ||
      dateInTimeZone(card.shownAt, timeZone) !== date
    ) {
      invalidReceipt("Card shown time must be real, non-future, and on the receipt day.");
    }
    if (
      typeof card.positiveAction !== "boolean" ||
      typeof card.useful !== "boolean" ||
      typeof card.irrelevantOrFalsePositive !== "boolean" ||
      typeof card.undo !== "boolean"
    ) {
      invalidReceipt("Card outcome flags must be booleans.");
    }
    return {
      card_id: card.cardId,
      shown_at: card.shownAt,
      positive_action: card.positiveAction,
      useful: card.useful,
      irrelevant_or_false_positive: card.irrelevantOrFalsePositive,
      undo: card.undo,
    };
  });
  return {
    morningFlowSeconds: value.morningFlowSeconds,
    maintenanceMinutes: value.maintenanceMinutes,
    queue: value.queue,
    cards: cards.sort((left, right) => left.card_id.localeCompare(right.card_id)),
  };
}

function mergeDay(
  existing: ValueObservationDay | undefined,
  receipt: ValidatedReceipt,
  observationDate: string,
  now: string,
): ValueObservationDay {
  if (!existing) {
    return {
      observation_date: observationDate,
      recorded_at: now,
      morning_flow_seconds: receipt.morningFlowSeconds,
      maintenance_minutes: receipt.maintenanceMinutes,
      queue: receipt.queue,
      cards: receipt.cards,
    };
  }
  if (existing.queue.opening !== receipt.queue.opening) {
    invalidReceipt("Same-day queue opening is immutable.");
  }
  const cards = new Map(existing.cards.map((card) => [card.card_id, card]));
  for (const incoming of receipt.cards) {
    const prior = cards.get(incoming.card_id);
    if (prior && prior.shown_at !== incoming.shown_at) {
      throw new ValueObservationStoreError(
        "immutable_card_conflict",
        "A real card cannot change its shown timestamp after the first receipt.",
      );
    }
    cards.set(incoming.card_id, prior ? mergeCard(prior, incoming) : incoming);
  }
  const semantic: Omit<ValueObservationDay, "recorded_at"> = {
    observation_date: observationDate,
    morning_flow_seconds: Math.min(existing.morning_flow_seconds, receipt.morningFlowSeconds),
    maintenance_minutes: Math.max(existing.maintenance_minutes, receipt.maintenanceMinutes),
    queue: {
      opening: existing.queue.opening,
      arrivals: Math.max(existing.queue.arrivals, receipt.queue.arrivals),
      handled: Math.max(existing.queue.handled, receipt.queue.handled),
      closing: 0,
    },
    cards: [...cards.values()].sort((left, right) => left.card_id.localeCompare(right.card_id)),
  };
  const closing = semantic.queue.opening + semantic.queue.arrivals - semantic.queue.handled;
  if (closing < 0) invalidReceipt("Merged same-day queue arithmetic became negative.");
  const mergedWithoutReceiptTime = {
    ...semantic,
    queue: { ...semantic.queue, closing },
  };
  const existingWithoutReceiptTime = {
    observation_date: existing.observation_date,
    morning_flow_seconds: existing.morning_flow_seconds,
    maintenance_minutes: existing.maintenance_minutes,
    queue: existing.queue,
    cards: existing.cards,
  };
  return {
    ...mergedWithoutReceiptTime,
    recorded_at:
      stableJson(existingWithoutReceiptTime) === stableJson(mergedWithoutReceiptTime)
        ? existing.recorded_at
        : now,
  };
}

function mergeCard(
  prior: ValueObservationCard,
  incoming: ValueObservationCard,
): ValueObservationCard {
  if (incoming.undo) {
    return {
      ...incoming,
      undo: prior.undo || incoming.undo,
    };
  }
  return {
    ...prior,
    positive_action: prior.positive_action || incoming.positive_action,
    useful: prior.useful || incoming.useful,
    irrelevant_or_false_positive:
      prior.irrelevant_or_false_positive || incoming.irrelevant_or_false_positive,
    undo: prior.undo || incoming.undo,
  };
}

async function readExistingSet(filePath: string, now: string): Promise<ValueObservationSet> {
  try {
    await lstat(filePath);
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) return emptyValueObservationSet();
    throw error;
  }
  return loadValueObservationSet(filePath, now);
}

async function rejectSymlinkTarget(filePath: string): Promise<void> {
  try {
    const info = await lstat(filePath);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new ValueObservationStoreError(
        "unsafe_output_target",
        "Observation output must be a regular file, never a symlink.",
      );
    }
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) return;
    throw error;
  }
}

async function writeAtomicJson(filePath: string, value: ValueObservationSet): Promise<void> {
  const directory = path.dirname(filePath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  const handle = await open(temporaryPath, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporaryPath, filePath);
    await chmod(filePath, 0o600);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

function validateOutputPath(filePath: string): string {
  if (
    typeof filePath !== "string" ||
    !path.isAbsolute(filePath) ||
    path.parse(filePath).root === filePath
  ) {
    throw new ValueObservationStoreError(
      "invalid_output_path",
      "Observation output path must be an absolute non-root file path.",
    );
  }
  return path.normalize(filePath);
}

function validateNow(value: string): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new ValueObservationStoreError("invalid_receipt", "Trusted receipt clock is invalid.");
  }
  return value;
}

function dateInTimeZone(timestamp: string, zone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(timestamp));
}

function assertInteger(value: number, minimum: number, maximum: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    invalidReceipt(`${name} is outside its accepted integer range.`);
  }
}

function invalidReceipt(message: string): never {
  throw new ValueObservationStoreError("invalid_receipt", message);
}

function stableJson(value: unknown): string {
  return JSON.stringify(value);
}

function isErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function withPathLock<T>(filePath: string, action: () => Promise<T>): Promise<T> {
  const prior = pathLocks.get(filePath) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prior.then(() => current);
  pathLocks.set(filePath, tail);
  await prior;
  try {
    return await action();
  } finally {
    release();
    if (pathLocks.get(filePath) === tail) pathLocks.delete(filePath);
  }
}
