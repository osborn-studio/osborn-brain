/** WP-B3 lint runner: deterministic checks, WL pair export, WL answer ingestion, report page and
 * `last_lint_at` updates. The only page field it ever changes is `last_lint_at`; the report is a
 * `queries` page; everything else goes to operator-chosen files. Spec:
 * docs/superpowers/specs/2026-09-26-wiki-lint-design.md. */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { assertOwnedPath, lstatOrNull, readExisting } from "../fs.ts";
import { type LoadedSourcePack, WikiGeneratorError } from "../source-pack.ts";
import { type LintFinding, lintChecks } from "./checks.ts";
import { buildWlPairs, pairsDocument } from "./pairs.ts";
import {
  type AcceptanceStats,
  acceptanceStats,
  LINT_GENERATOR,
  LINT_REPORT_PATTERN,
  lintReportPath,
  renderLintReport,
} from "./report.ts";
import {
  buildSuggestions,
  loadWlAnswers,
  queueDocument,
  type RevisionSuggestion,
  type SuggestionStats,
} from "./suggestions.ts";
import { type LoadedVault, loadVault, type WikiPage } from "./vault.ts";

export const WL_MIN_CONFIDENCE = 0.6;

export interface LintRunOptions {
  readonly vaultRoot: string;
  readonly pack: LoadedSourcePack;
  /** YYYY-MM-DD; names the report page. */
  readonly today: string;
  readonly now?: () => string;
  readonly pairsOut?: string;
  readonly wlAnswers?: string;
  readonly queueOut?: string;
  readonly maxNewSources?: number;
  readonly dryRun?: boolean;
}

export interface LintRunResult {
  readonly report: string;
  readonly findings: Record<string, number>;
  readonly pairs: number;
  readonly pairs_exported: number;
  readonly pairs_truncated: number;
  readonly suggestions: number;
  /** Suggestions kept from today's earlier report when this run brought no answers. */
  readonly suggestions_retained: number;
  readonly linted_pages: number;
  /** Pages whose `last_lint_at` uses a YAML form the updater declines to rewrite. */
  readonly last_lint_skipped: number;
  readonly acceptance: AcceptanceStats;
  readonly answers: SuggestionStats | null;
  readonly pack_hash: string;
  readonly dry_run: boolean;
}

const isLintReport = (page: WikiPage) =>
  page.frontmatter.ok &&
  typeof page.frontmatter.frontmatter.generated_by === "string" &&
  page.frontmatter.frontmatter.generated_by.startsWith("brain-wiki-lint/");

function writeAtomic(absPath: string, content: string): void {
  const temporary = `${absPath}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temporary, content, { encoding: "utf8", flag: "wx" });
  renameSync(temporary, absPath);
}

/** Operator files (pairs, queue) are JSON outside the vault: never a note, never under a
 * symlinked parent that resolves into the vault. Checked before any write happens. */
function validateOutputPath(file: string, vaultRoot: string): string {
  if (!path.isAbsolute(file) || file.includes("\0") || !file.endsWith(".json"))
    throw new WikiGeneratorError("invalid_output_path", file);
  let ancestor = path.dirname(file);
  while (lstatOrNull(ancestor) === null) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw new WikiGeneratorError("invalid_output_path", file);
    ancestor = parent;
  }
  const realVault = realpathSync(vaultRoot);
  const realAncestor = realpathSync(ancestor);
  const relative = path.relative(realVault, realAncestor);
  // Only `..` itself or `..<sep>` is traversal; a directory named `..cache` is still inside.
  const traversal = relative === ".." || relative.startsWith(`..${path.sep}`);
  const inside = relative === "" || (!traversal && !path.isAbsolute(relative));
  if (inside) throw new WikiGeneratorError("invalid_output_path", file);
  const stat = lstatOrNull(file);
  if (stat !== null && (stat.isSymbolicLink() || !stat.isFile()))
    throw new WikiGeneratorError("invalid_output_path", file);
  return file;
}

function writeOperatorFile(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** Replace only the `last_lint_at` line inside the frontmatter block, keeping the file's own
 * line endings; body bytes untouched. */
function withLastLintAt(markdown: string, at: string): string | null {
  const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
  if (!markdown.startsWith(`---${eol}`)) return null;
  const closing = markdown.indexOf(`${eol}---${eol}`, 3 + eol.length);
  if (closing === -1) return null;
  const head = markdown.slice(0, closing);
  // Only a plain single-line scalar is rewritten; block scalars and other forms are declined.
  const line = /^last_lint_at: (?:null|~|"[^"\r\n]*"|'[^'\r\n]*'|[0-9][^\r\n]*)$/m;
  if (!line.test(head)) return null;
  const updated = head.replace(line, `last_lint_at: "${at}"`);
  return updated === head ? markdown : updated + markdown.slice(closing);
}

const SUGGESTION_SECTION = /\n## 修订建议\n\n([\s\S]*?)\n\n## 统计\n/;
const CHECKED = /^- \[[xX]\] (接受|误报) `([0-9a-f]{12})`/gm;

/** A same-day rerun never discards owner work: checked review boxes are carried over, and when
 * the rerun brings no answers the previous suggestion section is kept instead of blanked. */
interface SuggestionBlock {
  key: string;
  block: string;
  /** Comparable body: numbering, archive prefix and review marks removed. */
  body: string;
  checked: boolean;
  archived: boolean;
}

/** Suggestion blocks of a report section, in order; several blocks may share a key when a
 * reviewed version was archived and a changed version is current. */
function suggestionBlocks(section: string): SuggestionBlock[] {
  const out: SuggestionBlock[] = [];
  let inArchive = false;
  for (const raw of section.split(/\n\n(?=### )/)) {
    let block = raw;
    if (block.startsWith("### 既往已复核（本期未再出现）")) {
      inArchive = true;
      block = block.replace(/^### 既往已复核（本期未再出现）\n\n/, "");
    }
    const key = /- \[[ xX]\] 接受 `([0-9a-f]{12})`/.exec(block)?.[1];
    if (!key) continue;
    const archived = inArchive || block.startsWith("### 已复核 · ");
    const body = block
      .replace(/^### (?:\d+\. |已复核 · )/, "### ")
      .replace(/^- \[[xX]\] /gm, "- [ ] ");
    out.push({ key, block, body, checked: /^- \[[xX]\] /m.test(block), archived });
  }
  return out;
}

function mergeReport(fresh: string, existingRaw: string, keepSuggestions: boolean): string {
  // Reports may have been saved with CRLF by an editor; match on normalized text.
  const existing = existingRaw.replace(/\r\n/g, "\n");
  let merged = fresh;
  const previousSection = SUGGESTION_SECTION.exec(existing)?.[1] ?? "";
  if (keepSuggestions) {
    const current = SUGGESTION_SECTION.exec(fresh);
    if (previousSection !== "" && current?.[1] !== undefined)
      merged = merged.replace(current[0], () => `\n## 修订建议\n\n${previousSection}\n\n## 统计\n`);
  }
  const previous = suggestionBlocks(previousSection);
  const current = suggestionBlocks(SUGGESTION_SECTION.exec(merged)?.[1] ?? "").filter(
    (b) => !b.archived,
  );
  const archived: string[] = [];
  const seenArchive = new Set<string>();
  for (const old of previous) {
    if (!old.checked) continue;
    const match = current.find((b) => b.key === old.key && b.body === old.body);
    if (match && !old.archived) {
      // Same current suggestion (same wording and verdict): the owner's decision carries over,
      // applied inside that block only so a same-key archived version cannot leak marks.
      let updated = match.block;
      for (const mark of old.block.matchAll(CHECKED))
        updated = updated.replace(
          `- [ ] ${mark[1]} \`${mark[2]}\``,
          () => `- [x] ${mark[1]} \`${mark[2]}\``,
        );
      merged = merged.replace(match.block, () => updated);
      continue;
    }
    // Reviewed suggestions that vanished or changed are archived with their marks, never
    // deleted; a changed suggestion starts unreviewed. Each reviewed version is archived once.
    const entry = old.block.replace(/^### \d+\. /, "### 已复核 · ");
    // Already present (a kept section carried the archive along) or already queued: once only.
    if (seenArchive.has(entry) || merged.includes(entry)) continue;
    seenArchive.add(entry);
    archived.push(entry);
  }
  if (archived.length > 0)
    merged = merged.replace(
      /\n\n## 统计\n/,
      () => `\n\n### 既往已复核（本期未再出现）\n\n${archived.join("\n\n")}\n\n## 统计\n`,
    );
  return merged;
}

export async function runWikiLint(options: LintRunOptions): Promise<LintRunResult> {
  const now = options.now ?? (() => new Date().toISOString());
  const dryRun = options.dryRun === true;
  const maxNewSources = options.maxNewSources ?? 5;
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(options.today) ||
    !Number.isSafeInteger(maxNewSources) ||
    maxNewSources <= 0
  )
    throw new WikiGeneratorError("pack_schema", "lint options");
  const full = loadVault(options.vaultRoot);
  if (options.pairsOut !== undefined) validateOutputPath(options.pairsOut, full.vaultRoot);
  if (options.queueOut !== undefined) validateOutputPath(options.queueOut, full.vaultRoot);
  // Two outputs, or an output and the answers input, must never be the same file.
  const canonical = (file: string) => {
    try {
      return realpathSync(file);
    } catch {
      return path.resolve(file);
    }
  };
  const outputs = [options.pairsOut, options.queueOut].filter((f): f is string => f !== undefined);
  const seen = new Set<string>();
  for (const file of outputs) {
    const key = canonical(file);
    if (seen.has(key) || (options.wlAnswers !== undefined && key === canonical(options.wlAnswers)))
      throw new WikiGeneratorError("invalid_output_path", file);
    seen.add(key);
  }
  const reports = full.pages.filter(isLintReport);
  const vault: LoadedVault = { ...full, pages: full.pages.filter((p) => !isLintReport(p)) };
  const findings: LintFinding[] = lintChecks(vault, options.pack, { linkTargetsFrom: full });
  const pairs = buildWlPairs(vault, options.pack, { maxNewSources });
  const at = now();

  let suggestions: RevisionSuggestion[] = [];
  let answerStats: SuggestionStats | null = null;
  if (options.wlAnswers !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(options.wlAnswers, "utf8"));
    } catch {
      throw new WikiGeneratorError("answers_schema", "unreadable answers file");
    }
    const built = buildSuggestions(pairs, loadWlAnswers(parsed), {
      minConfidence: WL_MIN_CONFIDENCE,
    });
    suggestions = built.suggestions;
    answerStats = built.stats;
  }

  const reportPath = lintReportPath(options.today);
  // Every existing report counts, including today's: its marks survive a same-day rerun.
  const previous = reports.filter((p) => LINT_REPORT_PATTERN.test(path.posix.basename(p.path)));
  const acceptance = acceptanceStats(previous.map((p) => p.markdown));
  const sameDay = reports.find((p) => p.path === reportPath) ?? null;
  const hasSuggestions = (markdown: string) =>
    /^- \[[ xX]\] 接受 `/m.test(markdown.replace(/\r\n/g, "\n"));
  // A same-day rerun without answers keeps the earlier suggestions: their provenance
  // (frontmatter sources) and count must survive in the re-rendered report as well.
  const keepPrevious =
    sameDay !== null && options.wlAnswers === undefined && hasSuggestions(sameDay.markdown);
  const previousSources =
    sameDay?.frontmatter.ok && Array.isArray(sameDay.frontmatter.frontmatter.sources)
      ? sameDay.frontmatter.frontmatter.sources.filter((v): v is string => typeof v === "string")
      : [];
  // Provenance is additive within a day: sources of any earlier same-day suggestion stay listed,
  // because reviewed suggestions that vanish from the fresh results are archived, not deleted.
  const retained = keepPrevious
    ? {
        sources: previousSources,
        count: [
          ...(sameDay?.markdown ?? "").replace(/\r\n/g, "\n").matchAll(/^- \[[ xX]\] 接受 `/gm),
        ].length,
      }
    : { sources: previousSources, count: 0 };
  const fresh = renderLintReport({
    date: options.today,
    generated_at: at,
    pack_hash: options.pack.pack.pack_hash,
    findings,
    pairs: pairs.length,
    suggestions,
    stats: answerStats,
    previous: acceptance,
    retained,
  });
  const report = sameDay === null ? fresh : mergeReport(fresh, sameDay.markdown, keepPrevious);
  const pairsDoc = pairsDocument(pairs, options.pack, at);
  const counts: Record<string, number> = {};
  for (const f of findings) counts[f.code] = (counts[f.code] ?? 0) + 1;
  const linted = vault.pages.filter((p) => p.frontmatter.ok);
  let lastLintSkipped = 0;

  if (!dryRun) {
    // Before writing anything: only a lint-owned report, unchanged since it was read, may be
    // replaced. An owner page or a damaged report at today's path fails the whole run untouched.
    const reportAbs = assertOwnedPath(vault.vaultRoot, reportPath);
    const current = readExisting(reportAbs, reportPath);
    if (current !== null && (sameDay === null || current !== sameDay.markdown))
      throw new WikiGeneratorError("wiki_write_conflict", reportPath);
    // The log must be appendable before any change is made, or changes would go unlogged.
    const logPath = assertOwnedPath(vault.vaultRoot, "wiki/log.md");
    const logStat = lstatOrNull(logPath);
    if (logStat === null || logStat.isSymbolicLink() || !logStat.isFile())
      throw new WikiGeneratorError("wiki_write_conflict", "wiki/log.md");
    // Open for append now, so an unwritable log fails the run before anything changes, and
    // log each write as it happens: a later failure never leaves an unlogged change behind.
    let logFd: number;
    try {
      logFd = openSync(logPath, "a");
    } catch {
      throw new WikiGeneratorError("wiki_write_conflict", "wiki/log.md");
    }
    const logLine = (line: string) => {
      writeSync(logFd, line, null, "utf8");
    };
    try {
      writeSync(logFd, "", null, "utf8");
    } catch {
      closeSync(logFd);
      throw new WikiGeneratorError("wiki_write_conflict", "wiki/log.md");
    }
    try {
      if (options.pairsOut !== undefined) writeOperatorFile(options.pairsOut, pairsDoc);
      if (options.queueOut !== undefined && options.wlAnswers !== undefined)
        writeOperatorFile(options.queueOut, queueDocument(suggestions, at));
      for (const page of linted) {
        const updated = withLastLintAt(page.markdown, at);
        if (updated === null) {
          lastLintSkipped += 1;
          continue;
        }
        if (updated === page.markdown) continue;
        const absPath = assertOwnedPath(vault.vaultRoot, page.path);
        // Refuse if the page changed since it was read: never overwrite an owner edit.
        if (readExisting(absPath, page.path) !== page.markdown)
          throw new WikiGeneratorError("wiki_write_conflict", page.path);
        writeAtomic(absPath, updated);
        logLine(`- ${at} lint ${page.path}\n`);
      }
      if (current !== report) {
        writeAtomic(reportAbs, report);
        logLine(`- ${at} lint-report ${reportPath}\n`);
      }
    } finally {
      closeSync(logFd);
    }
  }

  return {
    report: reportPath,
    findings: counts,
    pairs: pairs.length,
    pairs_exported: pairsDoc.pairs.length,
    pairs_truncated: pairsDoc.truncated,
    suggestions: suggestions.length,
    suggestions_retained: retained.count,
    linted_pages: linted.length,
    last_lint_skipped: lastLintSkipped,
    acceptance,
    answers: answerStats,
    pack_hash: options.pack.pack.pack_hash,
    dry_run: dryRun,
  };
}

export { LINT_GENERATOR };
