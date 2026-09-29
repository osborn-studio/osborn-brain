import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { DeepSeekProvider } from "../../src/local-console/deepseek-provider.ts";
import type { ProviderRequest } from "../../src/local-console/provider.ts";

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["answer"],
  properties: { answer: { type: "string" } },
};
const prompt = 'Return JSON {"answer":"ok"} for this synthetic test.';
const request: ProviderRequest = {
  operation: "score",
  run_id: "run_test",
  trace_id: "trc_test",
  canonical_id: "cnt_01J00000000000000000000000",
  version_id: "ver_00000000-0000-4000-8000-000000000001",
  input_hash: createHash("sha256").update(prompt).digest("hex"),
  prompt,
  policy: { sensitivity: "public", provider_policy: "cloud_allowed" },
  redactionApplied: false,
  maxBudgetUsd: 1,
  model: "deepseek-flash",
};
const receipt = (patch = {}) =>
  JSON.stringify({
    model: "deepseek-flash",
    choices: [{ finish_reason: "stop", message: { content: '{"answer":"ok"}' } }],
    usage: { prompt_tokens: 20, completion_tokens: 5 },
    ...patch,
  });
function provider(
  fetcher: (url: string, init: RequestInit) => Promise<Response>,
  timeoutMs = 1000,
) {
  return new DeepSeekProvider({
    apiKey: "synthetic-test-key",
    outputSchemas: { score: schema, curate: schema, synthesize: schema },
    fetch: fetcher,
    timeoutMs,
  });
}
describe("DeepSeek provider", () => {
  it("uses real provider identity, fenced dispatch, bounded JSON and unknown cost", async () => {
    let dispatched = false;
    const p = provider(async (url, init) => {
      expect(dispatched).toBe(true);
      expect(url).toBe("https://api.deepseek.com/chat/completions");
      expect(init.redirect).toBe("error");
      const body = JSON.parse(String(init.body));
      expect(body.model).toBe("deepseek-flash");
      // Pinned by the production egress relay's allowlist (ops/cloud/deepseek-egress.py).
      expect(body.max_tokens).toBe(8192);
      expect(body.tools).toBeUndefined();
      return new Response(receipt());
    });
    const result = await p.execute(request, {
      onDispatch() {
        dispatched = true;
      },
    });
    expect(result.envelope.status).toBe("succeeded");
    expect(result.envelope.provider).toBe("deepseek-api");
    expect(result.envelope.actual_models).toEqual(["deepseek-flash"]);
    expect(result.envelope.usage).toEqual({ input_tokens: 20, output_tokens: 5 });
    expect(result.envelope.cost_usd).toBeNull();
    expect(result.envelope.cost_basis).toBe("unknown");
    expect(result.rawReceipt).not.toBeNull();
    expect(JSON.stringify(result)).not.toContain("synthetic-test-key");
    expect(JSON.stringify(result)).not.toContain("rawReceipt");
  });
  it("blocks private policy without sending", async () => {
    let calls = 0;
    const p = provider(async () => {
      calls++;
      return new Response(receipt());
    });
    const result = await p.execute(
      { ...request, policy: { sensitivity: "restricted", provider_policy: "local_only" } },
      {
        onDispatch() {
          calls++;
        },
      },
    );
    expect(result.envelope.error_class).toBe("policy_denied");
    expect(calls).toBe(0);
  });
  it("rejects a mismatched input hash and unsupported model before dispatch", async () => {
    const p = provider(async () => {
      throw new Error("must not send");
    });
    const missingModel = { ...request };
    delete missingModel.model;
    for (const invalid of [
      { ...request, input_hash: "0".repeat(64) },
      { ...request, model: "claude-fable-5-1" },
      missingModel,
    ])
      await expect(
        p.execute(invalid, {
          onDispatch() {
            throw new Error("must not dispatch");
          },
        }),
      ).rejects.toThrow();
  });
  it("keeps failed fence undispatched", async () => {
    const result = await provider(async () => {
      throw new Error("must not send");
    }).execute(request, {
      onDispatch() {
        throw new Error("fence failed");
      },
    });
    expect(result.dispatched).toBe(false);
    expect(result.envelope.status).toBe("blocked");
  });
  it("does not retry auth, quota, server errors or unknown transport failures", async () => {
    for (const [status, error] of [
      [401, "auth_required"],
      [402, "quota_exceeded"],
      [429, "quota_exceeded"],
      [500, "unknown_outcome"],
    ] as const) {
      let calls = 0;
      const result = await provider(async () => {
        calls++;
        return new Response("{}", { status });
      }).execute(request, { onDispatch() {} });
      expect(result.envelope.error_class).toBe(error);
      expect(calls).toBe(1);
    }
    const result = await provider(async () => {
      throw new Error("request contains secret");
    }).execute(request, { onDispatch() {} });
    expect(result.envelope.status).toBe("outcome_unknown");
    expect(JSON.stringify(result)).not.toContain("secret");
  });
  it("fails malformed, truncated, model-mismatched and invalid-schema receipts", async () => {
    for (const raw of [
      "not-json",
      receipt({ model: "other" }),
      receipt({ choices: [{ finish_reason: "length", message: { content: '{"answer":"ok"}' } }] }),
      receipt({ choices: [{ finish_reason: "stop", message: { content: '{"extra":true}' } }] }),
    ]) {
      const result = await provider(async () => new Response(raw)).execute(request, {
        onDispatch() {},
      });
      expect(result.envelope.status).not.toBe("succeeded");
      expect(result.envelope.output).toBeNull();
      expect(result.rawReceipt).not.toBeNull();
    }
  });
  it("drops model notes the schema does not declare, keeping declared values and the raw receipt", async () => {
    const result = await provider(
      async () =>
        new Response(
          receipt({
            choices: [
              {
                finish_reason: "stop",
                message: { content: '{"answer":"ok","provider_note":"n"}' },
              },
            ],
          }),
        ),
    ).execute(request, { onDispatch() {} });
    expect(result.envelope.status).toBe("succeeded");
    expect(result.envelope.output).toEqual({ answer: "ok" });
    expect(new TextDecoder().decode(result.rawReceipt as Uint8Array)).toContain("provider_note");
  });
  it("prunes closed nested objects and tuple items, but keeps composite subschemas strict", async () => {
    const closed = (props: Record<string, unknown>, required: string[]) => ({
      type: "object",
      additionalProperties: false,
      required,
      properties: props,
    });
    const nested = closed(
      {
        dimensions: {
          type: "array",
          minItems: 2,
          maxItems: 2,
          additionalItems: false,
          items: [
            closed({ id: { const: "a" }, value: { enum: [0, 1, 2, 3, null] } }, ["id", "value"]),
            closed({ id: { const: "b" }, value: { enum: [0, 1, 2, 3, null] } }, ["id", "value"]),
          ],
        },
        claims: {
          anyOf: [{ type: "array", items: closed({ quote: { type: "string" } }, ["quote"]) }],
        },
      },
      ["dimensions", "claims"],
    );
    const run = (output: unknown) =>
      new DeepSeekProvider({
        apiKey: "synthetic-test-key",
        outputSchemas: { score: nested, curate: nested, synthesize: nested },
        fetch: async () =>
          new Response(
            receipt({
              choices: [{ finish_reason: "stop", message: { content: JSON.stringify(output) } }],
            }),
          ),
        timeoutMs: 1000,
      }).execute(request, { onDispatch() {} });
    const ok = await run({
      dimensions: [
        { id: "a", value: 2, value_note: "x" },
        { id: "b", value: null },
      ],
      claims: [{ quote: "q" }],
    });
    expect(ok.envelope.status).toBe("succeeded");
    expect(ok.envelope.output).toEqual({
      dimensions: [
        { id: "a", value: 2 },
        { id: "b", value: null },
      ],
      claims: [{ quote: "q" }],
    });
    const strict = await run({
      dimensions: [
        { id: "a", value: 2 },
        { id: "b", value: 1 },
      ],
      claims: [{ quote: "q", quote_note: "x" }],
    });
    expect(strict.envelope.status).not.toBe("succeeded");
  });
  it("derives the curator filename from a well-formed content hash instead of trusting a copied hash", async () => {
    const hash = "a".repeat(64);
    const withSource = {
      type: "object",
      additionalProperties: false,
      required: ["source"],
      properties: {
        source: {
          type: "object",
          additionalProperties: false,
          required: ["content_hash", "filename"],
          properties: {
            content_hash: { type: "string", pattern: "^[0-9a-f]{64}$" },
            filename: { type: "string" },
          },
        },
      },
    };
    const run = (source: unknown) =>
      new DeepSeekProvider({
        apiKey: "synthetic-test-key",
        outputSchemas: { score: withSource, curate: withSource, synthesize: withSource },
        fetch: async () =>
          new Response(
            receipt({
              choices: [
                { finish_reason: "stop", message: { content: JSON.stringify({ source }) } },
              ],
            }),
          ),
        timeoutMs: 1000,
      }).execute({ ...request, operation: "curate" }, { onDispatch() {} });
    const fixed = await run({ content_hash: hash, filename: `${"a".repeat(80)}.md` });
    expect(fixed.envelope.output).toEqual({
      source: { content_hash: hash, filename: `${hash}.md` },
    });
    const unfixable = await run({ content_hash: "not-a-hash", filename: "x.md" });
    expect(unfixable.envelope.status).not.toBe("succeeded");
  });
  it("records usage of a truncated response so the budget charges what it cost", async () => {
    const result = await provider(
      async () =>
        new Response(
          receipt({
            choices: [{ finish_reason: "length", message: { content: '{"answer":"o' } }],
            usage: { prompt_tokens: 67448, completion_tokens: 8193, prompt_cache_hit_tokens: 64 },
          }),
        ),
    ).execute(request, { onDispatch() {} });
    expect(result.envelope.status).toBe("failed");
    expect(result.envelope.error_class).toBe("invalid_schema");
    expect(result.envelope.output).toBeNull();
    expect(result.envelope.actual_models).toEqual(["deepseek-flash"]);
    expect(result.envelope.usage).toEqual({
      input_tokens: 67448,
      output_tokens: 8193,
      cache_read_input_tokens: 64,
    });
  });
  it("records no usage for a response from another model or with malformed usage", async () => {
    for (const raw of [
      receipt({ model: "other" }),
      receipt({
        choices: [{ finish_reason: "length", message: { content: "{" } }],
        usage: { prompt_tokens: -1, completion_tokens: 5 },
      }),
    ]) {
      const result = await provider(async () => new Response(raw)).execute(request, {
        onDispatch() {},
      });
      expect(result.envelope.status).not.toBe("succeeded");
      expect(result.envelope.usage).toBeNull();
    }
  });
  it("bounds response bytes", async () => {
    const result = await provider(
      async () => new Response("x".repeat(2 * 1024 * 1024 + 1)),
    ).execute(request, { onDispatch() {} });
    expect(result.envelope.status).toBe("outcome_unknown");
  });
  it("aborts timeout and never treats it as a safe automatic retry", async () => {
    let aborted = false;
    const p = provider(
      async (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
      10,
    );
    const result = await p.execute(request, { onDispatch() {} });
    expect(result.envelope.status).toBe("outcome_unknown");
    expect(result.envelope.error_class).toBe("timeout");
    expect(aborted).toBe(true);
  });
});
