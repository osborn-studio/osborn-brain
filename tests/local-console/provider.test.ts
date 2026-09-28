import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv, { type AnySchema } from "ajv";
import envelopeSchema from "../../config/local-provider-result.schema.json" with { type: "json" };
import semanticSchema from "../../config/local-semantic-score.schema.json" with { type: "json" };
import {
  ClaudeCliProvider,
  normalizeProviderOutput,
  PROVIDER_DEFAULTS,
  type ProviderProcess,
  type ProviderRequest,
  type SpawnProvider,
  spawnClaudeProcess,
  strictOutputValidator,
  validateProviderEnvelope,
} from "../../src/local-console/provider.ts";

const roots: string[] = [];
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const outputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["answer"],
  properties: { answer: { type: "string", maxLength: 100 } },
};
const schemas = { score: outputSchema, curate: outputSchema, synthesize: outputSchema };
function requiredFixture<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing fixture value");
  return value;
}
function semanticOutput() {
  return {
    dimensions: [
      "relevance",
      "verifiability",
      "novelty",
      "freshness",
      "explanatory_depth",
      "actionability",
      "corroboration",
      "attention_return",
    ].map((id) => ({
      id,
      value: null,
      reason: "Synthetic fixture has no external verification",
      metadata_basis: "Synthetic partial source",
      scope: { kind: "metadata" },
    })),
    conclusion: "unknown",
  };
}
const prompt = "Synthetic packet only. $(touch /tmp/never-execute) `false`\nSECRET_FIXTURE";
const request = (patch: Partial<ProviderRequest> = {}): ProviderRequest => ({
  operation: "score",
  run_id: "run_fixture",
  trace_id: "trc_fixture",
  canonical_id: "cnt_01J00000000000000000000000",
  version_id: "ver_00000000-0000-4000-8000-000000000001",
  input_hash: hash(prompt),
  prompt,
  policy: { sensitivity: "public", provider_policy: "cloud_allowed" },
  redactionApplied: false,
  maxBudgetUsd: 1,
  ...patch,
});
function receipt(patch: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: JSON.stringify({ answer: "fixture answer" }),
    modelUsage: { "claude-fable-5-1": { inputTokens: 7 }, "claude-auxiliary": { inputTokens: 2 } },
    usage: { input_tokens: 9, output_tokens: 4 },
    total_cost_usd: 0.01,
    ...patch,
  });
}
function completed(raw = receipt(), code = 0, stderr = ""): ProviderProcess {
  return { stdout: chunks(raw), stderr: chunks(stderr), exited: Promise.resolve(code), kill() {} };
}
async function* chunks(value: string | Uint8Array) {
  yield typeof value === "string" ? Buffer.from(value) : value;
}
async function fixture(spawn: SpawnProvider = () => completed(), extra = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "brain-provider-")));
  roots.push(root);
  const cwd = join(root, "controlled");
  const source = join(root, "sources");
  const vault = join(root, "vault");
  await mkdir(cwd, { mode: 0o700 });
  await mkdir(source);
  await mkdir(vault);
  return {
    root,
    cwd,
    source,
    vault,
    provider: new ClaudeCliProvider({
      cwd,
      sourceRoots: [source],
      vaultRoots: [vault],
      binary: "/fixture/claude",
      outputSchemas: schemas,
      spawn,
      ...extra,
    }),
  };
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("provider output normalization against the real semantic schema", () => {
  it("drops a dimension's undeclared value_note (production 2026-09-28) but keeps scope strict", () => {
    const validate = strictOutputValidator(semanticSchema);
    const noisy = semanticOutput() as { dimensions: Record<string, unknown>[] };
    noisy.dimensions[1] = { ...noisy.dimensions[1], value_note: "note" };
    expect(validate(noisy)).toBe(false);
    const normalized = normalizeProviderOutput(semanticSchema, noisy);
    expect(validate(normalized)).toBe(true);
    expect(normalized).toEqual(semanticOutput());
    const scoped = semanticOutput() as { dimensions: { scope: Record<string, unknown> }[] };
    scoped.dimensions[0] = {
      ...scoped.dimensions[0],
      scope: { ...scoped.dimensions[0]?.scope, extra: true },
    } as never;
    expect(validate(normalizeProviderOutput(semanticSchema, scoped))).toBe(false);
  });
});

describe("T03 provider/semantic schema integration", () => {
  it.each(["score", "curate", "synthesize"] as const)(
    "accepts the full semantic schema and validates synthetic output for %s",
    async (operation) => {
      const output = semanticOutput();
      const raw = receipt({ result: JSON.stringify(output) });
      let calls = 0;
      const f = await fixture(
        () => {
          calls++;
          return completed(raw);
        },
        { outputSchemas: { ...schemas, [operation]: semanticSchema } },
      );
      expect(calls).toBe(0);
      const result = await f.provider.call(request({ operation }));
      expect(result).toMatchObject({
        operation,
        status: "succeeded",
        error_class: null,
        output,
        raw_receipt_hash: hash(raw),
      });
      expect(validateProviderEnvelope(result, semanticSchema)).toEqual(result);
      expect(calls).toBe(1);
    },
  );

  it("rejects invalid semantic output without retry and accepts an explicit corrected call", async () => {
    const valid = semanticOutput();
    // Exercise both typed conditional scope definitions with synthetic check references.
    for (const dimension of valid.dimensions) {
      if (["verifiability", "corroboration"].includes(dimension.id))
        Object.assign(dimension, {
          value: 2,
          scope: { kind: "external_check", check_id: "synthetic-check" },
        });
    }
    const missingCheck = structuredClone(valid);
    Object.assign(requiredFixture(missingCheck.dimensions[1]), { scope: { kind: "source" } });
    const extraScope = structuredClone(valid);
    Object.assign(requiredFixture(extraScope.dimensions[6]).scope, { extra: true });
    const missingBasis = semanticOutput();
    Reflect.deleteProperty(requiredFixture(missingBasis.dimensions[0]), "metadata_basis");
    const outputs = [missingCheck, extraScope, missingBasis, valid];
    let calls = 0;
    const f = await fixture(
      () => completed(receipt({ result: JSON.stringify(outputs[calls++]) })),
      { outputSchemas: { ...schemas, score: semanticSchema } },
    );
    for (let index = 0; index < outputs.length - 1; index++) {
      const result = await f.provider.call(request());
      expect(result).toMatchObject({
        status: "failed",
        error_class: "invalid_schema",
        output: null,
        raw_receipt_hash: hash(receipt({ result: JSON.stringify(outputs[index]) })),
      });
      expect(calls).toBe(index + 1);
      expect(() =>
        validateProviderEnvelope(
          { ...result, status: "succeeded", error_class: null, output: outputs[index] },
          semanticSchema,
        ),
      ).toThrow();
    }
    expect(await f.provider.call(request())).toMatchObject({
      status: "succeeded",
      error_class: null,
      output: valid,
    });
    expect(calls).toBe(4);
  });

  it("accepts required-only and property refinements under applicators while enforcing them", async () => {
    const refined = {
      ...outputSchema,
      allOf: [
        // Declare the property before required-only branches for Ajv's strictRequired check.
        { properties: { answer: { type: "string" } } },
        { required: ["answer"] },
        { anyOf: [{ properties: { answer: { const: "fixture answer" } } }] },
        { oneOf: [{ required: ["answer"] }] },
        {
          if: { required: ["answer"] },
          // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword.
          then: { required: ["answer"] },
          else: { not: { required: ["answer"] } },
        },
      ],
    };
    let output = { answer: "fixture answer" };
    const f = await fixture(() => completed(receipt({ result: JSON.stringify(output) })), {
      outputSchemas: { ...schemas, score: refined },
    });
    expect((await f.provider.call(request())).status).toBe("succeeded");
    output = { answer: "outside refinement" };
    expect((await f.provider.call(request())).error_class).toBe("invalid_schema");
  });

  it("rejects open objects, escaped refinement contexts and external refs before spawn", async () => {
    const untyped = { properties: { answer: { type: "string" } }, required: ["answer"] };
    const open = { type: "object", ...untyped };
    const nested = (answer: AnySchema) => ({ ...outputSchema, properties: { answer } });
    const invalid: AnySchema[] = [
      untyped,
      { ...untyped, additionalProperties: false },
      nested(untyped),
      nested({
        ...untyped,
        additionalProperties: false,
        allOf: [{ type: "object", additionalProperties: false }],
      }),
      nested({ required: ["answer"] }),
      nested(open),
      nested({ type: ["object", "null"] }),
      nested({ type: "array", items: untyped }),
      nested({ type: "array", items: [open], minItems: 1, maxItems: 1 }),
      { ...outputSchema, definitions: { untyped } },
      { ...outputSchema, $defs: { open } },
      { ...outputSchema, patternProperties: { "^x": open } },
      nested({ $ref: "https://example.invalid/schema.json" }),
      nested({ $ref: "other.json#/definitions/answer" }),
    ];
    for (const key of ["allOf", "anyOf", "oneOf", "if", "then", "else", "not"]) {
      const apply = (child: AnySchema) => ({
        ...outputSchema,
        [key]: ["allOf", "anyOf", "oneOf"].includes(key) ? [child] : child,
      });
      invalid.push(
        apply(open),
        apply({ ...open, additionalProperties: true }),
        apply({ ...untyped, additionalProperties: true }),
        apply({ properties: { answer: open } }),
        apply({ properties: { answer: untyped } }),
        apply({ properties: { answer: { type: "array", items: untyped } } }),
        apply({ $ref: "https://example.invalid/schema.json" }),
      );
    }
    for (const index of [1, 6]) {
      const schema = structuredClone(semanticSchema);
      const scope = schema.properties.dimensions.items[index]?.allOf?.[0]?.then.properties.scope;
      if (!scope) throw new Error("Missing conditional scope fixture");
      Reflect.deleteProperty(scope, "additionalProperties");
      invalid.push(schema);
    }
    let calls = 0;
    for (const score of invalid) {
      await expect(
        fixture(
          () => {
            calls++;
            return completed();
          },
          { outputSchemas: { ...schemas, score } },
        ),
      ).rejects.toMatchObject({
        code: "invalid_schema",
      });
      expect(calls).toBe(0);
    }
  });
});

describe("T03a tool-less provider contract", () => {
  it("sends exact argv, unchanged stdin and controlled cwd; records only outer receipt metadata", async () => {
    const calls: Parameters<SpawnProvider>[0][] = [];
    const raw = ` \n${receipt()}\n`;
    const f = await fixture((spec) => {
      calls.push(spec);
      return completed(raw);
    });
    const result = await f.provider.call(request());
    expect(calls).toEqual([
      {
        argv: [
          "/fixture/claude",
          "-p",
          "--model",
          "claude-fable-5-1",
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
          "1",
        ],
        stdin: prompt,
        cwd: f.cwd,
      },
    ]);
    expect(result).toMatchObject({
      schema_version: 1,
      operation: "score",
      status: "succeeded",
      provider: "claude-cli",
      requested_model: "claude-fable-5-1",
      actual_models: ["claude-fable-5-1", "claude-auxiliary"],
      output: { answer: "fixture answer" },
      raw_receipt_hash: hash(raw),
      usage: { input_tokens: 9, output_tokens: 4 },
      cost_usd: 0.01,
      cost_basis: "reported",
      error_class: null,
    });
    expect(validateProviderEnvelope(result, outputSchema)).toEqual(result);
    expect(JSON.stringify(result)).not.toContain("SECRET_FIXTURE");
  });

  it("preserves unknown cost and model identity without guessing requested model", async () => {
    const f = await fixture(() =>
      completed(receipt({ modelUsage: undefined, usage: undefined, total_cost_usd: undefined })),
    );
    expect(await f.provider.call(request())).toMatchObject({
      actual_models: ["unknown"],
      usage: null,
      cost_usd: null,
      cost_basis: "unknown",
    });
  });

  it("enforces every operation's cloud policy before spawn, including redaction", async () => {
    let calls = 0;
    const f = await fixture(() => {
      calls++;
      return completed();
    });
    for (const operation of ["score", "curate", "synthesize"] as const) {
      for (const policy of [
        { sensitivity: "public", provider_policy: "local_only" },
        { sensitivity: "restricted", provider_policy: "blocked" },
        { sensitivity: "sensitive", provider_policy: "cloud_redacted" },
      ] as const) {
        expect(await f.provider.call(request({ operation, policy }))).toMatchObject({
          status: "blocked",
          error_class: "policy_denied",
          raw_receipt_hash: null,
        });
      }
    }
    expect(calls).toBe(0);
    expect(
      (
        await f.provider.call(
          request({
            policy: { sensitivity: "sensitive", provider_policy: "cloud_redacted" },
            redactionApplied: true,
          }),
        )
      ).status,
    ).toBe("succeeded");
    expect(calls).toBe(1);
  });

  it.each([
    [
      "auth_required",
      1,
      receipt({
        is_error: true,
        subtype: "error",
        result: "Not logged in. Please run /login SECRET_FIXTURE",
      }),
    ],
    [
      "quota_exceeded",
      1,
      receipt({
        is_error: true,
        subtype: "error",
        result: "You have hit your usage limit SECRET_FIXTURE",
      }),
    ],
    ["invalid_json", 0, "not JSON SECRET_FIXTURE"],
    ["invalid_json", 0, receipt({ result: "{SECRET_FIXTURE" })],
    ["invalid_schema", 0, receipt({ result: "[]" })],
    [
      "invalid_schema",
      0,
      receipt({ result: JSON.stringify({ answer: "ok", extra: "SECRET_FIXTURE" }) }),
    ],
    ["invalid_schema", 0, receipt({ modelUsage: { "not a model ID": {} } })],
    ["invalid_schema", 0, receipt({ total_cost_usd: -1 })],
    ["unknown_outcome", 2, receipt()],
  ] as const)("classifies %s without exposing raw errors", async (errorClass, code, raw) => {
    const f = await fixture(() => completed(raw, code));
    const result = await f.provider.call(request());
    expect(result.error_class).toBe(errorClass);
    expect(result.output).toBeNull();
    expect(result.raw_receipt_hash).toBe(hash(raw));
    expect(JSON.stringify(result)).not.toContain("SECRET_FIXTURE");
  });

  it("does not trust result fields as model receipts or exit classifiers", async () => {
    const f = await fixture(() =>
      completed(
        receipt({
          modelUsage: {},
          result: JSON.stringify({ answer: "Not logged in; quota exceeded" }),
        }),
      ),
    );
    expect(await f.provider.call(request())).toMatchObject({
      status: "succeeded",
      actual_models: ["unknown"],
    });
  });

  it("rejects concurrent calls, keeps the slot until the process exits, and permits explicit recovery", async () => {
    let finish!: (code: number) => void;
    let started!: () => void;
    const spawned = new Promise<void>((resolve) => {
      started = resolve;
    });
    let secondStarted!: () => void;
    const secondSpawned = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    let calls = 0;
    const f = await fixture(() => {
      calls++;
      const exited = new Promise<number>((resolve) => {
        finish = resolve;
      });
      if (calls === 1) started();
      else secondStarted();
      return {
        ...completed(),
        exited,
      };
    });
    const first = f.provider.call(request());
    await spawned;
    await expect(f.provider.call(request())).rejects.toMatchObject({
      code: "dependency_unavailable",
    });
    expect(calls).toBe(1);
    finish(0);
    expect((await first).status).toBe("succeeded");
    const second = f.provider.call(request());
    await secondSpawned;
    finish(0);
    expect((await second).status).toBe("succeeded");
    expect(calls).toBe(2);
  });

  it("times out, kills once, never retries, and keeps busy until reaped", async () => {
    let exit!: (code: number) => void;
    let kills = 0;
    const f = await fixture(
      () => ({
        ...completed(),
        exited: new Promise<number>((resolve) => {
          exit = resolve;
        }),
        kill() {
          kills++;
        },
      }),
      { timeoutMs: 15 },
    );
    const result = await f.provider.call(request());
    expect(result).toMatchObject({
      status: "outcome_unknown",
      error_class: "timeout",
      output: null,
      raw_receipt_hash: null,
    });
    expect(kills).toBe(1);
    await expect(f.provider.call(request())).rejects.toMatchObject({
      code: "dependency_unavailable",
    });
    exit(137);
  });

  it.each(["stdout", "stderr"] as const)(
    "bounds %s bytes and kills on overflow",
    async (stream) => {
      let kills = 0;
      const size = stream === "stdout" ? 2 * 1024 * 1024 : 64 * 1024;
      const f = await fixture(() => ({
        ...completed(),
        [stream]: chunks(Buffer.alloc(size + 1, 120)),
        kill() {
          kills++;
        },
      }));
      expect(await f.provider.call(request())).toMatchObject({
        error_class: "unknown_outcome",
        output: null,
        raw_receipt_hash: null,
      });
      expect(kills).toBe(1);
    },
  );

  it("rejects oversized input before spawn", async () => {
    let calls = 0;
    const f = await fixture(() => {
      calls++;
      return completed();
    });
    const huge = "é".repeat(1024 * 1024 + 1);
    expect(await f.provider.call(request({ prompt: huge, input_hash: hash(huge) }))).toMatchObject({
      error_class: "input_too_large",
      status: "blocked",
    });
    expect(calls).toBe(0);
  });

  it("sanitizes pre-spawn and post-spawn failures", async () => {
    const absent = await fixture(() => {
      throw Object.assign(new Error(prompt), { code: "ENOENT" });
    });
    expect(await absent.provider.call(request())).toMatchObject({
      error_class: "dependency_unavailable",
      raw_receipt_hash: null,
    });
    const broken = await fixture(() => ({
      ...completed(),
      exited: Promise.reject(new Error(prompt)),
    }));
    const result = await broken.provider.call(request());
    expect(result.error_class).toBe("unknown_outcome");
    expect(JSON.stringify(result)).not.toContain(prompt);
  });

  it("validates identifiers, hash equality, model IDs, operation, and budget without echoing inputs", async () => {
    let calls = 0;
    const f = await fixture(() => {
      calls++;
      return completed();
    });
    for (const patch of [
      { operation: "embedding" },
      { run_id: "../SECRET_FIXTURE" },
      { trace_id: "bad" },
      { canonical_id: "cnt_bad" },
      { version_id: "ver_bad" },
      { input_hash: "a".repeat(64) },
      { input_hash: "bad" },
      { model: "--tools=all" },
      { maxBudgetUsd: 0 },
      { maxBudgetUsd: -1 },
      { maxBudgetUsd: Number.NaN },
      { maxBudgetUsd: Infinity },
      { maxBudgetUsd: 1.01 },
      { maxBudgetUsd: "1; echo SECRET_FIXTURE" },
      { extra: "SECRET_FIXTURE" },
    ]) {
      await expect(
        f.provider.call(request(patch as Partial<ProviderRequest>)),
      ).rejects.toMatchObject({ code: "invalid_schema", message: "Invalid provider request." });
    }
    expect(calls).toBe(0);
  });

  it("requires private empty cwd separate from source/Vault, including symlink aliases", async () => {
    let calls = 0;
    const f = await fixture(() => {
      calls++;
      return completed();
    });
    await writeFile(join(f.cwd, "CLAUDE.md"), "untrusted fixture instructions");
    expect((await f.provider.call(request())).error_class).toBe("dependency_unavailable");
    await rm(join(f.cwd, "CLAUDE.md"));
    await chmod(f.cwd, 0o755);
    expect((await f.provider.call(request())).error_class).toBe("dependency_unavailable");
    await chmod(f.cwd, 0o700);
    for (const cwd of [f.source, f.vault, f.root, "relative"]) {
      expect(
        () =>
          new ClaudeCliProvider({
            cwd,
            sourceRoots: [f.source],
            vaultRoots: [f.vault],
            outputSchemas: schemas,
            spawn: () => completed(),
          }),
      ).toThrow();
    }
    const alias = join(f.root, "alias");
    await symlink(f.source, alias);
    const adapter = new ClaudeCliProvider({
      cwd: alias,
      sourceRoots: [f.source],
      vaultRoots: [f.vault],
      outputSchemas: schemas,
      spawn: () => {
        calls++;
        return completed();
      },
    });
    expect((await adapter.call(request())).error_class).toBe("dependency_unavailable");
    expect(calls).toBe(0);
  });

  it("pins resource defaults and validates configuration bounds", async () => {
    expect(PROVIDER_DEFAULTS).toEqual({
      model: "claude-fable-5-1",
      timeoutMs: 240000,
      stdoutMaxBytes: 2097152,
      stderrMaxBytes: 65536,
      inputMaxBytes: 2097152,
      maxBudgetUsd: 1,
    });
    const f = await fixture();
    for (const patch of [
      { timeoutMs: 0 },
      { timeoutMs: 240001 },
      { timeoutMs: 1.5 },
      { timeoutMs: NaN },
      { maxBudgetUsd: Infinity },
      { maxBudgetUsd: -1 },
      { binary: "claude;echo" },
    ]) {
      expect(
        () =>
          new ClaudeCliProvider({
            cwd: f.cwd,
            sourceRoots: [f.source],
            vaultRoots: [f.vault],
            outputSchemas: schemas,
            ...patch,
          }),
      ).toThrow();
    }
  });

  it("uses the real shell-free transport with a synthetic executable and recovers from missing binaries", async () => {
    const f = await fixture();
    const binary = join(f.root, "fixture-cli");
    // Only this synthetic executable runs. It verifies stdin/cwd/empty argv before emitting a fixture.
    await writeFile(
      binary,
      `#!${process.execPath}
const input = await Bun.stdin.text();
if (input !== ${JSON.stringify(prompt)} || process.cwd() !== ${JSON.stringify(f.cwd)} ||
    process.argv[process.argv.indexOf("--tools") + 1] !== "") process.exit(2);
process.stdout.write(${JSON.stringify(receipt())});
`,
    );
    await chmod(binary, 0o700);
    const provider = new ClaudeCliProvider({
      cwd: f.cwd,
      sourceRoots: [f.source],
      vaultRoots: [f.vault],
      outputSchemas: schemas,
      binary,
      spawn: spawnClaudeProcess,
    });
    expect((await provider.call(request())).status).toBe("succeeded");
    await rm(binary);
    const failed = await provider.call(request());
    expect(failed.error_class).toBe("dependency_unavailable");
    expect(JSON.stringify(failed)).not.toContain(prompt);
  });

  it("rejects exact prompt echoes, malformed UTF-8, and extra outer JSON documents", async () => {
    for (const raw of [
      receipt({ result: JSON.stringify({ answer: prompt }) }),
      `${receipt()}\n{}`,
      Buffer.from([0xff, 0xfe]),
    ]) {
      const f = await fixture(() => ({ ...completed(), stdout: chunks(raw) }));
      const result = await f.provider.call(request());
      expect(result.status).toBe("failed");
      expect(result.output).toBeNull();
      expect(result.raw_receipt_hash).toBe(hash(raw));
      expect(JSON.stringify(result)).not.toContain("SECRET_FIXTURE");
    }
  });

  it("handles stderr authentication/usage failures without accepting a model-generated diagnostic on success", async () => {
    for (const [stderr, code] of [
      ["Not logged in SECRET_FIXTURE", "auth_required"],
      ["Rate limit reached SECRET_FIXTURE", "quota_exceeded"],
    ] as const) {
      const f = await fixture(() => completed("", 1, stderr));
      const result = await f.provider.call(request());
      expect(result.error_class).toBe(code);
      expect(JSON.stringify(result)).not.toContain("SECRET_FIXTURE");
    }
  });

  it("validates each operation against its own output schema", async () => {
    const f = await fixture(() => completed(receipt()), {
      outputSchemas: {
        ...schemas,
        synthesize: {
          type: "object",
          additionalProperties: false,
          required: ["revision"],
          properties: { revision: { type: "string" } },
        },
      },
    });
    expect((await f.provider.call(request({ operation: "curate" }))).status).toBe("succeeded");
    expect((await f.provider.call(request({ operation: "synthesize" }))).error_class).toBe(
      "invalid_schema",
    );
  });

  it("accepts exact stream caps and counts bytes across chunks", async () => {
    const raw = receipt().padEnd(PROVIDER_DEFAULTS.stdoutMaxBytes, " ");
    const f = await fixture(() => completed(raw, 0, " ".repeat(PROVIDER_DEFAULTS.stderrMaxBytes)));
    expect((await f.provider.call(request())).raw_receipt_hash).toBe(hash(raw));
    async function* overflow() {
      yield Buffer.alloc(PROVIDER_DEFAULTS.stdoutMaxBytes);
      yield Buffer.from("é");
    }
    const overflowing = await fixture(() => ({ ...completed(), stdout: overflow() }));
    expect((await overflowing.provider.call(request())).error_class).toBe("unknown_outcome");
  });

  it("rejects open nested output schemas and never classifies generated result prose as an exit receipt", async () => {
    const f = await fixture(() =>
      completed(
        receipt({ result: JSON.stringify({ answer: "Not logged in; quota exceeded" }) }),
        2,
      ),
    );
    expect((await f.provider.call(request())).error_class).toBe("unknown_outcome");
    for (const answer of [
      {},
      true,
      { type: "object" },
      { type: "array" },
      { type: "array", items: {} },
    ]) {
      expect(
        () =>
          new ClaudeCliProvider({
            cwd: f.cwd,
            sourceRoots: [f.source],
            vaultRoots: [f.vault],
            outputSchemas: { ...schemas, score: { ...outputSchema, properties: { answer } } },
          }),
      ).toThrow();
    }
  });

  it("validates exact envelope keys, conditional fields, and the requested strict output schema", async () => {
    const f = await fixture();
    const good = await f.provider.call(request());
    const ajv = new Ajv({ strict: true });
    const validate = ajv.compile(envelopeSchema);
    expect(validate(good)).toBe(true);
    for (const field of Object.keys(good)) {
      const bad = { ...good } as Record<string, unknown>;
      delete bad[field];
      expect(validate(bad), field).toBe(false);
    }
    for (const patch of [
      { extra: true },
      { schema_version: 2 },
      { operation: "query" },
      { actual_models: [] },
      { requested_model: "model with spaces" },
      { actual_models: ["unknown", "unknown"] },
      { raw_receipt_hash: "bad" },
      { input_hash: "bad" },
      { output: null },
      { error_class: "busy" },
      { usage: { input_tokens: -1 } },
      { usage: { input_tokens: 1, source: prompt } },
      { cost_usd: -1 },
      { cost_basis: "unknown" },
      { started_at: "yesterday" },
    ])
      expect(validate({ ...good, ...patch }), JSON.stringify(patch)).toBe(false);
    expect(() =>
      validateProviderEnvelope({ ...good, output: { answer: "ok", extra: true } }, outputSchema),
    ).toThrow();
    expect(() =>
      validateProviderEnvelope({ ...good, finished_at: "2000-01-01T00:00:00.000Z" }, outputSchema),
    ).toThrow();
    expect(
      () =>
        new ClaudeCliProvider({
          cwd: f.cwd,
          sourceRoots: [f.source],
          vaultRoots: [f.vault],
          outputSchemas: { ...schemas, score: { type: "object" } },
        }),
    ).toThrow();
  });
});

it("trusted execution fences spawn and keeps exact receipt bytes out of serialization", async () => {
  const raw = ` ${receipt()}\n`;
  let marked = false;
  const f = await fixture(() => {
    expect(marked).toBe(true);
    return completed(raw);
  });
  const execution = await f.provider.execute(request(), {
    onDispatch() {
      marked = true;
    },
  });
  expect(execution.dispatched).toBe(true);
  expect(execution.rawReceipt).toEqual(Buffer.from(raw));
  expect(execution.envelope.raw_receipt_hash).toBe(hash(execution.rawReceipt ?? Buffer.alloc(0)));
  expect(JSON.stringify(execution)).not.toContain(raw);
  expect(JSON.stringify(execution)).not.toContain("rawReceipt");
});

it("throwing dispatch fence and policy denial never spawn or fabricate receipts", async () => {
  let spawns = 0;
  const f = await fixture(() => {
    spawns++;
    return completed();
  });
  const failed = await f.provider.execute(request(), {
    onDispatch() {
      throw new Error("stale_lease");
    },
  });
  expect(failed.dispatched).toBe(false);
  expect(failed.rawReceipt).toBeNull();
  expect(failed.envelope.raw_receipt_hash).toBeNull();
  const denied = await f.provider.execute(
    request({ policy: { sensitivity: "public", provider_policy: "local_only" } }),
    {
      onDispatch() {
        throw new Error("must not run");
      },
    },
  );
  expect(denied.envelope.error_class).toBe("policy_denied");
  expect(denied.dispatched).toBe(false);
  expect(spawns).toBe(0);
});

it("trusted execution distinguishes missing OS process from a dispatched known failure", async () => {
  const f = await fixture();
  const missing = new ClaudeCliProvider({
    cwd: f.cwd,
    sourceRoots: [f.source],
    vaultRoots: [f.vault],
    outputSchemas: schemas,
    binary: join(f.root, "nonexistent-fixture-executable"),
  });
  let hooks = 0;
  const absent = await missing.execute(request(), {
    onDispatch() {
      hooks++;
    },
  });
  expect(hooks).toBe(1);
  expect(absent.dispatched).toBe(false);
  expect(absent.envelope.status).toBe("blocked");
  expect(absent.rawReceipt).toBeNull();
  const raw = Buffer.from([0xff, 0xfe, 0x00]);
  const known = await fixture(() => ({ ...completed(), stdout: chunks(raw) }));
  const execution = await known.provider.execute(request(), { onDispatch() {} });
  expect(execution.dispatched).toBe(true);
  expect(execution.envelope.error_class).toBe("invalid_json");
  expect(execution.rawReceipt).toEqual(raw);
  expect(execution.envelope.raw_receipt_hash).toBe(hash(raw));
});
