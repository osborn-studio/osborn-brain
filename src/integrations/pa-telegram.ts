import { containsSecretLikeContent } from "../materialization/markdown-materializer.ts";
import type {
  BrainTodayReceipt,
  BrainTodayTelegramDeliveryResult,
  BrainTodayTelegramMessage,
  BrainTodayTelegramTransport,
} from "../today/today-delivery.ts";

export interface PaTelegramBridgeOptions {
  readonly baseUrl: string;
  readonly bearerToken: string;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type PaTelegramBridgeErrorCode =
  | "invalid_configuration"
  | "invalid_message"
  | "invalid_response"
  | "pa_unavailable";

export class PaTelegramBridgeError extends Error {
  constructor(
    readonly code: PaTelegramBridgeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PaTelegramBridgeError";
  }
}

const idempotencyPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const callbackPattern = /^ob1:[oasdu]:card_[0-9a-f]{32}$/;
const receiptIdPattern = /^tgcb_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const cardIdPattern = /^card_[0-9a-f]{32}$/;
const utcTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const actionMap = {
  o: "opened",
  a: "acted",
  s: "snoozed",
  d: "dismissed",
  u: "undo",
} as const;

export class PaTelegramBridge implements BrainTodayTelegramTransport {
  readonly #endpoint: string;
  readonly #bearerToken: string;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;

  constructor(options: PaTelegramBridgeOptions) {
    this.#endpoint = validateBaseUrl(options.baseUrl);
    this.#bearerToken = validateToken(options.bearerToken);
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
    if (
      !Number.isSafeInteger(this.#timeoutMs) ||
      this.#timeoutMs < 1_000 ||
      this.#timeoutMs > 60_000
    ) {
      throw new PaTelegramBridgeError(
        "invalid_configuration",
        "PA bridge timeout must be between 1 and 60 seconds.",
      );
    }
  }

  async deliver(message: BrainTodayTelegramMessage): Promise<BrainTodayTelegramDeliveryResult> {
    validateMessage(message);
    const response = await this.#request("POST", {
      schema_version: "osborn-brain-telegram-message-v1",
      idempotency_key: message.idempotencyKey,
      text: message.text,
      buttons: message.buttons.map((button) => ({
        label: button.label,
        callback_data: button.callbackData,
      })),
    });
    if (!response) return { status: "failed" as const, reason: "pa_unavailable" };
    const value = await readJson(response);
    if (
      !isObject(value) ||
      value.ok !== true ||
      (value.status !== "delivered" && value.status !== "duplicate") ||
      typeof value.message_id !== "string" ||
      value.message_id.length < 1 ||
      value.message_id.length > 64
    ) {
      throw new PaTelegramBridgeError(
        "invalid_response",
        "PA Telegram delivery returned an invalid response.",
      );
    }
    const status = value.status as "delivered" | "duplicate";
    return { status, messageId: value.message_id };
  }

  async pullReceipts(): Promise<readonly BrainTodayReceipt[]> {
    const response = await this.#request("GET");
    if (!response) {
      throw new PaTelegramBridgeError("pa_unavailable", "PA receipt mailbox is unavailable.");
    }
    const value = await readJson(response);
    if (!isObject(value) || value.ok !== true || !Array.isArray(value.receipts)) {
      throw new PaTelegramBridgeError(
        "invalid_response",
        "PA Telegram receipt mailbox returned an invalid response.",
      );
    }
    if (value.receipts.length > 500) {
      throw new PaTelegramBridgeError(
        "invalid_response",
        "PA Telegram receipt batch exceeds its fixed limit.",
      );
    }
    return value.receipts.map(parseReceipt);
  }

  async #request(method: "GET" | "POST", body?: unknown): Promise<Response | null> {
    try {
      const response = await this.#fetch(this.#endpoint, {
        method,
        headers: {
          authorization: `Bearer ${this.#bearerToken}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      return response.ok ? response : null;
    } catch {
      return null;
    }
  }
}

function validateMessage(message: BrainTodayTelegramMessage): void {
  if (
    !message ||
    !idempotencyPattern.test(message.idempotencyKey) ||
    typeof message.text !== "string" ||
    message.text.length < 1 ||
    message.text.length > 3_500 ||
    message.text.includes("\u0000") ||
    containsSecretLikeContent(message.text) ||
    !Array.isArray(message.buttons) ||
    message.buttons.length < 1 ||
    message.buttons.length > 5
  ) {
    throw new PaTelegramBridgeError("invalid_message", "PA Telegram message is invalid.");
  }
  for (const button of message.buttons) {
    if (
      typeof button?.label !== "string" ||
      button.label.trim() !== button.label ||
      button.label.length < 1 ||
      button.label.length > 20 ||
      !callbackPattern.test(button.callbackData)
    ) {
      throw new PaTelegramBridgeError("invalid_message", "PA Telegram button is invalid.");
    }
  }
}

function parseReceipt(value: unknown): BrainTodayReceipt {
  if (!isObject(value)) invalidResponse();
  const keys = Object.keys(value).sort().join(",");
  if (keys !== "action,card_id,occurred_at,receipt_id") invalidResponse();
  if (
    typeof value.receipt_id !== "string" ||
    !receiptIdPattern.test(value.receipt_id) ||
    typeof value.card_id !== "string" ||
    !cardIdPattern.test(value.card_id) ||
    (value.action !== "o" &&
      value.action !== "a" &&
      value.action !== "s" &&
      value.action !== "d" &&
      value.action !== "u") ||
    typeof value.occurred_at !== "string" ||
    !utcTimestampPattern.test(value.occurred_at) ||
    !Number.isFinite(Date.parse(value.occurred_at))
  ) {
    invalidResponse();
  }
  return {
    receiptId: value.receipt_id,
    cardId: value.card_id,
    action: actionMap[value.action],
    occurredAt: value.occurred_at,
  };
}

function validateBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PaTelegramBridgeError("invalid_configuration", "PA base URL is invalid.");
  }
  const localHttp =
    url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (
    (url.protocol !== "https:" && !localHttp) ||
    url.username !== "" ||
    url.password !== "" ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new PaTelegramBridgeError(
      "invalid_configuration",
      "PA base URL must be HTTPS with no credentials, path, query, or fragment.",
    );
  }
  return new URL("/api/brain-today", url).toString();
}

function validateToken(value: string): string {
  if (
    typeof value !== "string" ||
    value.length < 16 ||
    value.length > 512 ||
    [...value].some((character) => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127)
  ) {
    throw new PaTelegramBridgeError("invalid_configuration", "PA bearer token is invalid.");
  }
  return value;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new PaTelegramBridgeError("invalid_response", "PA response is not valid JSON.");
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidResponse(): never {
  throw new PaTelegramBridgeError("invalid_response", "PA receipt contains invalid data.");
}
