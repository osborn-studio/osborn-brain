import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  PipelineProvider,
  ProviderEnvelope,
  ProviderExecutionHooks,
  ProviderRequest,
} from "../../src/local-console/provider.ts";
import { extractCitations, resolveCitation } from "../../src/wiki/citations.ts";
import { generateWiki, THEME_PAGE_ID, THEME_PATH } from "../../src/wiki/generator.ts";
import { validateWikiFrontmatter } from "../../src/wiki/layout.ts";
import { type LoadedSourcePack, loadSourcePack } from "../../src/wiki/source-pack.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";
import {
  companyId,
  type SyntheticSource,
  sourceId,
  syntheticPack,
} from "../fixtures/wiki-source-pack.ts";

function required<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error("missing_fixture");
  return value;
}
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const vault = () => {
  const root = temporaryDirectory("brain-wiki-gen-");
  roots.push(root);
  return root;
};

const TEXT = (n: number) =>
  `Filing ${n}. The company launched an AI assistant for brokers in 2026. Revenue grew 12% year over year. Management plans further automation.`;
/** 16 companies; companies 1..15 have two sources each, company 16 has none. */
function sources(): SyntheticSource[] {
  const out: SyntheticSource[] = [];
  for (let c = 1; c <= 15; c++) {
    out.push({ n: c * 2 - 1, company: c, text: TEXT(c * 2 - 1) });
    out.push({ n: c * 2, company: c, text: TEXT(c * 2) });
  }
  return out;
}
const loaded = (over: Partial<Parameters<typeof syntheticPack>[0]> = {}) =>
  loadSourcePack(
    JSON.parse(JSON.stringify(syntheticPack({ companies: 16, sources: sources(), ...over }))),
  );

type Reply = {
  status?: ProviderEnvelope["status"];
  output?: Record<string, unknown> | null;
  cost_usd?: number | null;
  cost_basis?: "reported" | "unknown";
  error_class?: ProviderEnvelope["error_class"];
};
type Page = { kind: "entity" | "theme"; key: string; sources: { id: string; version: string }[] };

function parsePrompt(prompt: string): Page {
  const head = /^PAGE (entity|theme) (\S+)/.exec(prompt);
  if (!head) throw new Error("prompt without PAGE header");
  const ids = [...prompt.matchAll(/^SOURCE ([0-9a-f-]{36})@(\d+) \|/gm)].map((m) => ({
    id: required(m[1]),
    version: required(m[2]),
  }));
  return { kind: head[1] as Page["kind"], key: required(head[2]), sources: ids };
}

class FakeProvider implements PipelineProvider {
  requests: ProviderRequest[] = [];
  constructor(
    readonly pack: LoadedSourcePack,
    readonly reply: (page: Page, request: ProviderRequest) => Reply = () => ({}),
  ) {}
  /** Default: three grounded assertions quoting the first listed source. */
  defaultOutput(page: Page): Record<string, unknown> {
    const first = page.sources[0];
    if (!first) return { assertions: [], confidence: "low" };
    const q = (quote: string) => ({ source_id: first.id, quote });
    return page.kind === "entity"
      ? {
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
        }
      : {
          confidence: "medium",
          assertions: [
            {
              section: "判断",
              text: "行业正在部署 AI 助手。",
              quotes: [q("launched an AI assistant")],
            },
            { section: "证据", text: "多家公司营收增长。", quotes: [q("Revenue grew 12%")] },
          ],
        };
  }
  async execute(request: ProviderRequest, hooks: ProviderExecutionHooks) {
    this.requests.push(request);
    const page = parsePrompt(request.prompt);
    const reply = this.reply(page, request);
    const status = reply.status ?? "succeeded";
    if (status !== "blocked") hooks.onDispatch();
    const envelope: ProviderEnvelope = {
      schema_version: 1,
      operation: request.operation,
      run_id: request.run_id,
      trace_id: request.trace_id,
      input_hash: request.input_hash,
      provider: "claude-cli",
      requested_model: request.model ?? "claude-fable-5-1",
      actual_models: ["fake"],
      started_at: "2026-09-26T12:00:00.000Z",
      finished_at: "2026-09-26T12:00:01.000Z",
      status,
      output:
        status === "succeeded"
          ? reply.output === undefined
            ? this.defaultOutput(page)
            : reply.output
          : null,
      usage: null,
      // Like the Claude CLI, the fake reports its cost unless a test says otherwise.
      cost_usd: reply.cost_basis === "unknown" ? null : (reply.cost_usd ?? 0.01),
      cost_basis: reply.cost_basis ?? "reported",
      error_class: status === "succeeded" ? null : (reply.error_class ?? "policy_denied"),
      raw_receipt_hash: null,
    };
    return { envelope, dispatched: status !== "blocked", rawReceipt: null };
  }
}

const NOW = "2026-09-26T12:00:00.000Z";
const run = (
  root: string,
  pack: LoadedSourcePack,
  provider: FakeProvider,
  extra: Record<string, unknown> = {},
) => generateWiki({ vaultRoot: root, pack, provider, now: () => NOW, ...extra });
const read = (root: string, rel: string) => readFileSync(path.join(root, rel), "utf8");
const logLines = (root: string) =>
  read(root, "wiki/log.md")
    .split("\n")
    .filter((l) => l.startsWith("- "));

test("first run writes every company page with sources plus the theme page, then a rerun makes zero calls", async () => {
  const root = vault();
  const pack = loaded();
  const provider = new FakeProvider(pack);
  const first = await run(root, pack, provider);
  expect(provider.requests).toHaveLength(16);
  expect(first.calls).toBe(16);
  expect(first.pack_hash).toBe(pack.pack.pack_hash);
  const entityPages = readdirSync(path.join(root, "wiki/entities")).filter((f) =>
    f.endsWith(".md"),
  );
  expect(entityPages).toHaveLength(15);
  expect(existsSync(path.join(root, THEME_PATH))).toBe(true);
  expect(first.pages.filter((p) => p.action === "created")).toHaveLength(16);
  expect(first.pages.find((p) => p.key === companyId(16))?.action).toBe("skipped_no_sources");
  // 1 init line from B1 + 16 generate lines, in order.
  const lines = logLines(root);
  expect(lines).toHaveLength(17);
  expect(lines.slice(1).every((l) => l.startsWith(`- ${NOW} generate wiki/`))).toBe(true);
  expect(lines.at(-1)).toBe(`- ${NOW} generate ${THEME_PATH}`);
  // Every page validates and every citation resolves to the quoted bytes.
  for (const file of [...entityPages.map((f) => `wiki/entities/${f}`), THEME_PATH]) {
    const markdown = read(root, file);
    const kind = file.startsWith("wiki/entities") ? "entities" : "themes";
    expect(validateWikiFrontmatter(kind, markdown).ok).toBe(true);
    const citations = extractCitations(markdown);
    expect(citations.length).toBeGreaterThan(0);
    for (const c of citations) {
      const resolved = resolveCitation(pack.text, c);
      expect(resolved).not.toBeNull();
      expect(TEXT(1)).toContain(required(resolved));
    }
  }
  const themeFm = validateWikiFrontmatter("themes", read(root, THEME_PATH));
  expect(themeFm.ok && themeFm.frontmatter.page_id).toBe(THEME_PAGE_ID);

  const before = new Map(
    [...entityPages.map((f) => `wiki/entities/${f}`), THEME_PATH, "wiki/log.md"].map((f) => [
      f,
      read(root, f),
    ]),
  );
  const second = await run(root, pack, provider);
  expect(provider.requests).toHaveLength(16);
  expect(second.calls).toBe(0);
  expect(second.pages.filter((p) => p.action === "unchanged")).toHaveLength(16);
  for (const [file, content] of before) expect(read(root, file)).toBe(content);
});

test("changing one source regenerates only that company page and the theme page", async () => {
  const root = vault();
  const pack = loaded();
  const provider = new FakeProvider(pack);
  await run(root, pack, provider);
  const changed = sources().map((s) =>
    s.n === 1 ? { ...s, version: "2", text: `${TEXT(1)} Updated.` } : s,
  );
  const pack2 = loaded({ sources: changed });
  const provider2 = new FakeProvider(pack2);
  const result = await run(root, pack2, provider2);
  expect(provider2.requests.map((r) => parsePrompt(r.prompt).key)).toEqual([
    companyId(1),
    THEME_PAGE_ID,
  ]);
  expect(result.pages.filter((p) => p.action === "updated").map((p) => p.key)).toEqual([
    companyId(1),
    THEME_PAGE_ID,
  ]);
  const lines = logLines(root);
  expect(lines.slice(-2).map((l) => l.split(" ")[2])).toEqual(["update", "update"]);
  expect(read(root, required(result.pages.find((p) => p.key === companyId(1))).path)).toContain(
    `@2#`,
  );
});

test("drops quotes that cannot be located, skips pages left without assertions and rejects unknown sections", async () => {
  const root = vault();
  const pack = loaded({
    companies: 2,
    sources: [
      { n: 1, company: 1, text: TEXT(1) },
      { n: 2, company: 2, text: TEXT(2) },
    ],
  });
  const provider = new FakeProvider(pack, (page) => {
    if (page.kind === "theme") return {};
    if (page.key === companyId(1))
      return {
        output: {
          confidence: "high",
          assertions: [
            {
              section: "概况",
              text: "有据。",
              quotes: [
                { source_id: sourceId(1), quote: "launched an AI assistant" },
                { source_id: sourceId(1), quote: "not in the text at all" },
              ],
            },
            {
              section: "概况",
              text: "无据。",
              quotes: [{ source_id: sourceId(1), quote: "nowhere to be found" }],
            },
            {
              section: "背景",
              text: "非法小节。",
              quotes: [{ source_id: sourceId(1), quote: "Revenue grew 12%" }],
            },
            {
              section: "证据",
              text: "引用别家材料。",
              quotes: [{ source_id: sourceId(2), quote: "Revenue grew 12%" }],
            },
          ],
        },
      };
    return {
      output: {
        confidence: "high",
        assertions: [
          {
            section: "概况",
            text: "x",
            quotes: [{ source_id: sourceId(2), quote: "absent from the text" }],
          },
        ],
      },
    };
  });
  const result = await run(root, pack, provider);
  const one = required(result.pages.find((p) => p.key === companyId(1)));
  expect(one.action).toBe("created");
  expect(one.assertions).toBe(1);
  expect(one.dropped_quotes).toBe(4);
  const markdown = read(root, one.path);
  expect(extractCitations(markdown)).toHaveLength(1);
  expect(markdown).not.toContain("无据");
  expect(markdown).not.toContain("非法小节");
  expect(markdown).not.toContain("别家");
  const two = required(result.pages.find((p) => p.key === companyId(2)));
  expect(two.action).toBe("skipped_no_assertions");
  expect(existsSync(path.join(root, two.path))).toBe(false);
  expect(logLines(root).filter((l) => l.includes(two.path))).toHaveLength(0);
});

test("theme page may only cite sources already cited by company pages", async () => {
  const root = vault();
  const pack = loaded({
    companies: 2,
    sources: [
      { n: 1, company: 1, text: TEXT(1) },
      { n: 2, company: 2, text: TEXT(2) },
    ],
  });
  const provider = new FakeProvider(pack, (page) => {
    if (page.kind === "theme")
      return {
        output: {
          confidence: "high",
          assertions: [
            {
              section: "判断",
              text: "合法引用。",
              quotes: [{ source_id: sourceId(1), quote: "AI assistant" }],
            },
            {
              section: "判断",
              text: "未被公司页引用的材料。",
              quotes: [{ source_id: sourceId(2), quote: "AI assistant" }],
            },
          ],
        },
      };
    // Company 2's page cites nothing usable, so source 2 is never cited by an entity page.
    if (page.key === companyId(2)) return { output: { confidence: "low", assertions: [] } };
    return {};
  });
  const result = await run(root, pack, provider);
  const theme = required(result.pages.find((p) => p.key === THEME_PAGE_ID));
  expect(theme.action).toBe("created");
  const citations = extractCitations(read(root, THEME_PATH));
  expect(citations.map((c) => c.source_id)).toEqual([sourceId(1)]);
  expect(parsePrompt(required(provider.requests.at(-1)).prompt).sources.map((s) => s.id)).toEqual([
    sourceId(1),
  ]);
});

test("budget ceilings stop further calls and unknown cost counts as the per-call budget", async () => {
  const root = vault();
  const pack = loaded();
  const provider = new FakeProvider(pack, () => ({ cost_basis: "unknown" }));
  const byCalls = await run(root, pack, provider, { maxCalls: 2 });
  expect(provider.requests).toHaveLength(2);
  expect(byCalls.pages.filter((p) => p.action === "created")).toHaveLength(2);
  expect(byCalls.pages.filter((p) => p.action === "budget_exhausted")).toHaveLength(14);
  expect(byCalls.cost_usd_assumed).toBeCloseTo(0.4);
  expect(byCalls.cost_usd_reported).toBe(0);
  expect(logLines(root)).toHaveLength(3);

  const root2 = vault();
  const reported = new FakeProvider(pack, () => ({ cost_basis: "reported", cost_usd: 0.3 }));
  const byCost = await run(root2, pack, reported, { maxCostUsd: 0.5 });
  expect(reported.requests).toHaveLength(2);
  expect(byCost.cost_usd_reported).toBeCloseTo(0.6);
  expect(byCost.pages.filter((p) => p.action === "budget_exhausted")).toHaveLength(14);
  expect(reported.requests.every((r) => r.maxBudgetUsd <= 0.2)).toBe(true);
});

test("blocked or failed envelopes and invalid outputs write nothing", async () => {
  const root = vault();
  const pack = loaded({
    companies: 3,
    sources: [
      { n: 1, company: 1, text: TEXT(1) },
      { n: 2, company: 2, text: TEXT(2) },
      { n: 3, company: 3, text: TEXT(3) },
    ],
  });
  const provider = new FakeProvider(pack, (page) => {
    if (page.key === companyId(1)) return { status: "blocked", error_class: "policy_denied" };
    if (page.key === companyId(2)) return { status: "failed", error_class: "timeout" };
    if (page.key === companyId(3)) return { output: { assertions: "not an array" } };
    return {};
  });
  const result = await run(root, pack, provider);
  expect(result.pages.map((p) => [p.action, p.error_class])).toEqual([
    ["blocked", "policy_denied"],
    ["failed", "timeout"],
    ["failed", "invalid_schema"],
    ["skipped_no_sources", null],
  ]);
  expect(readdirSync(path.join(root, "wiki/entities"))).toEqual([]);
  expect(existsSync(path.join(root, THEME_PATH))).toBe(false);
  expect(logLines(root)).toHaveLength(1);
  // A blocked call never dispatched, so it is not counted against the call budget.
  expect(result.calls).toBe(2);
});

test("a manually edited page without input_hash is regenerated and logged as regenerate", async () => {
  const root = vault();
  const pack = loaded({ companies: 1, sources: [{ n: 1, company: 1, text: TEXT(1) }] });
  const provider = new FakeProvider(pack);
  const first = await run(root, pack, provider);
  const page = required(first.pages[0]);
  const edited = read(root, page.path).replace(/^input_hash: .*\n/m, "");
  writeFileSync(path.join(root, page.path), edited);
  const second = await run(root, pack, provider);
  expect(second.pages[0]?.action).toBe("regenerated");
  // The regenerated page has the same input_hash, so the theme page stays unchanged.
  expect(second.pages[1]?.action).toBe("unchanged");
  expect(logLines(root).at(-1)).toBe(`- ${NOW} regenerate ${page.path}`);
  expect(read(root, page.path)).toContain("input_hash:");
});

test("dry run plans every page without calling the provider or writing anything", async () => {
  const root = vault();
  const pack = loaded();
  const provider = new FakeProvider(pack);
  const result = await run(root, pack, provider, { dryRun: true });
  expect(provider.requests).toHaveLength(0);
  expect(result.dry_run).toBe(true);
  expect(result.pages.filter((p) => p.action === "created")).toHaveLength(16);
  expect(result.pages.filter((p) => p.action === "skipped_no_sources")).toHaveLength(1);
  expect(result.calls).toBe(0);
  // A dry run is read-only: not even the wiki layer scaffold is created.
  expect(existsSync(path.join(root, "wiki"))).toBe(false);
  await expect(run(path.join(root, "missing"), pack, provider, { dryRun: true })).rejects.toThrow(
    /invalid_vault_root/,
  );
});

test("a company with several versions of one source is prompted with the newest version only", async () => {
  const root = vault();
  const pack = loaded({
    companies: 1,
    sources: [
      { n: 1, company: 1, text: TEXT(1), version: "1", available_at: "2026-09-01T00:00:00.000Z" },
      {
        n: 1,
        company: 1,
        text: `${TEXT(1)} Restated.`,
        version: "3",
        available_at: "2026-09-02T00:00:00.000Z",
      },
      {
        n: 1,
        company: 1,
        text: `${TEXT(1)} Amended.`,
        version: "2",
        available_at: "2026-09-03T00:00:00.000Z",
      },
    ],
  });
  const provider = new FakeProvider(pack);
  const result = await run(root, pack, provider);
  const first = required(provider.requests[0]);
  expect(parsePrompt(first.prompt).sources).toEqual([{ id: sourceId(1), version: "3" }]);
  const page = required(result.pages[0]);
  const citations = extractCitations(read(root, page.path));
  expect(citations.length).toBeGreaterThan(0);
  expect(citations.every((c) => c.source_version === "3")).toBe(true);
});

test("changing company metadata regenerates the page even when sources are unchanged", async () => {
  const root = vault();
  const pack = loaded({ companies: 1, sources: [{ n: 1, company: 1, text: TEXT(1) }] });
  await run(root, pack, new FakeProvider(pack));
  const raw = JSON.parse(JSON.stringify(pack.pack));
  raw.companies[0].tickers = ["SYN1", "SYN1.B"];
  const { computePackHash } = await import("../../src/wiki/source-pack.ts");
  raw.pack_hash = computePackHash(raw);
  const pack2 = loadSourcePack(raw);
  const provider2 = new FakeProvider(pack2);
  const result = await run(root, pack2, provider2);
  expect(provider2.requests).toHaveLength(2);
  expect(required(result.pages[0]).action).toBe("updated");
  expect(read(root, required(result.pages[0]).path)).toContain("SYN1.B");
});

test("a company keeps its page path when a same-named company leaves the pack", async () => {
  const root = vault();
  const { computePackHash } = await import("../../src/wiki/source-pack.ts");
  const both = JSON.parse(
    JSON.stringify(
      syntheticPack({
        companies: 2,
        sources: [
          { n: 1, company: 1, text: TEXT(1) },
          { n: 2, company: 2, text: TEXT(2) },
        ],
      }),
    ),
  );
  for (const c of both.companies) c.names_en = ["Acme"];
  both.pack_hash = computePackHash(both);
  const pack1 = loadSourcePack(both);
  const first = await run(root, pack1, new FakeProvider(pack1));
  expect(first.pages.map((p) => p.path)).toEqual([
    "wiki/entities/acme.md",
    "wiki/entities/acme-aaaaaaaa.md",
    THEME_PATH,
  ]);
  const acmeBefore = read(root, "wiki/entities/acme.md");
  const onlySecond = JSON.parse(JSON.stringify(both));
  onlySecond.companies = [both.companies[1]];
  onlySecond.sources = [both.sources[1]];
  onlySecond.pack_hash = computePackHash(onlySecond);
  const pack2 = loadSourcePack(onlySecond);
  const provider2 = new FakeProvider(pack2);
  const second = await run(root, pack2, provider2);
  // Company 2 still owns its suffixed page; company 1's page is left alone, not overwritten.
  expect(required(second.pages[0]).path).toBe("wiki/entities/acme-aaaaaaaa.md");
  expect(required(second.pages[0]).action).toBe("unchanged");
  expect(read(root, "wiki/entities/acme.md")).toBe(acmeBefore);
});

test("raising the source text limit regenerates pages", async () => {
  const root = vault();
  const pack = loaded({ companies: 1, sources: [{ n: 1, company: 1, text: TEXT(1) }] });
  await run(root, pack, new FakeProvider(pack), { maxSourceChars: 50 });
  const provider = new FakeProvider(pack);
  const result = await run(root, pack, provider, { maxSourceChars: 5000 });
  expect(provider.requests).toHaveLength(2);
  expect(required(result.pages[0]).action).toBe("updated");
});

test("a page with broken frontmatter but a readable entity_id is regenerated in place, not duplicated", async () => {
  const root = vault();
  const pack = loaded({ companies: 1, sources: [{ n: 1, company: 1, text: TEXT(1) }] });
  const first = await run(root, pack, new FakeProvider(pack));
  const page = required(first.pages[0]);
  writeFileSync(
    path.join(root, page.path),
    read(root, page.path).replace(/^confidence: .*\n/m, ""),
  );
  const second = await run(root, pack, new FakeProvider(pack));
  expect(required(second.pages[0])).toMatchObject({ path: page.path, action: "regenerated" });
  expect(readdirSync(path.join(root, "wiki/entities"))).toEqual([path.basename(page.path)]);
});

test("the theme page is regenerated when upstream page content changes under the same input hash", async () => {
  const root = vault();
  const pack = loaded({ companies: 1, sources: [{ n: 1, company: 1, text: TEXT(1) }] });
  const first = await run(root, pack, new FakeProvider(pack));
  const page = required(first.pages[0]);
  // An owner edits an assertion by hand but keeps the frontmatter intact.
  writeFileSync(
    path.join(root, page.path),
    read(root, page.path).replace("营收同比增长 12%。", "营收同比增长约一成。"),
  );
  const provider = new FakeProvider(pack);
  const second = await run(root, pack, provider);
  expect(required(second.pages[0]).action).toBe("unchanged");
  expect(required(second.pages[1])).toMatchObject({ key: THEME_PAGE_ID, action: "updated" });
  expect(provider.requests).toHaveLength(1);
});

test("revalidates the directory chain at write time: a parent swapped for a symlink during the call is refused", async () => {
  const root = vault();
  const outside = path.join(root, "outside");
  const { symlinkSync, renameSync, mkdirSync } = await import("node:fs");
  mkdirSync(outside);
  const pack = loaded({ companies: 1, sources: [{ n: 1, company: 1, text: TEXT(1) }] });
  const provider = new FakeProvider(pack, () => {
    // While the provider call is pending, wiki/entities becomes a symlink to a foreign directory.
    const entities = path.join(root, "wiki", "entities");
    renameSync(entities, path.join(root, "entities-moved"));
    symlinkSync(outside, entities);
    return {};
  });
  await expect(run(root, pack, provider)).rejects.toThrow(/wiki_write_conflict/);
  expect(readdirSync(outside)).toEqual([]);
  expect(logLines(root)).toHaveLength(1);
});

test("theme evidence keeps every cited version of a source", async () => {
  const root = vault();
  // Version 1 is bound to company 1, version 2 (different text) to company 2.
  const raw = JSON.parse(
    JSON.stringify(
      syntheticPack({
        companies: 2,
        sources: [
          { n: 1, company: 1, text: `${TEXT(1)} Only in version one.`, version: "1" },
          { n: 1, company: 2, text: `${TEXT(1)} Only in version two.`, version: "2" },
        ],
      }),
    ),
  );
  const pack = loadSourcePack(raw);
  const provider = new FakeProvider(pack, (page) => {
    if (page.kind !== "theme") return {};
    return {
      output: {
        confidence: "medium",
        assertions: [
          {
            section: "判断",
            text: "引用版本一。",
            quotes: [{ source_id: sourceId(1), quote: "Only in version one" }],
          },
          {
            section: "判断",
            text: "引用版本二。",
            quotes: [{ source_id: sourceId(1), quote: "Only in version two" }],
          },
        ],
      },
    };
  });
  await run(root, pack, provider);
  const themePrompt = required(provider.requests.at(-1)).prompt;
  expect(parsePrompt(themePrompt).sources).toEqual([
    { id: sourceId(1), version: "1" },
    { id: sourceId(1), version: "2" },
  ]);
  const citations = extractCitations(read(root, THEME_PATH));
  expect(citations.map((c) => c.source_version).sort()).toEqual(["1", "2"]);
  for (const c of citations)
    expect(resolveCitation(pack.text, c)).toMatch(/Only in version (one|two)/);
});

test("assertions whose text is empty after sanitizing do not count and cannot blank an existing page", async () => {
  const root = vault();
  const pack = loaded({ companies: 1, sources: [{ n: 1, company: 1, text: TEXT(1) }] });
  const provider = new FakeProvider(pack, (page) =>
    page.kind === "entity"
      ? {
          output: {
            confidence: "high",
            assertions: [
              {
                section: "概况",
                text: "   ",
                quotes: [{ source_id: sourceId(1), quote: "launched an AI assistant" }],
              },
              {
                section: "概况",
                text: "^[source:fake@1#0-1]",
                quotes: [{ source_id: sourceId(1), quote: "Revenue grew 12%" }],
              },
            ],
          },
        }
      : {},
  );
  const result = await run(root, pack, provider);
  expect(required(result.pages[0])).toMatchObject({
    action: "skipped_no_assertions",
    assertions: 0,
    dropped_quotes: 2,
  });
  expect(readdirSync(path.join(root, "wiki/entities"))).toEqual([]);
});

test("revalidates the vault root itself at write time", async () => {
  const base = vault();
  const { symlinkSync, renameSync, mkdirSync } = await import("node:fs");
  const root = path.join(base, "vault");
  const outside = path.join(base, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  mkdirSync(path.join(outside, "wiki"));
  mkdirSync(path.join(outside, "wiki", "entities"));
  const pack = loaded({ companies: 1, sources: [{ n: 1, company: 1, text: TEXT(1) }] });
  const provider = new FakeProvider(pack, () => {
    // The whole vault is swapped for a symlink to a foreign tree that has a real wiki/entities.
    renameSync(root, path.join(base, "vault-moved"));
    symlinkSync(outside, root);
    return {};
  });
  await expect(run(root, pack, provider)).rejects.toThrow(/wiki_write_conflict/);
  expect(readdirSync(path.join(outside, "wiki", "entities"))).toEqual([]);
});

test("a page edited while the provider call is pending is not overwritten", async () => {
  const root = vault();
  const pack = loaded({ companies: 1, sources: [{ n: 1, company: 1, text: TEXT(1) }] });
  const first = await run(root, pack, new FakeProvider(pack));
  const page = required(first.pages[0]);
  // Force regeneration, then let the owner edit the page while the model is "thinking".
  writeFileSync(
    path.join(root, page.path),
    read(root, page.path).replace(/^input_hash: .*\n/m, ""),
  );
  const provider = new FakeProvider(pack, () => {
    writeFileSync(path.join(root, page.path), `${read(root, page.path)}\n人工补充的一行。\n`);
    return {};
  });
  const second = await run(root, pack, provider);
  expect(required(second.pages[0]).action).toBe("write_conflict");
  expect(read(root, page.path)).toContain("人工补充的一行。");
  expect(logLines(root).filter((l) => l.includes("regenerate"))).toHaveLength(0);
  // A file that appears where none was planned is a conflict as well.
  const root2 = vault();
  const provider2 = new FakeProvider(pack, (p) => {
    if (p.kind === "entity") writeFileSync(path.join(root2, page.path), "# 别人先写了\n");
    return {};
  });
  const third = await run(root2, pack, provider2);
  expect(required(third.pages[0]).action).toBe("write_conflict");
  expect(read(root2, page.path)).toBe("# 别人先写了\n");
});

test("the theme prompt is bounded even when every company page is maximal", async () => {
  const root = vault();
  const long = (i: number) => `${"证".repeat(380)}${String(i).padStart(4, "0")}`;
  const bigText = (c: number) => Array.from({ length: 40 }, (_, i) => long(c * 100 + i)).join("\n");
  const pack = loaded({
    companies: 21,
    sources: Array.from({ length: 21 }, (_, i) => ({
      n: i + 1,
      company: i + 1,
      text: bigText(i + 1),
    })),
  });
  const provider = new FakeProvider(pack, (page) => {
    if (page.kind !== "entity")
      return {
        output: {
          confidence: "medium",
          assertions: [
            {
              section: "判断",
              text: "综合判断。",
              quotes: [{ source_id: sourceId(1), quote: long(100) }],
            },
          ],
        },
      };
    const source = required(page.sources[0]);
    const c = Number(page.key.slice(-2));
    return {
      output: {
        confidence: "high",
        assertions: Array.from({ length: 40 }, (_, i) => ({
          section: "证据",
          text: `断言 ${i}`,
          quotes: [{ source_id: source.id, quote: long(c * 100 + i) }],
        })),
      },
    };
  });
  const result = await run(root, pack, provider, { maxCalls: 100, maxCostUsd: 100 });
  const theme = required(result.pages.find((p) => p.key === THEME_PAGE_ID));
  expect(theme.action).toBe("created");
  const themeRequest = required(provider.requests.at(-1));
  expect(Buffer.byteLength(themeRequest.prompt, "utf8")).toBeLessThanOrEqual(1_500_000);
});

test("refuses to write over a symlink inside wiki/", async () => {
  const root = vault();
  const pack = loaded({ companies: 1, sources: [{ n: 1, company: 1, text: TEXT(1) }] });
  const provider = new FakeProvider(pack);
  const plan = await run(root, pack, provider, { dryRun: true });
  const target = path.join(root, required(plan.pages[0]).path);
  const outside = path.join(root, "outside.md");
  writeFileSync(outside, "keep");
  const { symlinkSync, mkdirSync } = await import("node:fs");
  mkdirSync(path.dirname(target), { recursive: true });
  symlinkSync(outside, target);
  await expect(run(root, pack, provider)).rejects.toThrow(/wiki_write_conflict/);
  expect(readFileSync(outside, "utf8")).toBe("keep");
});
