import { Database } from "bun:sqlite";
import { chmodSync, existsSync, lstatSync } from "node:fs";
import { chmod, lstat, mkdir } from "node:fs/promises";
import path from "node:path";
import Ajv from "ajv";

import todayBriefSchema from "../../config/today-brief-result.schema.json" with { type: "json" };
import type { CanonicalId } from "../domain/canonical-identity.ts";
import type { LedgerEvent } from "../domain/event-ledger.ts";
import { SameDayValueObservationStore } from "../evaluation/value-observation-store.ts";
import {
  type CardFeedbackCommand,
  CardFeedbackError,
  type CardFeedbackSubject,
  projectCardFeedback,
  recordCardFeedback,
} from "../feedback/card-feedback.ts";
import { SQLiteEventLedger } from "../storage/sqlite-event-ledger.ts";
import type { TodayBriefCard, TodayBriefResult } from "./today-brief.ts";

export const BRAIN_TODAY_ACTIONS = ["opened", "acted", "snoozed", "dismissed", "undo"] as const;
export type BrainTodayAction = (typeof BRAIN_TODAY_ACTIONS)[number];
export type TodayDeliveryMode = "dry_run" | "live";

export interface BrainTodayTelegramButton {
  readonly label: string;
  readonly callbackData: string;
}

export interface BrainTodayTelegramMessage {
  readonly idempotencyKey: string;
  readonly text: string;
  readonly buttons: readonly BrainTodayTelegramButton[];
}

export type BrainTodayTelegramDeliveryResult =
  | { readonly status: "delivered" | "duplicate"; readonly messageId: string }
  | { readonly status: "failed"; readonly reason: string };

export interface BrainTodayTelegramTransport {
  deliver(message: BrainTodayTelegramMessage): Promise<BrainTodayTelegramDeliveryResult>;
}

export interface BrainTodayReceipt {
  readonly receiptId: string;
  readonly cardId: string;
  readonly action: BrainTodayAction;
  readonly occurredAt: string;
}

export interface TodayDeliveryServiceOptions {
  readonly runtimeDirectory: string;
  readonly transport: BrainTodayTelegramTransport;
  readonly now?: () => string;
}

export interface TodayDeliveryResult {
  readonly state: "already_delivered" | "delivered" | "dry_run" | "empty";
  readonly delivered: number;
  readonly skipped: number;
  readonly previews: readonly BrainTodayTelegramMessage[];
}

export interface TodayReceiptApplyResult {
  readonly applied: number;
  readonly duplicates: number;
  readonly rejected: number;
}

export interface TodayOperationalMetrics {
  readonly maintenanceMinutes: number;
  readonly queue: {
    readonly opening: number;
    readonly arrivals: number;
    readonly handled: number;
    readonly closing: number;
  };
}

export interface TodayOperationsResult {
  readonly state: "recorded";
  readonly observationUpdated: boolean;
}

export type TodayDeliveryErrorCode =
  | "delivery_failed"
  | "invalid_brief"
  | "invalid_operations"
  | "invalid_receipt"
  | "invalid_runtime_path";

export class TodayDeliveryError extends Error {
  constructor(
    readonly code: TodayDeliveryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TodayDeliveryError";
  }
}

interface DeliveryRow {
  readonly card_id: string;
  readonly canonical_id: string;
  readonly source_event_offset: number;
  readonly local_date: string;
  readonly shown_at: string;
  readonly message_id: string;
}

interface ReceiptRow {
  readonly receipt_id: string;
}

interface OperationsRow {
  readonly local_date: string;
  readonly maintenance_minutes: number;
  readonly queue_opening: number;
  readonly queue_arrivals: number;
  readonly queue_handled: number;
  readonly queue_closing: number;
  readonly recorded_at: string;
}

const validateBriefSchema = new Ajv({ allErrors: true, strict: true }).compile<TodayBriefResult>(
  todayBriefSchema,
);
const utcTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const receiptIdPattern = /^tgcb_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const cardIdPattern = /^card_[0-9a-f]{32}$/;
const timeZone = "America/Los_Angeles";
const maximumMorningFlowMs = 3_600_000;

export class TodayDeliveryService {
  readonly #runtimeDirectory: string;
  readonly #transport: BrainTodayTelegramTransport;
  readonly #now: () => string;

  constructor(options: TodayDeliveryServiceOptions) {
    this.#runtimeDirectory = validateRuntimeDirectory(options.runtimeDirectory);
    if (!options.transport || typeof options.transport.deliver !== "function") {
      throw new TodayDeliveryError("invalid_runtime_path", "Telegram transport is invalid.");
    }
    this.#transport = options.transport;
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  async deliver(input: {
    readonly brief: TodayBriefResult;
    readonly mode: TodayDeliveryMode;
  }): Promise<TodayDeliveryResult> {
    const now = validateNow(this.#now());
    validateBrief(input.brief, now);
    if (input.brief.cards.length === 0) {
      return { state: "empty", delivered: 0, skipped: 0, previews: [] };
    }
    const localDate = dateInTimeZone(now);
    const messages = input.brief.cards.map((card, index) =>
      renderTelegramMessage(
        card,
        index,
        input.brief.cards.length,
        input.brief.source_event_offset,
        localDate,
      ),
    );
    if (input.mode === "dry_run") {
      return {
        state: "dry_run",
        delivered: 0,
        skipped: 0,
        previews: messages,
      };
    }
    if (input.mode !== "live") {
      throw new TodayDeliveryError("invalid_brief", "Today delivery mode is invalid.");
    }

    await this.#prepareRuntime();
    const state = this.#openState();
    let ledger: SQLiteEventLedger | null = null;
    let delivered = 0;
    let skipped = 0;
    try {
      for (const [index, card] of input.brief.cards.entries()) {
        if (findDelivery(state, card.card_id)) {
          skipped++;
          continue;
        }
        const message = messages[index];
        if (!message) throw new TodayDeliveryError("invalid_brief", "Rendered card is missing.");
        const remote = await this.#transport.deliver(message);
        if (remote.status === "failed") {
          throw new TodayDeliveryError("delivery_failed", "PA Telegram delivery failed.");
        }
        ledger ??= this.#openLedger();
        await recordCardFeedback({
          ledger,
          subject: subjectFor(card, input.brief.source_event_offset),
          command: { type: "shown" },
          occurredAt: now,
          actor: { actor_type: "system", actor_id: "today-delivery" },
          idempotencyKey: message.idempotencyKey,
          correlationId: `cor_today_${localDate.replaceAll("-", "")}`,
        });
        state.run(
          `INSERT OR IGNORE INTO deliveries
             (card_id, canonical_id, source_event_offset, local_date, shown_at, message_id)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            card.card_id,
            card.canonical_id,
            input.brief.source_event_offset,
            localDate,
            now,
            remote.messageId,
          ],
        );
        delivered++;
      }
    } finally {
      ledger?.close();
      state.close(true);
    }
    return {
      state: delivered === 0 ? "already_delivered" : "delivered",
      delivered,
      skipped,
      previews: [],
    };
  }

  async deliveredCardIds(): Promise<ReadonlySet<string>> {
    if (!(await Bun.file(this.#statePath()).exists())) return new Set();
    assertSafeRuntimeFile(this.#statePath());
    const state = new Database(this.#statePath(), { readonly: true, strict: true });
    try {
      const rows = state
        .query<{ readonly card_id: string }, []>(
          "SELECT DISTINCT card_id FROM deliveries ORDER BY card_id ASC",
        )
        .all();
      return new Set(rows.map((row) => row.card_id));
    } finally {
      state.close(false);
    }
  }

  async recordOperations(metrics: TodayOperationalMetrics): Promise<TodayOperationsResult> {
    const validated = validateOperationalMetrics(metrics);
    const now = validateNow(this.#now());
    const localDate = dateInTimeZone(now);
    await this.#prepareRuntime();
    const state = this.#openState();
    let ledger: SQLiteEventLedger | null = null;
    try {
      const deliveries = deliveriesForDate(state, localDate);
      if (deliveries.length === 0) {
        throw new TodayDeliveryError(
          "invalid_operations",
          "Today operations require at least one acknowledged delivery on the current local day.",
        );
      }
      validateOperationalUpdate(findOperations(state, localDate), validated);
      state.run(
        `INSERT INTO daily_operations
           (local_date, maintenance_minutes, queue_opening, queue_arrivals, queue_handled,
            queue_closing, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(local_date) DO UPDATE SET
           maintenance_minutes = excluded.maintenance_minutes,
           queue_opening = excluded.queue_opening,
           queue_arrivals = excluded.queue_arrivals,
           queue_handled = excluded.queue_handled,
           queue_closing = excluded.queue_closing,
           recorded_at = excluded.recorded_at`,
        [
          localDate,
          validated.maintenanceMinutes,
          validated.queue.opening,
          validated.queue.arrivals,
          validated.queue.handled,
          validated.queue.closing,
          now,
        ],
      );
      ledger = this.#openLedger();
      const observationUpdated = await recordObservation(
        state,
        ledger,
        new SameDayValueObservationStore({
          filePath: path.join(this.#runtimeDirectory, "value-observations.json"),
          now: () => now,
        }),
        localDate,
      );
      return { state: "recorded", observationUpdated };
    } finally {
      ledger?.close();
      state.close(true);
    }
  }

  async applyReceipts(receipts: readonly BrainTodayReceipt[]): Promise<TodayReceiptApplyResult> {
    if (!Array.isArray(receipts) || receipts.length > 500) {
      throw new TodayDeliveryError("invalid_receipt", "Receipt batch is invalid.");
    }
    if (!(await Bun.file(this.#statePath()).exists())) {
      return { applied: 0, duplicates: 0, rejected: receipts.length };
    }
    await this.#prepareRuntime();
    const now = validateNow(this.#now());
    const state = this.#openState();
    const ledger = this.#openLedger();
    const observationStore = new SameDayValueObservationStore({
      filePath: path.join(this.#runtimeDirectory, "value-observations.json"),
      now: () => now,
    });
    let applied = 0;
    let duplicates = 0;
    let rejected = 0;
    try {
      const orderedReceipts = [...receipts].sort(compareReceipts);
      for (const candidate of orderedReceipts) {
        let receipt: BrainTodayReceipt;
        try {
          receipt = validateReceipt(candidate, now);
        } catch {
          rejected++;
          continue;
        }
        if (findReceipt(state, receipt.receiptId)) {
          duplicates++;
          continue;
        }
        const delivery = findDelivery(state, receipt.cardId);
        if (!delivery || !isSameDayReceipt(delivery, receipt, now)) {
          insertReceipt(state, receipt, "rejected");
          rejected++;
          continue;
        }
        try {
          await recordCardFeedback({
            ledger,
            subject: {
              cardId: delivery.card_id,
              canonicalId: delivery.canonical_id as CanonicalId,
              sourceEventOffset: delivery.source_event_offset,
            },
            command: await commandFor(receipt, delivery, ledger),
            occurredAt: receipt.occurredAt,
            actor: { actor_type: "user", actor_id: "telegram-owner" },
            idempotencyKey: `today-receipt:${receipt.receiptId}`,
            correlationId: `cor_today_feedback_${shortHash(receipt.receiptId)}`,
          });
          await recordObservation(state, ledger, observationStore, delivery.local_date);
          insertReceipt(state, receipt, "applied");
          applied++;
        } catch (error) {
          if (error instanceof CardFeedbackError) {
            insertReceipt(state, receipt, "rejected");
            rejected++;
            continue;
          }
          throw error;
        }
      }
    } finally {
      ledger.close();
      state.close(true);
    }
    return { applied, duplicates, rejected };
  }

  #openLedger(): SQLiteEventLedger {
    const ledgerPath = path.join(this.#runtimeDirectory, "ledger.sqlite");
    assertSafeRuntimeFile(ledgerPath);
    const ledger = new SQLiteEventLedger({
      path: ledgerPath,
      now: this.#now,
    });
    try {
      chmodSync(ledgerPath, 0o600);
      return ledger;
    } catch {
      ledger.close();
      throw new TodayDeliveryError("invalid_runtime_path", "Today ledger permissions failed.");
    }
  }

  #openState(): Database {
    assertSafeRuntimeFile(this.#statePath());
    const database = new Database(this.#statePath(), {
      create: true,
      readwrite: true,
      strict: true,
    });
    database.run("PRAGMA journal_mode = WAL");
    database.run("PRAGMA busy_timeout = 5000");
    database.run("PRAGMA synchronous = FULL");
    database.run(`
      CREATE TABLE IF NOT EXISTS deliveries (
        card_id TEXT NOT NULL,
        canonical_id TEXT NOT NULL,
        source_event_offset INTEGER NOT NULL,
        local_date TEXT NOT NULL,
        shown_at TEXT NOT NULL,
        message_id TEXT NOT NULL,
        PRIMARY KEY (local_date, card_id)
      ) STRICT
    `);
    database.run(`
      CREATE TABLE IF NOT EXISTS daily_operations (
        local_date TEXT PRIMARY KEY,
        maintenance_minutes INTEGER NOT NULL CHECK (maintenance_minutes >= 0),
        queue_opening INTEGER NOT NULL CHECK (queue_opening >= 0),
        queue_arrivals INTEGER NOT NULL CHECK (queue_arrivals >= 0),
        queue_handled INTEGER NOT NULL CHECK (queue_handled >= 0),
        queue_closing INTEGER NOT NULL CHECK (queue_closing >= 0),
        recorded_at TEXT NOT NULL
      ) STRICT
    `);
    database.run(`
      CREATE TABLE IF NOT EXISTS receipts (
        receipt_id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL,
        action TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('applied', 'rejected'))
      ) STRICT
    `);
    try {
      chmodSync(this.#statePath(), 0o600);
      return database;
    } catch {
      database.close(true);
      throw new TodayDeliveryError(
        "invalid_runtime_path",
        "Today delivery-state permissions failed.",
      );
    }
  }

  #statePath(): string {
    return path.join(this.#runtimeDirectory, "today-delivery.sqlite");
  }

  async #prepareRuntime(): Promise<void> {
    await mkdir(this.#runtimeDirectory, { recursive: true, mode: 0o700 });
    const metadata = await lstat(this.#runtimeDirectory);
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      throw new TodayDeliveryError(
        "invalid_runtime_path",
        "Today runtime must be a regular directory.",
      );
    }
    await chmod(this.#runtimeDirectory, 0o700);
  }
}

function assertSafeRuntimeFile(filePath: string): void {
  if (!existsSync(filePath)) return;
  const metadata = lstatSync(filePath);
  if (metadata.isSymbolicLink() || !metadata.isFile()) {
    throw new TodayDeliveryError(
      "invalid_runtime_path",
      "Today runtime files must be regular files.",
    );
  }
}

async function recordObservation(
  state: Database,
  ledger: SQLiteEventLedger,
  store: SameDayValueObservationStore,
  localDate: string,
): Promise<boolean> {
  const operations = findOperations(state, localDate);
  if (!operations) return false;
  const deliveries = deliveriesForDate(state, localDate);
  const events = await ledger.readAfter(0, 10_000);
  const latestUserEvent = events
    .filter(
      (event) =>
        event.aggregate_type === "today_card" &&
        event.actor.actor_type === "user" &&
        deliveries.some((delivery) => delivery.card_id === event.aggregate_id),
    )
    .sort((left, right) => left.offset - right.offset)
    .at(-1);
  if (!latestUserEvent) return false;
  const cards = deliveries.map((delivery) => observationCard(delivery, events));
  const firstShownAt = deliveries
    .map((delivery) => delivery.shown_at)
    .sort()
    .at(0);
  if (!firstShownAt) throw new TodayDeliveryError("invalid_receipt", "Delivery day is empty.");
  const flowSeconds = Math.floor(
    (Date.parse(latestUserEvent.occurred_at) - Date.parse(firstShownAt)) / 1_000,
  );
  await store.record({
    morningFlowSeconds: flowSeconds,
    maintenanceMinutes: operations.maintenance_minutes,
    queue: {
      opening: operations.queue_opening,
      arrivals: operations.queue_arrivals,
      handled: operations.queue_handled,
      closing: operations.queue_closing,
    },
    cards: cards.map(({ handled: _handled, ...card }) => card),
  });
  return true;
}

function observationCard(delivery: DeliveryRow, events: readonly LedgerEvent[]) {
  const relevant = events.filter(
    (event) => event.aggregate_type === "today_card" && event.aggregate_id === delivery.card_id,
  );
  const subject = {
    cardId: delivery.card_id,
    canonicalId: delivery.canonical_id as CanonicalId,
    sourceEventOffset: delivery.source_event_offset,
  };
  const projection = projectCardFeedback(subject, relevant);
  const activeEvent = relevant.find(
    (event) => event.event_id === projection.latest_transition_event_id,
  );
  const dismissedAsNoise =
    projection.state === "dismissed" &&
    (activeEvent?.payload.reason as { code?: string } | undefined)?.code !== "wrong_time";
  return {
    cardId: delivery.card_id,
    shownAt: delivery.shown_at,
    positiveAction: projection.state === "acted",
    useful: ["opened", "acted", "snoozed"].includes(projection.state),
    irrelevantOrFalsePositive: dismissedAsNoise,
    undo: projection.undone_event_ids.length > 0,
    handled: ["opened", "acted", "dismissed", "snoozed"].includes(projection.state),
  };
}

function renderTelegramMessage(
  card: TodayBriefCard,
  index: number,
  total: number,
  sourceEventOffset: number,
  localDate: string,
): BrainTodayTelegramMessage {
  const category =
    card.category === "forgotten"
      ? "你可能忘了"
      : card.category === "contradiction"
        ? "矛盾"
        : "证据缺口";
  return {
    idempotencyKey: `brain-today:${localDate}:${card.card_id}`,
    text: [
      `OSBORN BRAIN · ${index + 1}/${total}`,
      category,
      card.title,
      `原因：${card.reason.detail}`,
      `来源：${card.path}`,
      `事件账本：${sourceEventOffset}`,
    ].join("\n"),
    buttons: [
      { label: "有用", callbackData: `ob1:o:${card.card_id}` },
      { label: "仍重要", callbackData: `ob1:a:${card.card_id}` },
      { label: "稍后", callbackData: `ob1:s:${card.card_id}` },
      { label: "不相关", callbackData: `ob1:d:${card.card_id}` },
      { label: "撤销", callbackData: `ob1:u:${card.card_id}` },
    ],
  };
}

function validateBrief(brief: TodayBriefResult, now: string): void {
  if (!validateBriefSchema(brief)) {
    throw new TodayDeliveryError("invalid_brief", "Today brief does not match its schema.");
  }
  const generatedMs = Date.parse(brief.generated_at);
  if (
    !Number.isFinite(generatedMs) ||
    generatedMs > Date.parse(now) ||
    dateInTimeZone(brief.generated_at) !== dateInTimeZone(now)
  ) {
    throw new TodayDeliveryError(
      "invalid_brief",
      "Today brief must be generated on the current local day and cannot be future-dated.",
    );
  }
}

function validateReceipt(value: BrainTodayReceipt, now: string): BrainTodayReceipt {
  if (
    !value ||
    !receiptIdPattern.test(value.receiptId) ||
    !cardIdPattern.test(value.cardId) ||
    !BRAIN_TODAY_ACTIONS.includes(value.action) ||
    !utcTimestampPattern.test(value.occurredAt) ||
    !Number.isFinite(Date.parse(value.occurredAt)) ||
    Date.parse(value.occurredAt) > Date.parse(now)
  ) {
    throw new TodayDeliveryError("invalid_receipt", "Telegram receipt is invalid.");
  }
  return value;
}

function isSameDayReceipt(delivery: DeliveryRow, receipt: BrainTodayReceipt, now: string): boolean {
  const elapsed = Date.parse(receipt.occurredAt) - Date.parse(delivery.shown_at);
  return (
    delivery.local_date === dateInTimeZone(receipt.occurredAt) &&
    delivery.local_date === dateInTimeZone(now) &&
    elapsed >= 0 &&
    elapsed <= maximumMorningFlowMs
  );
}

async function commandFor(
  receipt: BrainTodayReceipt,
  delivery: DeliveryRow,
  ledger: SQLiteEventLedger,
): Promise<CardFeedbackCommand> {
  if (receipt.action === "opened") return { type: "opened" };
  if (receipt.action === "acted") return { type: "acted" };
  if (receipt.action === "dismissed") {
    return { type: "dismissed", reason: { code: "irrelevant", detail: null } };
  }
  if (receipt.action === "snoozed")
    return {
      type: "snoozed",
      snoozeUntil: new Date(Date.parse(receipt.occurredAt) + 86_400_000).toISOString(),
    };
  const subject = {
    cardId: delivery.card_id,
    canonicalId: delivery.canonical_id as CanonicalId,
    sourceEventOffset: delivery.source_event_offset,
  };
  const events = await ledger.readAfter(0, 10_000);
  const projection = projectCardFeedback(subject, events);
  const target = events.find((event) => event.event_id === projection.latest_transition_event_id);
  if (
    target?.actor.actor_type !== "user" ||
    !projection.latest_transition_event_id ||
    !projection.active_undo_token
  ) {
    throw new CardFeedbackError(
      "invalid_undo_target",
      "Undo requires a latest active user transition.",
    );
  }
  return {
    type: "undo",
    targetEventId: projection.latest_transition_event_id,
    undoToken: projection.active_undo_token,
  };
}

function deliveriesForDate(database: Database, localDate: string): DeliveryRow[] {
  return database
    .query<DeliveryRow, [string]>(
      "SELECT * FROM deliveries WHERE local_date = ? ORDER BY card_id ASC",
    )
    .all(localDate);
}

function findOperations(database: Database, localDate: string): OperationsRow | null {
  return database
    .query<OperationsRow, [string]>("SELECT * FROM daily_operations WHERE local_date = ? LIMIT 1")
    .get(localDate);
}

function validateOperationalMetrics(metrics: TodayOperationalMetrics): TodayOperationalMetrics {
  const values = [
    metrics?.maintenanceMinutes,
    metrics?.queue?.opening,
    metrics?.queue?.arrivals,
    metrics?.queue?.handled,
    metrics?.queue?.closing,
  ];
  if (
    values.some((value) => !Number.isSafeInteger(value) || value < 0 || value > 100_000) ||
    metrics.maintenanceMinutes > 1_440 ||
    metrics.queue.opening + metrics.queue.arrivals - metrics.queue.handled !== metrics.queue.closing
  ) {
    throw new TodayDeliveryError(
      "invalid_operations",
      "Today operations require explicit non-negative counts with opening + arrivals - handled = closing.",
    );
  }
  return metrics;
}

function validateOperationalUpdate(
  prior: OperationsRow | null,
  metrics: TodayOperationalMetrics,
): void {
  if (
    prior &&
    (metrics.queue.opening !== prior.queue_opening ||
      metrics.maintenanceMinutes < prior.maintenance_minutes ||
      metrics.queue.arrivals < prior.queue_arrivals ||
      metrics.queue.handled < prior.queue_handled)
  ) {
    throw new TodayDeliveryError(
      "invalid_operations",
      "Same-day queue opening is immutable and maintenance, arrivals, and handled counts are monotonic.",
    );
  }
}

function compareReceipts(left: BrainTodayReceipt, right: BrainTodayReceipt): number {
  const time = left.occurredAt.localeCompare(right.occurredAt);
  if (time !== 0) return time;
  if (left.cardId === right.cardId && left.action !== right.action) {
    if (left.action === "undo") return 1;
    if (right.action === "undo") return -1;
  }
  return left.receiptId.localeCompare(right.receiptId);
}

function subjectFor(card: TodayBriefCard, sourceEventOffset: number): CardFeedbackSubject {
  return {
    cardId: card.card_id,
    canonicalId: card.canonical_id,
    sourceEventOffset,
  };
}

function findDelivery(database: Database, cardId: string, localDate?: string): DeliveryRow | null {
  if (localDate !== undefined) {
    return database
      .query<DeliveryRow, [string, string]>(
        "SELECT * FROM deliveries WHERE card_id = ? AND local_date = ? LIMIT 1",
      )
      .get(cardId, localDate);
  }
  return database
    .query<DeliveryRow, [string]>(
      "SELECT * FROM deliveries WHERE card_id = ? ORDER BY shown_at DESC LIMIT 1",
    )
    .get(cardId);
}

function findReceipt(database: Database, receiptId: string): ReceiptRow | null {
  return database
    .query<ReceiptRow, [string]>("SELECT receipt_id FROM receipts WHERE receipt_id = ? LIMIT 1")
    .get(receiptId);
}

function insertReceipt(
  database: Database,
  receipt: BrainTodayReceipt,
  status: "applied" | "rejected",
): void {
  database.run(
    `INSERT OR IGNORE INTO receipts (receipt_id, card_id, action, occurred_at, status)
     VALUES (?, ?, ?, ?, ?)`,
    [receipt.receiptId, receipt.cardId, receipt.action, receipt.occurredAt, status],
  );
}

function validateRuntimeDirectory(value: string): string {
  if (typeof value !== "string" || !path.isAbsolute(value) || path.parse(value).root === value) {
    throw new TodayDeliveryError(
      "invalid_runtime_path",
      "Today runtime directory must be an absolute non-root path.",
    );
  }
  return path.normalize(value);
}

function validateNow(value: string): string {
  if (!utcTimestampPattern.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new TodayDeliveryError("invalid_brief", "Today runtime clock is invalid.");
  }
  return value;
}

function dateInTimeZone(timestamp: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(timestamp));
}

function shortHash(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex").slice(0, 24);
}
