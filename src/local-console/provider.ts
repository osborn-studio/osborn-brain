import { spawn as spawnProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import Ajv, { type AnySchema, type ValidateFunction } from "ajv";
import envelopeSchema from "../../config/local-provider-result.schema.json" with { type: "json" };
import { type ContentPolicy, evaluateProviderCall } from "../security/provider-policy.ts";

export const PROVIDER_DEFAULTS = Object.freeze({
  model: "claude-fable-5-1",
  timeoutMs: 240_000,
  stdoutMaxBytes: 2 * 1024 * 1024,
  stderrMaxBytes: 64 * 1024,
  inputMaxBytes: 2 * 1024 * 1024,
  maxBudgetUsd: 1,
});
export type ProviderOperation = "score" | "curate" | "synthesize";
export type ProviderErrorClass =
  | "auth_required"
  | "quota_exceeded"
  | "policy_denied"
  | "input_too_large"
  | "timeout"
  | "invalid_json"
  | "invalid_schema"
  | "evidence_mismatch"
  | "source_changed"
  | "output_conflict"
  | "dependency_unavailable"
  | "unknown_outcome";
export interface ProviderRequest {
  readonly operation: ProviderOperation;
  readonly run_id: string;
  readonly trace_id: string;
  readonly canonical_id: string;
  readonly version_id: string;
  /** SHA-256 of the exact UTF-8 prompt bytes sent on stdin. */
  readonly input_hash: string;
  /** Caller assembles packet, question and pinned Skill/prompt versions. Never retained. */
  readonly prompt: string;
  readonly policy: ContentPolicy;
  readonly redactionApplied: boolean;
  readonly maxBudgetUsd: number;
  readonly model?: string;
}
export interface ProviderEnvelope {
  readonly schema_version: 1;
  readonly operation: ProviderOperation;
  readonly run_id: string;
  readonly trace_id: string;
  readonly input_hash: string;
  readonly provider: "claude-cli" | "deepseek-api";
  readonly requested_model: string;
  readonly actual_models: string[];
  readonly started_at: string;
  readonly finished_at: string;
  readonly status: "succeeded" | "failed" | "blocked" | "outcome_unknown";
  readonly output: Record<string, unknown> | null;
  readonly usage: Record<string, number> | null;
  readonly cost_usd: number | null;
  readonly cost_basis: "reported" | "unknown";
  readonly error_class: ProviderErrorClass | null;
  readonly raw_receipt_hash: string | null;
}
/** Trusted execution channel for the pipeline; never pass this object to a read model. */
export interface ProviderExecution {
  readonly envelope: ProviderEnvelope;
  readonly dispatched: boolean;
  readonly rawReceipt: Uint8Array | null;
}
export interface ProviderExecutionHooks {
  /** Synchronous durable fence, immediately before process creation. Throw to prevent spawn. */
  readonly onDispatch: () => void;
}
export interface PipelineProvider {
  execute(input: ProviderRequest, hooks: ProviderExecutionHooks): Promise<ProviderExecution>;
}
/** The only process boundary. Implementations must send stdin without invoking a shell. */
export interface ProviderSpawnSpec {
  readonly argv: string[];
  readonly stdin: string;
  readonly cwd: string;
}
export interface ProviderProcess {
  /** OS spawn evidence; omitted by existing injected transports that return only created children. */
  readonly dispatched?: boolean;
  readonly stdout: AsyncIterable<Uint8Array>;
  readonly stderr: AsyncIterable<Uint8Array>;
  /** Settles only after the child is reaped (including spawn failure). */
  readonly exited: Promise<number>;
  kill(): void;
}
export type SpawnProvider = (spec: ProviderSpawnSpec) => ProviderProcess;
export interface ClaudeCliProviderOptions {
  readonly cwd: string;
  readonly sourceRoots: readonly string[];
  readonly vaultRoots: readonly string[];
  readonly outputSchemas: Readonly<Record<ProviderOperation, AnySchema>>;
  readonly binary?: string;
  readonly spawn?: SpawnProvider;
  readonly timeoutMs?: number;
  /** Trusted configuration ceiling. Per-call values cannot exceed it. No ledger here. */
  readonly maxBudgetUsd?: number;
}
export class ProviderError extends Error {
  constructor(
    readonly code: ProviderErrorClass,
    message: string,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}
const ajv = new Ajv({ strict: true, allErrors: true });
const validateEnvelope = ajv.compile<ProviderEnvelope>(envelopeSchema);
const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const tokenKeys = [
  "input_tokens",
  "output_tokens",
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
] as const;
export const requestValidator = ajv.compile({
  type: "object",
  additionalProperties: false,
  required: [
    "operation",
    "run_id",
    "trace_id",
    "canonical_id",
    "version_id",
    "input_hash",
    "prompt",
    "policy",
    "redactionApplied",
    "maxBudgetUsd",
  ],
  properties: {
    operation: envelopeSchema.properties.operation,
    run_id: envelopeSchema.properties.run_id,
    trace_id: envelopeSchema.properties.trace_id,
    input_hash: envelopeSchema.properties.input_hash,
    canonical_id: { type: "string", pattern: "^cnt_[0-9A-HJKMNP-TV-Z]{26}$" },
    version_id: {
      type: "string",
      pattern: "^ver_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    },
    prompt: { type: "string", minLength: 1 },
    // Policy validation belongs to the existing fail-closed policy evaluator.
    policy: {},
    redactionApplied: { type: "boolean" },
    maxBudgetUsd: { type: "number", exclusiveMinimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    model: envelopeSchema.properties.requested_model,
  },
});
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function hash(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}
function invalidSchema(): never {
  throw new ProviderError("invalid_schema", "Invalid provider result.");
}

/** Require closed objects throughout the requested schema, including nested definitions. */
/**
 * Model outputs occasionally add explanatory keys the output schema does not declare (seen in
 * production: a top-level `provider_note` or `evidence_gaps`, a dimension's `value_note`). Drop
 * only such keys, and only where the schema closes an object with `additionalProperties: false`
 * and lists its properties (recursing through declared properties and array/tuple items).
 * Declared values are never altered; a subschema without its own closed property list (such as
 * the claims' anyOf) is left untouched and stays fully strict. The raw provider receipt keeps the original bytes.
 *
 * A curator-style `source` with a well-formed `content_hash` also gets `filename` derived as
 * `<content_hash>.md`: artifacts require exactly that, so trusting the model to re-type a
 * 64-character hash adds failure without adding binding (`content_hash` itself stays checked).
 */
export function normalizeProviderOutput(schema: AnySchema, value: unknown): unknown {
  const pruned = prune(schema, value);
  const source = object(pruned) ? pruned.source : undefined;
  const sourceSchema =
    object(schema) && object(schema.properties) ? schema.properties.source : undefined;
  if (
    object(source) &&
    object(sourceSchema) &&
    object(sourceSchema.properties) &&
    Object.hasOwn(sourceSchema.properties, "filename") &&
    Object.hasOwn(sourceSchema.properties, "content_hash") &&
    typeof source.content_hash === "string" &&
    /^[0-9a-f]{64}$/.test(source.content_hash)
  )
    return {
      ...(pruned as Record<string, unknown>),
      source: { ...source, filename: `${source.content_hash}.md` },
    };
  return pruned;
}
function prune(schema: unknown, value: unknown): unknown {
  if (!object(schema)) return value;
  if (Array.isArray(value)) {
    const items = schema.items;
    if (Array.isArray(items))
      return value.map((item, i) => (i < items.length ? prune(items[i], item) : item));
    return object(items) ? value.map((item) => prune(items, item)) : value;
  }
  // A key outside a closed object's own property list is invalid whatever composite constraints
  // (anyOf/oneOf/not) the object also carries, so dropping it cannot make invalid data valid.
  // A composite schema without its own closed property list (e.g. the claims) is left untouched.
  if (!object(value) || schema.additionalProperties !== false || !object(schema.properties))
    return value;
  const properties = schema.properties;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => Object.hasOwn(properties, key))
      .map(([key, item]) => [key, prune(properties[key], item)]),
  );
}

export function strictOutputValidator(
  schema: AnySchema,
): ValidateFunction<Record<string, unknown>> {
  function check(value: unknown, refinement = false): void {
    if (value === true) invalidSchema();
    if (!object(value)) return;
    if (
      value.$ref !== undefined &&
      (typeof value.$ref !== "string" || !value.$ref.startsWith("#/"))
    )
      invalidSchema();
    if (
      value.type === undefined &&
      value.$ref === undefined &&
      value.enum === undefined &&
      value.const === undefined &&
      value.anyOf === undefined &&
      value.oneOf === undefined &&
      value.allOf === undefined &&
      !(
        refinement &&
        (value.properties !== undefined ||
          value.required !== undefined ||
          value.if !== undefined ||
          value.not !== undefined)
      )
    )
      invalidSchema();
    if (value.type === "array" && value.items === undefined && value.maxItems !== 0)
      invalidSchema();
    const types = Array.isArray(value.type) ? value.type : [value.type];
    // Applicators refine the same instance; property/item/definition schemas start a new
    // validation boundary and must not inherit permission for untyped object refinements.
    if (
      value.type === undefined &&
      !refinement &&
      (value.properties !== undefined || value.required !== undefined)
    )
      invalidSchema();
    if (types.includes("object") && value.additionalProperties !== false) invalidSchema();
    if (
      value.properties !== undefined &&
      value.additionalProperties !== undefined &&
      value.additionalProperties !== false
    )
      invalidSchema();
    for (const key of ["properties", "definitions", "$defs", "patternProperties"])
      if (object(value[key])) for (const child of Object.values(value[key])) check(child);
    if (Array.isArray(value.items)) for (const child of value.items) check(child);
    else check(value.items);
    for (const key of ["allOf", "anyOf", "oneOf", "if", "then", "else", "not"])
      if (Array.isArray(value[key])) for (const child of value[key]) check(child, true);
      else check(value[key], true);
  }
  try {
    if (!object(schema) || schema.type !== "object" || schema.additionalProperties !== false)
      invalidSchema();
    check(schema);
    return ajv.compile<Record<string, unknown>>(schema);
  } catch {
    return invalidSchema();
  }
}
function checkedEnvelope(value: unknown, outputValidator: ValidateFunction): ProviderEnvelope {
  if (!validateEnvelope(value)) invalidSchema();
  if (
    [value.started_at, value.finished_at].some(
      (time) => !Number.isFinite(Date.parse(time)) || new Date(time).toISOString() !== time,
    ) ||
    value.finished_at < value.started_at
  )
    invalidSchema();
  if (value.status === "succeeded" && !outputValidator(value.output)) invalidSchema();
  return value;
}
export function validateProviderEnvelope(
  value: unknown,
  outputSchema: AnySchema,
): ProviderEnvelope {
  return checkedEnvelope(value, strictOutputValidator(outputSchema));
}
function overlaps(a: string, b: string): boolean {
  const within = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return (
      relative === "" ||
      (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
    );
  };
  return within(a, b) || within(b, a);
}
function absolute(value: unknown): value is string {
  return typeof value === "string" && path.isAbsolute(value) && !value.includes("\0");
}

export class ClaudeCliProvider implements PipelineProvider {
  readonly #cwd: string;
  readonly #roots: string[];
  readonly #binary: string;
  readonly #spawn: SpawnProvider;
  readonly #timeoutMs: number;
  readonly #maxBudgetUsd: number;
  readonly #outputs: Record<ProviderOperation, ValidateFunction>;
  #busy = false;

  constructor(options: ClaudeCliProviderOptions) {
    if (
      !absolute(options.cwd) ||
      !Array.isArray(options.sourceRoots) ||
      !Array.isArray(options.vaultRoots) ||
      [...options.sourceRoots, ...options.vaultRoots].some(
        (root) => !absolute(root) || overlaps(root, options.cwd),
      )
    )
      throw new ProviderError("dependency_unavailable", "Invalid controlled provider directory.");
    this.#cwd = options.cwd;
    this.#roots = [...options.sourceRoots, ...options.vaultRoots];
    this.#binary = options.binary ?? "claude";
    if (this.#binary !== "claude" && !absolute(this.#binary))
      throw new ProviderError("dependency_unavailable", "Invalid provider binary.");
    this.#spawn = options.spawn ?? spawnClaudeProcess;
    this.#timeoutMs = options.timeoutMs ?? PROVIDER_DEFAULTS.timeoutMs;
    this.#maxBudgetUsd = options.maxBudgetUsd ?? PROVIDER_DEFAULTS.maxBudgetUsd;
    if (
      !Number.isSafeInteger(this.#timeoutMs) ||
      this.#timeoutMs <= 0 ||
      this.#timeoutMs > 240_000 ||
      !Number.isFinite(this.#maxBudgetUsd) ||
      this.#maxBudgetUsd <= 0 ||
      this.#maxBudgetUsd > Number.MAX_SAFE_INTEGER
    )
      throw new ProviderError("invalid_schema", "Invalid provider limits.");
    this.#outputs = {
      score: strictOutputValidator(options.outputSchemas.score),
      curate: strictOutputValidator(options.outputSchemas.curate),
      synthesize: strictOutputValidator(options.outputSchemas.synthesize),
    };
  }

  /** Reject overlapping calls; no internal queue, retries, persistence or budget settlement. */
  async call(input: ProviderRequest): Promise<ProviderEnvelope> {
    return (await this.execute(input, { onDispatch() {} })).envelope;
  }

  async execute(input: ProviderRequest, hooks: ProviderExecutionHooks): Promise<ProviderExecution> {
    if (typeof hooks?.onDispatch !== "function")
      throw new ProviderError("invalid_schema", "Invalid dispatch hook.");
    const capture = { dispatched: false, rawReceipt: null as Buffer | null };
    const envelope = await this.#call(input, hooks.onDispatch, capture);
    // Receipt bytes are intentionally absent from JSON/log serialization.
    return Object.defineProperty({ envelope, dispatched: capture.dispatched }, "rawReceipt", {
      value: capture.rawReceipt,
      enumerable: false,
    }) as ProviderExecution;
  }

  async #call(
    input: ProviderRequest,
    onDispatch: () => void,
    capture: { dispatched: boolean; rawReceipt: Buffer | null },
  ): Promise<ProviderEnvelope> {
    if (
      !requestValidator(input) ||
      input.maxBudgetUsd > this.#maxBudgetUsd ||
      hash(input.prompt) !== input.input_hash
    )
      throw new ProviderError("invalid_schema", "Invalid provider request.");
    if (this.#busy) throw new ProviderError("dependency_unavailable", "Provider adapter is busy.");
    this.#busy = true;
    // Capture immutable request metadata before any await; caller mutation cannot change policy/argv.
    const request = { ...input, policy: object(input.policy) ? { ...input.policy } : input.policy };
    const model = request.model ?? PROVIDER_DEFAULTS.model;
    let envelope: ProviderEnvelope = {
      schema_version: 1,
      operation: request.operation,
      run_id: request.run_id,
      trace_id: request.trace_id,
      input_hash: request.input_hash,
      provider: "claude-cli",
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
    let child: ProviderProcess | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let complete = false;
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
      if (policy.decision !== "allow") return this.#finish(envelope, "blocked", "policy_denied");
      if (Buffer.byteLength(request.prompt, "utf8") > PROVIDER_DEFAULTS.inputMaxBytes)
        return this.#finish(envelope, "blocked", "input_too_large");
      const cwd = await this.#controlledCwd();
      const spec: ProviderSpawnSpec = {
        argv: [
          this.#binary,
          "-p",
          "--model",
          model,
          "--output-format",
          "json",
          "--disable-slash-commands",
          "--tools",
          "",
          "--safe-mode",
          "--no-session-persistence",
          "--permission-prompts",
          "none",
          "--strict-mcp-config",
          "--max-budget-usd",
          String(request.maxBudgetUsd),
        ],
        stdin: request.prompt,
        cwd,
      };
      const hookResult = onDispatch();
      if (hookResult !== undefined)
        throw new ProviderError("dependency_unavailable", "Dispatch hook must be synchronous.");
      child = this.#spawn(spec);
      capture.dispatched = child.dispatched ?? true;
      const [stdout, stderr, exitCode] = await Promise.race([
        Promise.all([
          readBounded(child.stdout, PROVIDER_DEFAULTS.stdoutMaxBytes),
          readBounded(child.stderr, PROVIDER_DEFAULTS.stderrMaxBytes),
          child.exited,
        ]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new ProviderError("timeout", "Provider timed out.")),
            this.#timeoutMs,
          );
        }),
      ]);
      complete = true;
      capture.rawReceipt = Buffer.from(stdout);
      envelope = { ...envelope, raw_receipt_hash: hash(stdout) };
      return this.#parse(envelope, stdout, stderr, exitCode, request.prompt);
    } catch (error) {
      if (child && !complete) {
        try {
          child.kill();
        } catch {
          /* Never expose process errors, paths or prompt text. */
        }
        // A timed-out child may still be alive. Retain the slot until reaped, even after returning.
        void child.exited.then(
          () => {
            this.#busy = false;
          },
          () => {
            this.#busy = false;
          },
        );
      }
      const code =
        error instanceof ProviderError
          ? error.code
          : child
            ? "unknown_outcome"
            : "dependency_unavailable";
      return this.#finish(
        envelope,
        !child || !capture.dispatched
          ? "blocked"
          : code === "timeout" || code === "unknown_outcome"
            ? "outcome_unknown"
            : "failed",
        code,
      );
    } finally {
      clearTimeout(timer);
      if (!child || complete) this.#busy = false;
    }
  }

  async #controlledCwd(): Promise<string> {
    try {
      const cwd = await realpath(this.#cwd);
      const info = await lstat(this.#cwd);
      if (
        !info.isDirectory() ||
        info.isSymbolicLink() ||
        (info.mode & 0o077) !== 0 ||
        (process.getuid && info.uid !== process.getuid()) ||
        (await readdir(cwd)).length !== 0
      )
        throw new Error();
      // Resolve aliases in configured roots as well as cwd. Missing source volumes fail closed.
      const roots = await Promise.all(this.#roots.map((root) => realpath(root)));
      if (roots.some((root) => overlaps(root, cwd))) throw new Error();
      return cwd;
    } catch {
      throw new ProviderError(
        "dependency_unavailable",
        "Controlled provider directory unavailable.",
      );
    }
  }

  #finish(
    envelope: ProviderEnvelope,
    status: ProviderEnvelope["status"],
    error: ProviderErrorClass | null,
    output: Record<string, unknown> | null = null,
  ): ProviderEnvelope {
    return checkedEnvelope(
      {
        ...envelope,
        finished_at: new Date(Math.max(Date.now(), Date.parse(envelope.started_at))).toISOString(),
        status,
        error_class: error,
        output,
      },
      this.#outputs[envelope.operation],
    );
  }

  #parse(
    base: ProviderEnvelope,
    stdout: Buffer,
    stderr: Buffer,
    exitCode: number,
    prompt: string,
  ): ProviderEnvelope {
    let outer: unknown;
    try {
      outer = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stdout));
    } catch {
      const error = exitCode !== 0 ? exitError(stderr.toString("utf8")) : null;
      return this.#finish(
        base,
        error ? "failed" : exitCode !== 0 ? "outcome_unknown" : "failed",
        error ?? (exitCode !== 0 ? "unknown_outcome" : "invalid_json"),
      );
    }
    if (
      !object(outer) ||
      outer.type !== "result" ||
      typeof outer.is_error !== "boolean" ||
      typeof outer.subtype !== "string"
    )
      return this.#finish(base, "failed", "invalid_schema");
    let envelope: ProviderEnvelope;
    try {
      envelope = { ...base, ...receiptMetadata(outer) };
    } catch {
      return this.#finish(base, "failed", "invalid_schema");
    }
    if (exitCode !== 0 || outer.is_error || outer.subtype !== "success") {
      const diagnostic = [
        outer.is_error && typeof outer.result === "string" ? outer.result : "",
        Array.isArray(outer.errors)
          ? outer.errors.filter((item) => typeof item === "string").join("\n")
          : "",
        stderr.toString("utf8"),
      ].join("\n");
      const code =
        exitError(diagnostic) ??
        (outer.subtype === "error_max_budget_usd" ? "quota_exceeded" : "unknown_outcome");
      return this.#finish(
        envelope,
        code === "unknown_outcome" ? "outcome_unknown" : "failed",
        code,
      );
    }
    if (typeof outer.result !== "string") return this.#finish(envelope, "failed", "invalid_schema");
    let output: unknown;
    try {
      output = JSON.parse(outer.result);
    } catch {
      return this.#finish(envelope, "failed", "invalid_json");
    }
    if (!object(output) || !this.#outputs[base.operation](output) || containsPrompt(output, prompt))
      return this.#finish(envelope, "failed", "invalid_schema");
    return this.#finish(envelope, "succeeded", null, output);
  }
}
function containsPrompt(value: unknown, prompt: string): boolean {
  if (typeof value === "string") return value.includes(prompt);
  if (Array.isArray(value)) return value.some((item) => containsPrompt(item, prompt));
  return (
    object(value) &&
    Object.entries(value).some(
      ([key, item]) => key.includes(prompt) || containsPrompt(item, prompt),
    )
  );
}
function receiptMetadata(
  outer: Record<string, unknown>,
): Pick<ProviderEnvelope, "actual_models" | "usage" | "cost_usd" | "cost_basis"> {
  let actual_models = ["unknown"];
  if (outer.modelUsage !== undefined) {
    if (!object(outer.modelUsage)) invalidSchema();
    const keys = Object.keys(outer.modelUsage);
    if (
      keys.length > 100 ||
      keys.some(
        (key) =>
          !modelPattern.test(key) || !object((outer.modelUsage as Record<string, unknown>)[key]),
      )
    )
      invalidSchema();
    if (keys.length) actual_models = keys;
  }
  const usage: Record<string, number> = {};
  if (outer.usage !== undefined) {
    if (!object(outer.usage)) invalidSchema();
    for (const key of tokenKeys) {
      const value = outer.usage[key];
      if (value !== undefined) {
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalidSchema();
        usage[key] = value;
      }
    }
  }
  const cost = outer.total_cost_usd;
  if (
    cost !== undefined &&
    (typeof cost !== "number" ||
      !Number.isFinite(cost) ||
      cost < 0 ||
      cost > Number.MAX_SAFE_INTEGER)
  )
    invalidSchema();
  return {
    actual_models,
    usage: Object.keys(usage).length ? usage : null,
    cost_usd: cost === undefined ? null : (cost as number),
    cost_basis: cost === undefined ? "unknown" : "reported",
  };
}
function exitError(diagnostic: string): "auth_required" | "quota_exceeded" | null {
  if (
    /not logged in|authentication[_ ](?:required|failed|error)|invalid (?:api[ -]?key|authentication)|please (?:run \/login|log in)|login required|oauth token (?:expired|invalid)/i.test(
      diagnostic,
    )
  )
    return "auth_required";
  if (
    /quota[_ ]exceeded|rate[_ -]?limit|usage limit|credit balance|insufficient credits|budget[_ ]exceeded|spending limit/i.test(
      diagnostic,
    )
  )
    return "quota_exceeded";
  return null;
}
async function readBounded(stream: AsyncIterable<Uint8Array>, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.byteLength;
    if (length > limit)
      throw new ProviderError("unknown_outcome", "Provider output limit exceeded.");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, length);
}
/** Real transport; unit tests inject SpawnProvider and never execute this with Claude. */
export const spawnClaudeProcess: SpawnProvider = ({ argv, stdin, cwd }) => {
  const binary = argv[0];
  if (!binary) throw new ProviderError("dependency_unavailable", "Provider binary unavailable.");
  const child = spawnProcess(binary, argv.slice(1), {
    cwd,
    shell: false,
    // A dedicated POSIX process group lets cancellation stop inherited CLI workers.
    // This is lifecycle containment, not a sandbox for a malicious/detaching executable.
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });
  let failed = false;
  let terminationSent = false;
  let closed = false;
  const stopGroup = () => {
    if (terminationSent || closed || child.pid === undefined) return;
    terminationSent = true;
    try {
      if (process.platform === "win32") child.kill("SIGKILL");
      else process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") failed = true;
    }
  };
  const groupGone = async () => {
    if (process.platform === "win32" || child.pid === undefined) return;
    for (;;) {
      try {
        process.kill(-child.pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
        failed = true;
      }
      // Keep the provider slot and runtime drain fence until the owned group is gone.
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  child.once("exit", stopGroup);
  child.stdin.on("error", () => {
    failed = true;
  });
  const exited = new Promise<number>((resolve, reject) => {
    child.once("error", () => {
      failed = true;
    });
    child.once("close", async (code) => {
      stopGroup();
      await groupGone();
      closed = true;
      if (child.pid === undefined)
        reject(new ProviderError("dependency_unavailable", "Provider binary unavailable."));
      else if (failed) reject(new ProviderError("unknown_outcome", "Provider process failed."));
      else resolve(code ?? -1);
    });
  });
  child.stdin.end(Buffer.from(stdin, "utf8"));
  return {
    dispatched: child.pid !== undefined,
    stdout: child.stdout,
    stderr: child.stderr,
    exited,
    kill() {
      stopGroup();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    },
  };
};
