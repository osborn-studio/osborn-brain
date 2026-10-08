import { createHash } from "node:crypto";
import type { AnySchema, ValidateFunction } from "ajv";
import { BRAIN_MODELS } from "../cloud-machine/models.ts";
import { evaluateProviderCall } from "../security/provider-policy.ts";
import {
  normalizeProviderOutput,
  type PipelineProvider,
  PROVIDER_DEFAULTS,
  type ProviderEnvelope,
  ProviderError,
  type ProviderErrorClass,
  type ProviderExecution,
  type ProviderExecutionHooks,
  type ProviderOperation,
  type ProviderRequest,
  requestValidator,
  strictOutputValidator,
  validateProviderEnvelope,
} from "./provider.ts";

export const DEEPSEEK_MODEL = "deepseek-flash";
interface Options {
  apiKey: string;
  outputSchemas: Readonly<Record<ProviderOperation, AnySchema>>;
  timeoutMs?: number;
  /** Trusted transport seam for tests; never configurable over HTTP. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** One request, no redirects, tools or automatic retries. Money cost remains unknown. */
export class DeepSeekProvider implements PipelineProvider {
  readonly #key: string;
  readonly #fetch: NonNullable<Options["fetch"]>;
  readonly #timeout: number;
  readonly #schemas: Options["outputSchemas"];
  readonly #validators: Record<ProviderOperation, ValidateFunction>;
  #busy = false;
  constructor(options: Options) {
    if (typeof options.apiKey !== "string" || !/^[\x21-\x7e]{12,1024}$/.test(options.apiKey))
      throw new ProviderError("dependency_unavailable", "Invalid provider credential.");
    this.#timeout = options.timeoutMs ?? PROVIDER_DEFAULTS.timeoutMs;
    if (
      !Number.isSafeInteger(this.#timeout) ||
      this.#timeout < 1 ||
      this.#timeout > PROVIDER_DEFAULTS.timeoutMs
    )
      throw new ProviderError("invalid_schema", "Invalid provider timeout.");
    this.#key = options.apiKey;
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.#schemas = options.outputSchemas;
    this.#validators = {
      score: strictOutputValidator(this.#schemas.score),
      curate: strictOutputValidator(this.#schemas.curate),
      synthesize: strictOutputValidator(this.#schemas.synthesize),
    };
  }

  async execute(input: ProviderRequest, hooks: ProviderExecutionHooks): Promise<ProviderExecution> {
    const model = input.model;
    if (
      !requestValidator(input) ||
      input.input_hash !== hash(input.prompt) ||
      input.maxBudgetUsd > PROVIDER_DEFAULTS.maxBudgetUsd ||
      typeof model !== "string" ||
      !(BRAIN_MODELS as readonly string[]).includes(model) ||
      typeof hooks?.onDispatch !== "function"
    )
      throw new ProviderError("invalid_schema", "Invalid provider request.");
    if (this.#busy) throw new ProviderError("dependency_unavailable", "Provider adapter is busy.");
    const request = structuredClone(input);
    let dispatched = false;
    let raw: Uint8Array | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const controller = new AbortController();
    let envelope: ProviderEnvelope = {
      schema_version: 1,
      operation: request.operation,
      run_id: request.run_id,
      trace_id: request.trace_id,
      input_hash: request.input_hash,
      provider: "deepseek-api",
      requested_model: model,
      actual_models: ["unknown"],
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      status: "blocked",
      output: null,
      usage: null,
      cost_usd: null,
      cost_basis: "unknown",
      error_class: "dependency_unavailable",
      raw_receipt_hash: null,
    };
    const finish = (
      status: ProviderEnvelope["status"],
      error: ProviderErrorClass | null,
      output: Record<string, unknown> | null = null,
    ): ProviderExecution => {
      envelope = validateProviderEnvelope(
        {
          ...envelope,
          status,
          error_class: error,
          output,
          finished_at: new Date(
            Math.max(Date.now(), Date.parse(envelope.started_at)),
          ).toISOString(),
        },
        this.#schemas[request.operation],
      );
      return Object.defineProperty({ envelope, dispatched }, "rawReceipt", {
        value: raw,
        enumerable: false,
      }) as ProviderExecution;
    };
    this.#busy = true;
    try {
      const policy = evaluateProviderCall({
        policy: request.policy,
        target: "cloud",
        purpose: request.operation,
        providerAvailable: true,
        redactionApplied: request.redactionApplied,
        modelId: model,
        inputObjectIds: [request.canonical_id],
        traceId: request.trace_id,
      });
      if (policy.decision !== "allow") return finish("blocked", "policy_denied");
      if (Buffer.byteLength(request.prompt) > PROVIDER_DEFAULTS.inputMaxBytes)
        return finish("blocked", "input_too_large");
      const body = JSON.stringify({
        model,
        messages: [{ role: "user", content: request.prompt }],
        response_format: { type: "json_object" },
        thinking: { type: "disabled" },
        max_tokens: 8192,
        stream: false,
      });
      // Persist the caller's durable fence before any request can leave this process.
      if (hooks.onDispatch() !== undefined) throw new Error("Invalid dispatch fence");
      dispatched = true;
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.#timeout);
      const response = await this.#fetch("https://api.deepseek.com/chat/completions", {
        method: "POST",
        redirect: "error",
        signal: controller.signal,
        headers: { Authorization: `Bearer ${this.#key}`, "Content-Type": "application/json" },
        body,
      });
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Missing response");
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.byteLength;
          if (length > PROVIDER_DEFAULTS.stdoutMaxBytes) {
            controller.abort();
            throw new Error("Response limit");
          }
          chunks.push(chunk.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      raw = Buffer.concat(chunks, length);
      envelope = { ...envelope, raw_receipt_hash: hash(raw) };
      if ([401, 403].includes(response.status)) return finish("failed", "auth_required");
      if ([402, 429].includes(response.status)) return finish("failed", "quota_exceeded");
      if (!response.ok) return finish("outcome_unknown", "unknown_outcome");
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
      } catch {
        return finish("failed", "invalid_json");
      }
      if (
        !object(parsed) ||
        parsed.model !== model ||
        !Array.isArray(parsed.choices) ||
        parsed.choices.length !== 1
      )
        return finish("failed", "invalid_schema");
      // Record the model's reported usage before judging the choice, so a response cut off at
      // max_tokens (still a failure) is charged what it cost instead of the full reservation.
      const usage: Record<string, number> = {};
      if (parsed.usage !== undefined) {
        if (!object(parsed.usage)) return finish("failed", "invalid_schema");
        for (const [upstream, local] of [
          ["prompt_tokens", "input_tokens"],
          ["completion_tokens", "output_tokens"],
          ["prompt_cache_hit_tokens", "cache_read_input_tokens"],
        ] as const) {
          const value = parsed.usage[upstream];
          if (value === undefined) continue;
          if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
            return finish("failed", "invalid_schema");
          usage[local] = value;
        }
      }
      envelope = {
        ...envelope,
        actual_models: [parsed.model],
        usage: Object.keys(usage).length ? usage : null,
      };
      const choice = parsed.choices[0];
      if (
        !object(choice) ||
        choice.finish_reason !== "stop" ||
        !object(choice.message) ||
        typeof choice.message.content !== "string" ||
        choice.message.tool_calls !== undefined
      )
        return finish("failed", "invalid_schema");
      let output: unknown;
      try {
        output = JSON.parse(choice.message.content);
      } catch {
        return finish("failed", "invalid_json");
      }
      output = normalizeProviderOutput(this.#schemas[request.operation], output);
      if (
        !object(output) ||
        !this.#validators[request.operation](output) ||
        choice.message.content.includes(this.#key) ||
        choice.message.content.includes(request.prompt)
      )
        return finish("failed", "invalid_schema");
      return finish("succeeded", null, output);
    } catch {
      return finish(
        dispatched ? "outcome_unknown" : "blocked",
        dispatched ? (timedOut ? "timeout" : "unknown_outcome") : "dependency_unavailable",
      );
    } finally {
      clearTimeout(timer);
      controller.abort();
      this.#busy = false;
    }
  }
}
