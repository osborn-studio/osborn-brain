import { describe, expect, it } from "bun:test";

import { PaTelegramBridge, PaTelegramBridgeError } from "../../src/integrations/pa-telegram.ts";

const MESSAGE = {
  idempotencyKey: "brain-today:2026-07-18:card_6fa91ccc562fb8262eb5db45c99c306a",
  text: "OSBORN BRAIN · 1/1\n证据缺口",
  buttons: [
    {
      label: "仍重要",
      callbackData: "ob1:a:card_6fa91ccc562fb8262eb5db45c99c306a",
    },
  ],
};

describe("PaTelegramBridge", () => {
  it("sends the bounded message through the authenticated PA endpoint", async () => {
    const calls: { input: string; init?: RequestInit }[] = [];
    const bridge = new PaTelegramBridge({
      baseUrl: "https://humaner.example",
      bearerToken: "a-secure-test-token-value",
      fetchImpl: async (input, init) => {
        calls.push(init === undefined ? { input: String(input) } : { input: String(input), init });
        return Response.json({
          ok: true,
          status: "delivered",
          message_id: "901",
        });
      },
    });

    const result = await bridge.deliver(MESSAGE);
    const body = JSON.parse(String(calls[0]?.init?.body));

    expect(result).toEqual({ status: "delivered", messageId: "901" });
    expect(calls[0]?.input).toBe("https://humaner.example/api/brain-today");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe(
      "Bearer a-secure-test-token-value",
    );
    expect(body).toEqual({
      schema_version: "osborn-brain-telegram-message-v1",
      idempotency_key: MESSAGE.idempotencyKey,
      text: MESSAGE.text,
      buttons: [{ label: "仍重要", callback_data: MESSAGE.buttons[0]?.callbackData }],
    });
  });

  it("validates and maps cloud action and undo receipts without trusting extra data", async () => {
    const bridge = new PaTelegramBridge({
      baseUrl: "https://humaner.example/",
      bearerToken: "a-secure-test-token-value",
      fetchImpl: async () =>
        Response.json({
          ok: true,
          receipts: [
            {
              receipt_id: "tgcb_01J50000000000000000000001",
              card_id: "card_6fa91ccc562fb8262eb5db45c99c306a",
              action: "a",
              occurred_at: "2026-07-18T17:02:00.000Z",
            },
            {
              receipt_id: "tgcb_01J50000000000000000000002",
              card_id: "card_6fa91ccc562fb8262eb5db45c99c306a",
              action: "u",
              occurred_at: "2026-07-18T17:03:00.000Z",
            },
          ],
        }),
    });

    expect(await bridge.pullReceipts()).toEqual([
      {
        receiptId: "tgcb_01J50000000000000000000001",
        cardId: "card_6fa91ccc562fb8262eb5db45c99c306a",
        action: "acted",
        occurredAt: "2026-07-18T17:02:00.000Z",
      },
      {
        receiptId: "tgcb_01J50000000000000000000002",
        cardId: "card_6fa91ccc562fb8262eb5db45c99c306a",
        action: "undo",
        occurredAt: "2026-07-18T17:03:00.000Z",
      },
    ]);
  });

  it("fails closed for insecure URLs, weak credentials, HTTP errors, and malformed responses", async () => {
    expect(
      () =>
        new PaTelegramBridge({
          baseUrl: "http://humaner.example",
          bearerToken: "a-secure-test-token-value",
        }),
    ).toThrow(PaTelegramBridgeError);
    expect(
      () =>
        new PaTelegramBridge({
          baseUrl: "https://humaner.example",
          bearerToken: "short",
        }),
    ).toThrow(PaTelegramBridgeError);

    const unavailable = new PaTelegramBridge({
      baseUrl: "https://humaner.example",
      bearerToken: "a-secure-test-token-value",
      fetchImpl: async () => new Response("do not expose this body", { status: 503 }),
    });
    const malformed = new PaTelegramBridge({
      baseUrl: "https://humaner.example",
      bearerToken: "a-secure-test-token-value",
      fetchImpl: async () => Response.json({ ok: true, message_id: 901 }),
    });

    expect(await unavailable.deliver(MESSAGE)).toEqual({
      status: "failed",
      reason: "pa_unavailable",
    });
    await expect(malformed.deliver(MESSAGE)).rejects.toMatchObject({
      code: "invalid_response",
    });
  });
});
