import type {
  PipelineProvider,
  ProviderEnvelope,
  ProviderExecutionHooks,
  ProviderRequest,
} from "../../src/local-console/provider.ts";
import { generateWiki } from "../../src/wiki/generator.ts";
import { type LoadedSourcePack, loadSourcePack } from "../../src/wiki/source-pack.ts";
import { type SyntheticSource, sourceId, syntheticPack } from "./wiki-source-pack.ts";

export const FIXTURE_TEXT = (n: number) =>
  `Filing ${n}. The company launched an AI assistant for brokers in 2026. Revenue grew 12% year over year. Management plans further automation.`;

/** Grounded fake: three assertions per company page quoting the first listed source. */
export class GroundedFakeProvider implements PipelineProvider {
  requests: ProviderRequest[] = [];
  async execute(request: ProviderRequest, hooks: ProviderExecutionHooks) {
    this.requests.push(request);
    hooks.onDispatch();
    const ids = [...request.prompt.matchAll(/^SOURCE ([0-9a-f-]{36})@(\d+) \|/gm)].map(
      (m) => m[1] ?? "",
    );
    const first = ids[0] ?? sourceId(1);
    const q = (quote: string) => ({ source_id: first, quote });
    const theme = request.prompt.startsWith("PAGE theme");
    const output = theme
      ? {
          confidence: "medium",
          assertions: [
            {
              section: "判断",
              text: "行业正在部署 AI 助手。",
              quotes: [q("launched an AI assistant")],
            },
          ],
        }
      : {
          confidence: "high",
          assertions: [
            {
              section: "概况",
              text: "公司面向经纪商推出了 AI 助手。",
              quotes: [q("launched an AI assistant for brokers")],
            },
            {
              section: "证据",
              text: "营收同比增长 12%。",
              quotes: [q("Revenue grew 12% year over year")],
            },
            {
              section: "变更",
              text: "管理层计划进一步自动化。",
              quotes: [q("plans further automation")],
            },
          ],
        };
    const envelope: ProviderEnvelope = {
      schema_version: 1,
      operation: request.operation,
      run_id: request.run_id,
      trace_id: request.trace_id,
      input_hash: request.input_hash,
      provider: "claude-cli",
      requested_model: request.model ?? "claude-fable-5-1",
      actual_models: ["fake"],
      started_at: "2026-09-20T12:00:00.000Z",
      finished_at: "2026-09-20T12:00:01.000Z",
      status: "succeeded",
      output,
      usage: null,
      cost_usd: 0.01,
      cost_basis: "reported",
      error_class: null,
      raw_receipt_hash: null,
    };
    return { envelope, dispatched: true, rawReceipt: null };
  }
}

/** One source per company, all available before the fixture generation time. */
export function fixtureSources(companies: number): SyntheticSource[] {
  return Array.from({ length: companies }, (_, i) => ({
    n: i + 1,
    company: i + 1,
    text: FIXTURE_TEXT(i + 1),
    available_at: "2026-09-10T00:00:00.000Z",
  }));
}

/** A pack with the fixture sources plus any later additions, as lint would see it. */
export function fixturePack(
  companies: number,
  extraSources: SyntheticSource[] = [],
): LoadedSourcePack {
  return loadSourcePack(
    JSON.parse(
      JSON.stringify(
        syntheticPack({ companies, sources: [...fixtureSources(companies), ...extraSources] }),
      ),
    ),
  );
}

/** A vault with `companies` generated pages (one source per company) and the theme page. */
export async function generatedVault(root: string, companies: number) {
  const pack = fixturePack(companies);
  const provider = new GroundedFakeProvider();
  const { appendFileSync } = await import("node:fs");
  const result = await generateWiki({
    vaultRoot: root,
    pack,
    provider,
    now: () => "2026-09-20T12:00:00.000Z",
    maxCalls: 100,
    maxCostUsd: 100,
  });
  // The owner links the theme page from the index, as the B1 index template invites.
  appendFileSync(`${root}/wiki/index.md`, "\n- [[themes/financial-securities-ai]]\n");
  return { pack, result, provider };
}
