/** WP-B2 wiki page generator: plans company and theme pages from an Alpha source pack, asks
 * the existing PipelineProvider for assertions with verbatim quotes, mints byte-span
 * citations, and writes pages atomically under `<vault>/wiki/`. Idempotent by `input_hash`.
 * Spec: docs/superpowers/specs/2026-09-26-wiki-page-generator-design.md.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import outputSchema from "../../config/wiki-page-output.schema.json" with { type: "json" };
import {
  type PipelineProvider,
  PROVIDER_DEFAULTS,
  type ProviderEnvelope,
  type ProviderRequest,
  strictOutputValidator,
} from "../local-console/provider.ts";
import { byteSpan, type Citation, extractCitations, resolveCitation } from "./citations.ts";
import { initWikiLayer, validateVaultRoot, WikiLayerError, type WikiPageKind } from "./layout.ts";
import {
  CONFIDENCES,
  type Confidence,
  ENTITY_SECTIONS,
  inputHash,
  type RenderedAssertion,
  readEntityId,
  readPageState,
  renderEntityPage,
  renderThemePage,
  sanitizeAssertionText,
  slugFor,
  THEME_SECTIONS,
} from "./pages.ts";
import { entityPrompt, type ThemeCompanyInput, type ThemeSnippet, themePrompt } from "./prompt.ts";
import {
  bySourceTime,
  type LoadedSourcePack,
  type PackCompany,
  type PackSource,
  WikiGeneratorError,
} from "./source-pack.ts";

export const THEME_PAGE_ID = "theme_financial_securities_ai";
export const THEME_TITLE = "金融证券 AI 应用";
export const THEME_PATH = "wiki/themes/financial-securities-ai.md";

export type PageAction =
  | "created"
  | "updated"
  | "regenerated"
  | "unchanged"
  | "skipped_no_sources"
  | "skipped_no_assertions"
  | "budget_exhausted"
  | "blocked"
  | "failed"
  | "write_conflict";

export interface PageResult {
  readonly path: string;
  readonly kind: WikiPageKind;
  readonly key: string;
  readonly action: PageAction;
  readonly error_class: ProviderEnvelope["error_class"];
  readonly assertions: number;
  readonly dropped_quotes: number;
}

export interface GenerateResult {
  readonly pages: PageResult[];
  readonly calls: number;
  readonly cost_usd_reported: number;
  readonly cost_usd_assumed: number;
  readonly pack_hash: string;
  readonly dry_run: boolean;
}

export interface GenerateOptions {
  readonly vaultRoot: string;
  readonly pack: LoadedSourcePack;
  readonly provider: PipelineProvider;
  readonly model?: string;
  readonly now?: () => string;
  readonly dryRun?: boolean;
  readonly maxCalls?: number;
  readonly maxCostUsd?: number;
  readonly perCallBudgetUsd?: number;
  readonly maxSourcesPerPage?: number;
  readonly maxSourceChars?: number;
}

/** Theme evidence bounds: halved/decremented until the prompt fits the provider input limit. */
const THEME_MAX_ASSERTIONS_PER_COMPANY = 12;
const THEME_MAX_SNIPPETS_PER_SOURCE = 4;
const THEME_SNIPPET_CHARS = 400;
const THEME_PROMPT_MAX_BYTES = 1_400_000;

const DEFAULTS = Object.freeze({
  maxCalls: 30,
  maxCostUsd: 1,
  perCallBudgetUsd: 0.2,
  maxSourcesPerPage: 12,
  maxSourceChars: 24_000,
  minBudgetUsd: 0.01,
});

interface ModelQuote {
  source_id: string;
  quote: string;
}
interface ModelAssertion {
  section: string;
  text: string;
  quotes: ModelQuote[];
}
interface ModelOutput {
  assertions: ModelAssertion[];
  confidence: Confidence;
}
const validateOutput = strictOutputValidator(outputSchema);

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function crockford26(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < 26) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
    if (out.length === 26) break;
  }
  return out;
}
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest();

/** Deterministic request identity: same page and same input hash → same ids. */
export function requestIds(kind: WikiPageKind, key: string, hash: string, now: string) {
  const canonical = crockford26(sha256(`wiki:${kind}:${key}`));
  const variant = "89ab"[Number.parseInt(hash[16] ?? "0", 16) % 4];
  return {
    canonical_id: `cnt_${canonical}`,
    version_id: `ver_${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`,
    run_id: `run_wiki_${now.replace(/[^0-9]/g, "")}`,
    trace_id: `trc_wiki_${canonical}_${hash.slice(0, 12)}`,
  };
}

interface Plan {
  kind: WikiPageKind;
  key: string;
  relPath: string;
  absPath: string;
  hash: string;
  existing: string | null;
  action: "created" | "updated" | "regenerated" | "unchanged";
}

function lstatOrNull(file: string) {
  try {
    return lstatSync(file);
  } catch {
    return null;
  }
}

/** Existing page content, or null when absent. Anything but a regular file is a conflict. */
function readExisting(absPath: string, relPath: string): string | null {
  const stat = lstatOrNull(absPath);
  if (stat === null) return null;
  if (stat.isSymbolicLink() || !stat.isFile())
    throw new WikiGeneratorError("wiki_write_conflict", relPath);
  return readFileSync(absPath, "utf8");
}

function planFor(
  kind: WikiPageKind,
  key: string,
  relPath: string,
  vaultRoot: string,
  hash: string,
): Plan {
  const absPath = path.join(vaultRoot, relPath);
  const existing = readExisting(absPath, relPath);
  const state = existing === null ? null : readPageState(kind, existing);
  const action: Plan["action"] =
    existing === null
      ? "created"
      : state === null
        ? "regenerated"
        : state.input_hash === hash
          ? "unchanged"
          : "updated";
  return { kind, key, relPath, absPath, hash, existing, action };
}

/** Every directory on the way to `relPath` must be a real directory (no symlinks), checked at
 * the moment of writing: the vault is shared and may change while a provider call is pending. */
function assertOwnedPath(vaultRoot: string, relPath: string): string {
  // The root itself first: a vault swapped for a symlink would make every descendant check
  // pass against a foreign tree.
  const rootStat = lstatOrNull(vaultRoot);
  let realRoot: string;
  try {
    realRoot = realpathSync(vaultRoot);
  } catch {
    throw new WikiGeneratorError("wiki_write_conflict", relPath);
  }
  if (
    rootStat === null ||
    rootStat.isSymbolicLink() ||
    !rootStat.isDirectory() ||
    realRoot !== path.resolve(vaultRoot)
  )
    throw new WikiGeneratorError("wiki_write_conflict", relPath);
  const parts = relPath.split("/");
  let current = vaultRoot;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    const stat = lstatOrNull(current);
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory())
      throw new WikiGeneratorError("wiki_write_conflict", relPath);
  }
  return path.join(current, parts[parts.length - 1] ?? "");
}

/** Atomic write; false when the page changed since planning (owner edit or another generator),
 * in which case nothing is written. Structural conflicts (symlinks) still throw. */
function writePage(plan: Plan, vaultRoot: string, content: string): boolean {
  // Re-check the whole chain at write time: planning happened before the provider call.
  const absPath = assertOwnedPath(vaultRoot, plan.relPath);
  if (readExisting(absPath, plan.relPath) !== plan.existing) return false;
  const temporary = `${absPath}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temporary, content, { encoding: "utf8", flag: "wx" });
  renameSync(temporary, absPath);
  return true;
}

function appendLog(vaultRoot: string, line: string): void {
  const logPath = assertOwnedPath(vaultRoot, "wiki/log.md");
  const stat = lstatOrNull(logPath);
  if (stat === null || stat.isSymbolicLink() || !stat.isFile())
    throw new WikiGeneratorError("wiki_write_conflict", "wiki/log.md");
  appendFileSync(logPath, line, "utf8");
}

const LOG_VERB: Record<Plan["action"], string> = {
  created: "generate",
  updated: "update",
  regenerated: "regenerate",
  unchanged: "unchanged",
};

/** Pages already in `wiki/entities`, keyed by their frontmatter `entity_id`: a company keeps
 * its path for as long as its page exists, whatever other companies join or leave the pack. */
function existingEntityPaths(vaultRoot: string): {
  byEntity: Map<string, string>;
  slugs: Set<string>;
} {
  const byEntity = new Map<string, string>();
  const slugs = new Set<string>();
  const dir = path.join(vaultRoot, "wiki", "entities");
  const stat = lstatOrNull(dir);
  if (stat === null || !stat.isDirectory()) return { byEntity, slugs };
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".md")) continue;
    slugs.add(name.slice(0, -3));
    // Anything but a regular file inside the owned area is tampering: fail closed.
    const file = lstatOrNull(path.join(dir, name));
    if (file === null || file.isSymbolicLink() || !file.isFile())
      throw new WikiGeneratorError("wiki_write_conflict", `wiki/entities/${name}`);
    const entityId = readEntityId(readFileSync(path.join(dir, name), "utf8"));
    if (entityId !== null && !byEntity.has(entityId))
      byEntity.set(entityId, `wiki/entities/${name}`);
  }
  return { byEntity, slugs };
}

/** Body lines that carry citations, with the citations stripped from the text. */
function pageAssertions(markdown: string): { text: string; citations: Citation[] }[] {
  const close = markdown.indexOf("\n---\n", 4);
  const body = close === -1 ? markdown : markdown.slice(close + 5);
  return body
    .split("\n")
    .map((line) => ({
      text: line.replace(/\^\[source:[^\]]*\]/g, "").trim(),
      citations: extractCitations(line),
    }))
    .filter((entry) => entry.citations.length > 0 && entry.text !== "");
}

export async function generateWiki(options: GenerateOptions): Promise<GenerateResult> {
  const now = options.now ?? (() => new Date().toISOString());
  const model = options.model ?? PROVIDER_DEFAULTS.model;
  const dryRun = options.dryRun === true;
  const limits = {
    maxCalls: options.maxCalls ?? DEFAULTS.maxCalls,
    maxCostUsd: options.maxCostUsd ?? DEFAULTS.maxCostUsd,
    perCall: options.perCallBudgetUsd ?? DEFAULTS.perCallBudgetUsd,
    maxSources: options.maxSourcesPerPage ?? DEFAULTS.maxSourcesPerPage,
    maxChars: options.maxSourceChars ?? DEFAULTS.maxSourceChars,
  };
  for (const [name, value] of Object.entries(limits))
    if (!Number.isFinite(value) || value <= 0)
      throw new WikiGeneratorError("pack_schema", `limit ${name}`);

  let vaultRoot: string;
  try {
    if (dryRun) {
      // A dry run is read-only: validate the vault, but never scaffold the wiki layer.
      vaultRoot = validateVaultRoot(options.vaultRoot);
      const wikiStat = lstatOrNull(path.join(vaultRoot, "wiki"));
      if (wikiStat !== null && (!wikiStat.isDirectory() || wikiStat.isSymbolicLink()))
        throw new WikiGeneratorError("wiki_root_conflict");
    } else {
      vaultRoot = path.dirname(initWikiLayer({ vaultRoot: options.vaultRoot, now }).wiki_root);
    }
  } catch (error) {
    if (error instanceof WikiLayerError) throw new WikiGeneratorError(error.code);
    throw error;
  }
  const { pack } = options;
  const pages: PageResult[] = [];
  const budget = { calls: 0, reported: 0, assumed: 0 };

  const result = (plan: Plan, action: PageAction, extra: Partial<PageResult> = {}): PageResult => ({
    path: plan.relPath,
    kind: plan.kind,
    key: plan.key,
    action,
    error_class: null,
    assertions: 0,
    dropped_quotes: 0,
    ...extra,
  });

  function remainingBudget(): number | null {
    if (budget.calls >= limits.maxCalls) return null;
    const remaining = limits.maxCostUsd - budget.reported - budget.assumed;
    if (remaining < DEFAULTS.minBudgetUsd) return null;
    return Math.min(limits.perCall, remaining);
  }

  async function call(plan: Plan, prompt: string, maxBudgetUsd: number) {
    const ids = requestIds(plan.kind, plan.key, plan.hash, now());
    const request: ProviderRequest = {
      operation: "synthesize",
      ...ids,
      input_hash: createHash("sha256").update(prompt, "utf8").digest("hex"),
      prompt,
      policy: { sensitivity: "public", provider_policy: "cloud_allowed" },
      redactionApplied: false,
      maxBudgetUsd,
      model,
    };
    const execution = await options.provider.execute(request, { onDispatch() {} });
    const { envelope } = execution;
    if (execution.dispatched) {
      budget.calls += 1;
      if (envelope.cost_basis === "reported" && typeof envelope.cost_usd === "number")
        budget.reported += envelope.cost_usd;
      else budget.assumed += maxBudgetUsd;
    }
    return envelope;
  }

  /** Ground model assertions: keep only allowed sections, non-empty text and byte-locatable
   * quotes. A quote names a source id; every cited version of that id is tried in order. */
  function ground(
    output: ModelOutput,
    sections: readonly string[],
    sourcesFor: (id: string) => readonly PackSource[],
  ): { assertions: RenderedAssertion[]; dropped: number } {
    const assertions: RenderedAssertion[] = [];
    let dropped = 0;
    for (const assertion of output.assertions) {
      const text = sanitizeAssertionText(assertion.text);
      if (!sections.includes(assertion.section) || text === "") {
        dropped += assertion.quotes.length;
        continue;
      }
      const citations: Citation[] = [];
      for (const quote of assertion.quotes) {
        let located: Citation | null = null;
        for (const source of sourcesFor(quote.source_id)) {
          const span = byteSpan(source.raw_text, quote.quote);
          if (span) {
            located = { source_id: source.id, source_version: source.source_version, ...span };
            break;
          }
        }
        if (located) citations.push(located);
        else dropped += 1;
      }
      if (citations.length > 0) assertions.push({ section: assertion.section, text, citations });
    }
    return { assertions, dropped };
  }

  async function generate(
    plan: Plan,
    prompt: string,
    sections: readonly string[],
    sourcesFor: (id: string) => readonly PackSource[],
    render: (assertions: RenderedAssertion[], confidence: Confidence, hash: string) => string,
  ): Promise<PageResult> {
    if (plan.action === "unchanged") return result(plan, "unchanged");
    if (dryRun) return result(plan, plan.action);
    const maxBudgetUsd = remainingBudget();
    if (maxBudgetUsd === null) return result(plan, "budget_exhausted");
    const envelope = await call(plan, prompt, maxBudgetUsd);
    if (envelope.status !== "succeeded")
      return result(plan, envelope.status === "blocked" ? "blocked" : "failed", {
        error_class: envelope.error_class ?? "unknown_outcome",
      });
    const output = envelope.output as unknown;
    if (!validateOutput(output)) return result(plan, "failed", { error_class: "invalid_schema" });
    const modelOutput = output as unknown as ModelOutput;
    if (!CONFIDENCES.includes(modelOutput.confidence))
      return result(plan, "failed", { error_class: "invalid_schema" });
    const { assertions, dropped } = ground(modelOutput, sections, sourcesFor);
    if (assertions.length === 0)
      return result(plan, "skipped_no_assertions", { dropped_quotes: dropped });
    if (!writePage(plan, vaultRoot, render(assertions, modelOutput.confidence, plan.hash)))
      return result(plan, "write_conflict", {
        assertions: assertions.length,
        dropped_quotes: dropped,
      });
    appendLog(vaultRoot, `- ${now()} ${LOG_VERB[plan.action]} ${plan.relPath}\n`);
    return result(plan, plan.action, { assertions: assertions.length, dropped_quotes: dropped });
  }

  // Phase 1: company pages.
  const existing = existingEntityPaths(vaultRoot);
  const taken = new Set<string>(existing.slugs);
  const entityPlans: { plan: Plan; company: PackCompany }[] = [];
  const companies = [...pack.pack.companies].sort((a, b) => a.entity_id.localeCompare(b.entity_id));
  for (const company of companies) {
    let relPath = existing.byEntity.get(company.entity_id);
    if (relPath === undefined) {
      const slug = slugFor(company, taken);
      taken.add(slug);
      relPath = `wiki/entities/${slug}.md`;
    }
    // One version per source id (the newest), then the most recent sources up to the cap.
    const latest = new Map<string, PackSource>();
    for (const source of pack.sourcesFor(company.entity_id)) {
      const current = latest.get(source.id);
      if (!current || Number(source.source_version) > Number(current.source_version))
        latest.set(source.id, source);
    }
    const selected = [...latest.values()].sort(bySourceTime).slice(-limits.maxSources);
    if (selected.length === 0) {
      pages.push({
        path: relPath,
        kind: "entities",
        key: company.entity_id,
        action: "skipped_no_sources",
        error_class: null,
        assertions: 0,
        dropped_quotes: 0,
      });
      continue;
    }
    const hash = inputHash({
      kind: "entities",
      key: company.entity_id,
      sources: selected.map((s) => `${s.id}@${s.source_version}`),
      model,
      subject: {
        names_en: company.names_en,
        names_zh: company.names_zh,
        aliases: company.aliases,
        home_market: company.home_market,
        lei: company.lei,
        tickers: company.tickers,
        limits: { maxSources: limits.maxSources, maxChars: limits.maxChars },
      },
    });
    const plan = planFor("entities", company.entity_id, relPath, vaultRoot, hash);
    const byId = new Map(selected.map((s) => [s.id, s]));
    const page = await generate(
      plan,
      entityPrompt({ company, sources: selected, maxSourceChars: limits.maxChars }),
      ENTITY_SECTIONS,
      (id) => {
        const source = byId.get(id);
        return source ? [source] : [];
      },
      (assertions, confidence, input_hash) =>
        renderEntityPage({ company, assertions, confidence, generated_at: now(), input_hash }),
    );
    pages.push(page);
    const willExist = dryRun
      ? page.action !== "skipped_no_assertions"
      : page.action === "unchanged" ||
        page.action === "created" ||
        page.action === "updated" ||
        page.action === "regenerated";
    if (willExist) entityPlans.push({ plan, company });
  }

  // Phase 2: theme page over the company pages that exist (or, in a dry run, would exist).
  // Evidence is bounded deterministically so the prompt always fits the provider input limit.
  const collected: { company: PackCompany; assertions: ReturnType<typeof pageAssertions> }[] = [];
  for (const { plan, company } of entityPlans) {
    const markdown =
      dryRun && plan.action !== "unchanged" ? null : readExisting(plan.absPath, plan.relPath);
    if (markdown === null) continue;
    collected.push({ company, assertions: pageAssertions(markdown) });
  }
  const citedByOrder = (a: PackSource, b: PackSource) =>
    a.id.localeCompare(b.id) || Number(a.source_version) - Number(b.source_version);
  function themeInputs(perCompany: number, perSource: number) {
    const upstream: ThemeCompanyInput[] = [];
    const evidence: { entity_id: string; assertions: unknown[] }[] = [];
    // Cited sources keyed by id@version: two company pages may cite different versions of one id.
    const cited = new Map<string, PackSource>();
    const snippets = new Map<string, string[]>();
    for (const { company, assertions: all } of collected) {
      const assertions = all.slice(0, perCompany);
      upstream.push({ company, assertions: assertions.map((a) => a.text) });
      evidence.push({
        entity_id: company.entity_id,
        assertions: assertions.map((a) => ({ text: a.text, citations: a.citations })),
      });
      for (const assertion of assertions)
        for (const citation of assertion.citations) {
          const source = pack.source(citation.source_id, citation.source_version);
          const text = resolveCitation(pack.text, citation);
          if (!source || text === null) continue;
          const key = `${source.id}@${source.source_version}`;
          cited.set(key, source);
          const list = snippets.get(key) ?? [];
          const snippet = text.slice(0, THEME_SNIPPET_CHARS);
          if (!list.includes(snippet) && list.length < perSource) list.push(snippet);
          snippets.set(key, list);
        }
    }
    const citedVersions = new Map<string, PackSource[]>();
    for (const source of [...cited.values()].sort(citedByOrder))
      citedVersions.set(source.id, [...(citedVersions.get(source.id) ?? []), source]);
    const themeSnippets: ThemeSnippet[] = [...cited.values()].sort(citedByOrder).map((source) => ({
      source,
      snippets: snippets.get(`${source.id}@${source.source_version}`) ?? [],
    }));
    const prompt = themePrompt({
      page_id: THEME_PAGE_ID,
      title: THEME_TITLE,
      companies: upstream,
      snippets: themeSnippets,
    });
    return { evidence, citedVersions, themeSnippets, prompt, perCompany, perSource };
  }
  let perCompany = THEME_MAX_ASSERTIONS_PER_COMPANY;
  let perSource = THEME_MAX_SNIPPETS_PER_SOURCE;
  let theme = themeInputs(perCompany, perSource);
  while (
    Buffer.byteLength(theme.prompt, "utf8") > THEME_PROMPT_MAX_BYTES &&
    (perCompany > 1 || perSource > 1)
  ) {
    if (perCompany > 1) perCompany = Math.ceil(perCompany / 2);
    else perSource -= 1;
    theme = themeInputs(perCompany, perSource);
  }
  if (entityPlans.length === 0) {
    pages.push({
      path: THEME_PATH,
      kind: "themes",
      key: THEME_PAGE_ID,
      action: "skipped_no_sources",
      error_class: null,
      assertions: 0,
      dropped_quotes: 0,
    });
  } else {
    // The theme depends on what the company pages actually say, not only on their inputs:
    // the same input hash can carry different assertions after a manual edit or regeneration.
    const themeHash = inputHash({
      kind: "themes",
      key: THEME_PAGE_ID,
      sources: entityPlans.map((e) => e.plan.hash),
      model,
      subject: {
        upstream: theme.evidence,
        snippets: theme.themeSnippets.map((s) => [
          `${s.source.id}@${s.source.source_version}`,
          s.snippets,
        ]),
        limits: {
          maxSources: limits.maxSources,
          maxChars: limits.maxChars,
          perCompany: theme.perCompany,
          perSource: theme.perSource,
        },
      },
    });
    const plan = planFor("themes", THEME_PAGE_ID, THEME_PATH, vaultRoot, themeHash);
    pages.push(
      await generate(
        plan,
        theme.prompt,
        THEME_SECTIONS,
        // Newest cited version first, so a quote present in several versions lands on the latest.
        (id) => [...(theme.citedVersions.get(id) ?? [])].reverse(),
        (assertions, confidence, input_hash) =>
          renderThemePage({
            page_id: THEME_PAGE_ID,
            title: THEME_TITLE,
            assertions,
            confidence,
            generated_at: now(),
            input_hash,
          }),
      ),
    );
  }

  return {
    pages,
    calls: budget.calls,
    cost_usd_reported: budget.reported,
    cost_usd_assumed: budget.assumed,
    pack_hash: pack.pack.pack_hash,
    dry_run: dryRun,
  };
}
