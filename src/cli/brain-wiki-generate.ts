/** Generate wiki pages from an Alpha source pack. Thin argument parser over `generateWiki`;
 * builds the provider from arguments only (no runtime config), never prints prompts or page
 * text, and reports failures by code. */
import { readFileSync } from "node:fs";
import path from "node:path";
import wikiOutputSchema from "../../config/wiki-page-output.schema.json" with { type: "json" };
import { DEEPSEEK_MODEL, DeepSeekProvider } from "../local-console/deepseek-provider.ts";
import {
  ClaudeCliProvider,
  type PipelineProvider,
  PROVIDER_DEFAULTS,
  ProviderError,
} from "../local-console/provider.ts";
import { generateWiki } from "../wiki/generator.ts";
import { loadSourcePack, WikiGeneratorError } from "../wiki/source-pack.ts";

export type ProviderKind = "claude" | "deepseek";
export interface ProviderFactoryOptions {
  readonly provider: ProviderKind;
  readonly workDir: string | null;
  readonly vaultRoot: string;
  readonly deepseekCredential: string | null;
}
export interface WikiGenerateDeps {
  readonly providerFactory?: (options: ProviderFactoryOptions) => PipelineProvider;
}

const failure = (exitCode: number, code: string) => ({
  exitCode,
  output: JSON.stringify({ error: { code } }),
});
const absolute = (value: string | undefined): value is string =>
  typeof value === "string" && value !== "" && path.isAbsolute(value) && !value.includes("\0");

/** Score and curate are not wiki operations: a closed deny schema rejects any such output. */
const DENY = {
  type: "object",
  additionalProperties: false,
  properties: {},
  not: { type: "object", additionalProperties: false, properties: {} },
};
export const WIKI_OUTPUT_SCHEMAS = { score: DENY, curate: DENY, synthesize: wikiOutputSchema };

export function defaultProviderFactory(options: ProviderFactoryOptions): PipelineProvider {
  if (options.provider === "deepseek") {
    if (options.deepseekCredential === null)
      throw new ProviderError("dependency_unavailable", "credential");
    const credential = JSON.parse(readFileSync(options.deepseekCredential, "utf8")) as Record<
      string,
      unknown
    >;
    if (
      credential.provider !== "deepseek" ||
      credential.api_type !== "standard" ||
      typeof credential.api_key !== "string"
    )
      throw new ProviderError("dependency_unavailable", "credential");
    return new DeepSeekProvider({ apiKey: credential.api_key, outputSchemas: WIKI_OUTPUT_SCHEMAS });
  }
  if (options.workDir === null) throw new ProviderError("dependency_unavailable", "work-dir");
  return new ClaudeCliProvider({
    cwd: options.workDir,
    sourceRoots: [],
    vaultRoots: [options.vaultRoot],
    outputSchemas: WIKI_OUTPUT_SCHEMAS,
  });
}

interface Parsed {
  vaultRoot: string;
  pack: string;
  dryRun: boolean;
  provider: ProviderKind;
  workDir: string | null;
  deepseekCredential: string | null;
  model: string | undefined;
  maxCalls: number | undefined;
  maxCostUsd: number | undefined;
}

function parseArgs(args: readonly string[]): Parsed | null {
  const values = new Map<string, string>();
  let dryRun = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    const value = args[i + 1];
    if (
      !arg ||
      ![
        "--vault-root",
        "--pack",
        "--provider",
        "--work-dir",
        "--deepseek-credential",
        "--model",
        "--max-calls",
        "--max-cost-usd",
      ].includes(arg) ||
      value === undefined ||
      values.has(arg)
    )
      return null;
    values.set(arg, value);
    i++;
  }
  const vaultRoot = values.get("--vault-root");
  const pack = values.get("--pack");
  if (!absolute(vaultRoot) || !absolute(pack)) return null;
  const provider = values.get("--provider") ?? "claude";
  if (provider !== "claude" && provider !== "deepseek") return null;
  const workDir = values.get("--work-dir") ?? null;
  const deepseekCredential = values.get("--deepseek-credential") ?? null;
  if (
    (workDir !== null && !absolute(workDir)) ||
    (deepseekCredential !== null && !absolute(deepseekCredential))
  )
    return null;
  if (!dryRun && provider === "claude" && workDir === null) return null;
  if (!dryRun && provider === "deepseek" && deepseekCredential === null) return null;
  const model = values.get("--model");
  if (model !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model)) return null;
  const number = (name: string, integer: boolean): number | undefined | null => {
    const raw = values.get(name);
    if (raw === undefined) return undefined;
    if (!/^\d+(\.\d+)?$/.test(raw)) return null;
    const parsed = Number(raw);
    return parsed > 0 && (!integer || Number.isSafeInteger(parsed)) ? parsed : null;
  };
  const maxCalls = number("--max-calls", true);
  const maxCostUsd = number("--max-cost-usd", false);
  if (maxCalls === null || maxCostUsd === null) return null;
  return {
    vaultRoot,
    pack,
    dryRun,
    provider,
    workDir,
    deepseekCredential,
    model,
    maxCalls,
    maxCostUsd,
  };
}

export async function runWikiGenerateCli(
  args: readonly string[],
  deps: WikiGenerateDeps = {},
): Promise<{ exitCode: number; output: string }> {
  const parsed = parseArgs(args);
  if (parsed === null) return failure(2, "invalid_arguments");
  let packJson: unknown;
  try {
    packJson = JSON.parse(readFileSync(parsed.pack, "utf8"));
  } catch {
    return failure(1, "pack_unreadable");
  }
  try {
    const pack = loadSourcePack(packJson);
    // A dry run plans without any provider; a real run builds exactly one from the arguments.
    const provider: PipelineProvider = parsed.dryRun
      ? {
          execute: () => Promise.reject(new ProviderError("dependency_unavailable", "dry run")),
        }
      : (deps.providerFactory ?? defaultProviderFactory)({
          provider: parsed.provider,
          workDir: parsed.workDir,
          vaultRoot: parsed.vaultRoot,
          deepseekCredential: parsed.deepseekCredential,
        });
    const result = await generateWiki({
      vaultRoot: parsed.vaultRoot,
      pack,
      provider,
      dryRun: parsed.dryRun,
      // Each provider accepts only its own model family; default accordingly.
      model:
        parsed.model ?? (parsed.provider === "deepseek" ? DEEPSEEK_MODEL : PROVIDER_DEFAULTS.model),
      ...(parsed.maxCalls !== undefined ? { maxCalls: parsed.maxCalls } : {}),
      ...(parsed.maxCostUsd !== undefined ? { maxCostUsd: parsed.maxCostUsd } : {}),
    });
    // A run that could not generate what it planned is a failure for callers, report included.
    const failed = result.pages.some(
      (page) =>
        page.action === "blocked" ||
        page.action === "failed" ||
        page.action === "budget_exhausted" ||
        page.action === "write_conflict",
    );
    return { exitCode: failed ? 1 : 0, output: JSON.stringify(result) };
  } catch (error) {
    if (error instanceof WikiGeneratorError) return failure(1, error.code);
    if (error instanceof ProviderError) return failure(1, `provider_${error.code}`);
    // Filesystem and unexpected failures are reported by code only; no paths or text on stdout.
    return failure(1, "wiki_generate_failed");
  }
}
