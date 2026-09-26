import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runWikiGenerateCli } from "../../src/cli/brain-wiki-generate.ts";
import type { PipelineProvider, ProviderRequest } from "../../src/local-console/provider.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";
import { syntheticPack } from "../fixtures/wiki-source-pack.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const dir = (prefix: string) => {
  const root = temporaryDirectory(prefix);
  roots.push(root);
  return root;
};
const TEXT = "The company launched an AI assistant for brokers. Revenue grew 12% year over year.";
function packFile(root: string, valid = true): string {
  const file = path.join(root, "pack.json");
  const pack = syntheticPack({ companies: 2, sources: [{ n: 1, company: 1, text: TEXT }] });
  writeFileSync(
    file,
    valid ? JSON.stringify(pack) : JSON.stringify({ ...pack, pack_hash: "0".repeat(64) }),
  );
  return file;
}
const parse = (output: string) => JSON.parse(output) as Record<string, unknown>;

test("rejects invalid arguments with exit code 2 and never touches the vault", async () => {
  const vault = dir("wiki-gen-cli-vault-");
  const pack = packFile(dir("wiki-gen-cli-pack-"));
  const invalid = { exitCode: 2, output: '{"error":{"code":"invalid_arguments"}}' };
  expect(await runWikiGenerateCli([])).toEqual(invalid);
  expect(await runWikiGenerateCli(["--vault-root", vault])).toEqual(invalid);
  expect(
    await runWikiGenerateCli(["--vault-root", "relative", "--pack", pack, "--dry-run"]),
  ).toEqual(invalid);
  expect(
    await runWikiGenerateCli(["--vault-root", vault, "--pack", "relative.json", "--dry-run"]),
  ).toEqual(invalid);
  expect(await runWikiGenerateCli(["--vault-root", vault, "--pack", pack, "--bogus"])).toEqual(
    invalid,
  );
  expect(
    await runWikiGenerateCli([
      "--vault-root",
      vault,
      "--pack",
      pack,
      "--provider",
      "openai",
      "--dry-run",
    ]),
  ).toEqual(invalid);
  expect(
    await runWikiGenerateCli([
      "--vault-root",
      vault,
      "--pack",
      pack,
      "--max-calls",
      "0",
      "--dry-run",
    ]),
  ).toEqual(invalid);
  expect(
    await runWikiGenerateCli([
      "--vault-root",
      vault,
      "--pack",
      pack,
      "--max-cost-usd",
      "abc",
      "--dry-run",
    ]),
  ).toEqual(invalid);
  // A real claude run needs a private work directory; a deepseek run needs a credential file.
  expect(await runWikiGenerateCli(["--vault-root", vault, "--pack", pack])).toEqual(invalid);
  expect(
    await runWikiGenerateCli(["--vault-root", vault, "--pack", pack, "--provider", "deepseek"]),
  ).toEqual(invalid);
  expect(existsSync(path.join(vault, "wiki"))).toBe(false);
});

test("dry run reports the plan without a provider and writes no pages", async () => {
  const vault = dir("wiki-gen-cli-vault-");
  const pack = packFile(dir("wiki-gen-cli-pack-"));
  const result = await runWikiGenerateCli(["--vault-root", vault, "--pack", pack, "--dry-run"], {
    providerFactory: () => {
      throw new Error("must not be called in a dry run");
    },
  });
  expect(result.exitCode).toBe(0);
  const parsed = parse(result.output);
  expect(parsed.dry_run).toBe(true);
  expect(parsed.calls).toBe(0);
  expect((parsed.pages as { action: string }[]).map((p) => p.action)).toEqual([
    "created",
    "skipped_no_sources",
    "created",
  ]);
  expect(result.output).not.toContain("AI assistant");
  expect(existsSync(path.join(vault, "wiki"))).toBe(false);
});

test("the deepseek provider defaults to its own model", async () => {
  const vault = dir("wiki-gen-cli-vault-");
  const pack = packFile(dir("wiki-gen-cli-pack-"));
  const models: (string | undefined)[] = [];
  const result = await runWikiGenerateCli(
    [
      "--vault-root",
      vault,
      "--pack",
      pack,
      "--provider",
      "deepseek",
      "--deepseek-credential",
      path.join(vault, "cred.json"),
    ],
    {
      providerFactory: () => ({
        async execute(request) {
          models.push(request.model);
          return {
            dispatched: false,
            rawReceipt: null,
            envelope: {
              schema_version: 1,
              operation: request.operation,
              run_id: request.run_id,
              trace_id: request.trace_id,
              input_hash: request.input_hash,
              provider: "deepseek-api",
              requested_model: request.model ?? "",
              actual_models: ["unknown"],
              started_at: "2026-09-26T12:00:00.000Z",
              finished_at: "2026-09-26T12:00:00.000Z",
              status: "blocked",
              output: null,
              usage: null,
              cost_usd: null,
              cost_basis: "unknown",
              error_class: "policy_denied",
              raw_receipt_hash: null,
            },
          };
        },
      }),
    },
  );
  // Every page was blocked, so the run is reported as a failure while the JSON report stays intact.
  expect(result.exitCode).toBe(1);
  expect((parse(result.output).pages as { action: string }[]).map((p) => p.action)).toEqual([
    "blocked",
    "skipped_no_sources",
    "skipped_no_sources",
  ]);
  expect(models).toEqual(["deepseek-flash"]);
});

test("unreadable or invalid packs fail closed by code", async () => {
  const vault = dir("wiki-gen-cli-vault-");
  const root = dir("wiki-gen-cli-pack-");
  expect(
    await runWikiGenerateCli([
      "--vault-root",
      vault,
      "--pack",
      path.join(root, "missing.json"),
      "--dry-run",
    ]),
  ).toEqual({
    exitCode: 1,
    output: '{"error":{"code":"pack_unreadable"}}',
  });
  expect(
    await runWikiGenerateCli(["--vault-root", vault, "--pack", packFile(root, false), "--dry-run"]),
  ).toEqual({
    exitCode: 1,
    output: '{"error":{"code":"pack_integrity"}}',
  });
});

test("a real run builds the provider from the arguments and generates pages", async () => {
  const vault = dir("wiki-gen-cli-vault-");
  const pack = packFile(dir("wiki-gen-cli-pack-"));
  const work = dir("wiki-gen-cli-work-");
  const seen: unknown[] = [];
  const fake: PipelineProvider = {
    async execute(request: ProviderRequest, hooks) {
      hooks.onDispatch();
      return {
        dispatched: true,
        rawReceipt: null,
        envelope: {
          schema_version: 1,
          operation: request.operation,
          run_id: request.run_id,
          trace_id: request.trace_id,
          input_hash: request.input_hash,
          provider: "claude-cli",
          requested_model: request.model ?? "m",
          actual_models: ["fake"],
          started_at: "2026-09-26T12:00:00.000Z",
          finished_at: "2026-09-26T12:00:01.000Z",
          status: "succeeded",
          output: {
            confidence: "low",
            assertions: [
              {
                section: request.prompt.startsWith("PAGE theme") ? "判断" : "概况",
                text: "推出了 AI 助手。",
                quotes: [
                  {
                    source_id: "bbbbbbbb-0000-4000-8000-000000000001",
                    quote: "launched an AI assistant",
                  },
                ],
              },
            ],
          },
          usage: null,
          cost_usd: 0.01,
          cost_basis: "reported",
          error_class: null,
          raw_receipt_hash: null,
        },
      };
    },
  };
  const result = await runWikiGenerateCli(
    [
      "--vault-root",
      vault,
      "--pack",
      pack,
      "--work-dir",
      work,
      "--model",
      "claude-fable-5-1",
      "--max-calls",
      "5",
      "--max-cost-usd",
      "0.5",
    ],
    {
      providerFactory: (options) => {
        seen.push(options);
        return fake;
      },
    },
  );
  expect(result).toMatchObject({ exitCode: 0 });
  expect(seen).toEqual([
    { provider: "claude", workDir: work, vaultRoot: vault, deepseekCredential: null },
  ]);
  const parsed = parse(result.output);
  expect(parsed.calls).toBe(2);
  expect(parsed.cost_usd_reported).toBeCloseTo(0.02);
  expect(readdirSync(path.join(vault, "wiki", "entities"))).toEqual(["synthetic-company-1.md"]);
  expect(existsSync(path.join(vault, "wiki", "themes", "financial-securities-ai.md"))).toBe(true);
});
