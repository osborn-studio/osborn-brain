/** The lint report is a `queries` page: findings, revision suggestions with owner review boxes,
 * and statistics including acceptance rates parsed from earlier reports. Pure rendering. */
import { stringify } from "yaml";
import type { LintFinding } from "./checks.ts";
import type { RevisionSuggestion, SuggestionStats } from "./suggestions.ts";

export const LINT_GENERATOR = "brain-wiki-lint/1.0";
export const LINT_REPORT_DIR = "wiki/queries";
export const lintReportPath = (date: string) => `${LINT_REPORT_DIR}/lint-${date}.md`;
export const LINT_REPORT_PATTERN = /^lint-\d{4}-\d{2}-\d{2}\.md$/;

export interface ReviewMarks {
  accepted: number;
  false_positive: number;
  pending: number;
  conflicting: number;
}
export interface AcceptanceStats extends ReviewMarks {
  acceptance_rate: number | null;
  false_positive_rate: number | null;
}

/** Citations are rendered as plain `source:<id>@<v>#<span>` text: identifiable, but never a
 * citation token on the report page itself. */
const CITATION_TOKEN = /\^\[source:([^\]]*)\]/g;
const cell = (text: string | null) =>
  (text ?? "")
    .replace(CITATION_TOKEN, "`source:$1`")
    .replace(/\|/g, "\\|")
    .replace(/\s+/g, " ")
    .trim() || "-";
const pct = (value: number | null) => (value === null ? "n/a" : `${Math.round(value * 100)}%`);
const key = (s: RevisionSuggestion) => s.idempotency_key.slice(0, 12);

export function renderLintReport(input: {
  date: string;
  generated_at: string;
  pack_hash: string;
  findings: readonly LintFinding[];
  pairs: number;
  suggestions: readonly RevisionSuggestion[];
  stats: SuggestionStats | null;
  previous: ReviewMarks;
  /** Suggestions carried over from today's earlier report (rerun without answers). */
  retained?: { sources: readonly string[]; count: number };
}): string {
  const retained = input.retained ?? { sources: [], count: 0 };
  const sources = [
    ...new Set([...input.suggestions.flatMap((s) => s.source_version_ids), ...retained.sources]),
  ].sort();
  const frontmatter = stringify(
    {
      page_id: `lint_${input.date}`,
      sources,
      confidence: "low",
      generated_by: LINT_GENERATOR,
      generated_at: input.generated_at,
      last_lint_at: null,
      pack_hash: input.pack_hash,
    },
    { defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "PLAIN", lineWidth: 0 },
  );
  const byCode = new Map<string, number>();
  for (const f of input.findings) byCode.set(f.code, (byCode.get(f.code) ?? 0) + 1);
  const findings =
    input.findings.length === 0
      ? "无发现。"
      : [
          "| code | 页面 | 位置 | 说明 |",
          "|---|---|---|---|",
          ...input.findings.map(
            (f) => `| \`${f.code}\` | ${cell(f.page)} | ${cell(f.location)} | ${cell(f.detail)} |`,
          ),
        ].join("\n");
  const suggestions =
    input.suggestions.length === 0
      ? "本期无修订建议。"
      : input.suggestions
          .map(
            (s, i) =>
              `### ${i + 1}. ${cell(s.dispute_scope)}\n\n${cell(s.text)}\n\n- [ ] 接受 \`${key(s)}\`\n- [ ] 误报 \`${key(s)}\``,
          )
          .join("\n\n");
  const total = input.previous.accepted + input.previous.false_positive;
  const acceptance = total === 0 ? null : input.previous.accepted / total;
  const falsePositive = total === 0 ? null : input.previous.false_positive / total;
  const stats = [
    `- 发现：${input.findings.length}${
      byCode.size
        ? `（${[...byCode.entries()]
            .sort()
            .map(([c, n]) => `${c} ${n}`)
            .join("、")}）`
        : ""
    }`,
    `- WL 候选对：${input.pairs}`,
    input.stats
      ? `- WL 答案：已答 ${input.stats.answered}、未答 ${input.stats.unanswered}、弃权 ${input.stats.abstained}、低于阈值 ${input.stats.below_threshold}；矛盾 ${input.stats.contradicts}、被取代 ${input.stats.superseded}、一致 ${input.stats.consistent}、无关 ${input.stats.unrelated}；成本 ${(input.stats.cost_micros / 1_000_000).toFixed(4)} USD`
      : "- WL 答案：本期未提供（只做确定性检查与候选对导出）",
    `- 修订建议：${input.suggestions.length + retained.count}${retained.count ? `（含本日早前保留 ${retained.count}）` : ""}`,
    `- 既往复核：接受 ${input.previous.accepted}、误报 ${input.previous.false_positive}、待定 ${input.previous.pending}；接受率 ${pct(acceptance)}，误报率 ${pct(falsePositive)}`,
  ].join("\n");
  return `---\n${frontmatter}---\n\n# Wiki lint ${input.date}\n\n## 检查结果\n\n${findings}\n\n## 修订建议\n\n${suggestions}\n\n## 统计\n\n${stats}\n`;
}

const MARK = /^- \[([ xX])\] (接受|误报) `([0-9a-f]{12})`/gm;

/** Owner review state per suggestion version in one report. Each `接受` line opens an entry;
 * the following `误报` line with the same key closes it, so an archived reviewed version and a
 * current unreviewed version of the same suggestion are counted separately. */
export function parseReviewMarks(markdown: string): ReviewMarks {
  const entries: { accept: boolean; reject: boolean }[] = [];
  const open = new Map<string, { accept: boolean; reject: boolean }>();
  for (const match of markdown.matchAll(MARK)) {
    const checked = match[1] !== " ";
    const id = match[3] ?? "";
    if (match[2] === "接受") {
      const entry = { accept: checked, reject: false };
      entries.push(entry);
      open.set(id, entry);
    } else {
      const entry = open.get(id);
      if (entry) {
        entry.reject = checked;
        open.delete(id);
      } else entries.push({ accept: false, reject: checked });
    }
  }
  const marks: ReviewMarks = { accepted: 0, false_positive: 0, pending: 0, conflicting: 0 };
  for (const { accept, reject } of entries) {
    if (accept && reject) marks.conflicting += 1;
    else if (accept) marks.accepted += 1;
    else if (reject) marks.false_positive += 1;
    else marks.pending += 1;
  }
  return marks;
}

export function acceptanceStats(previousReports: readonly string[]): AcceptanceStats {
  const total: ReviewMarks = { accepted: 0, false_positive: 0, pending: 0, conflicting: 0 };
  for (const report of previousReports) {
    const marks = parseReviewMarks(report);
    total.accepted += marks.accepted;
    total.false_positive += marks.false_positive;
    total.pending += marks.pending;
    total.conflicting += marks.conflicting;
  }
  const decided = total.accepted + total.false_positive;
  return {
    ...total,
    acceptance_rate: decided === 0 ? null : total.accepted / decided,
    false_positive_rate: decided === 0 ? null : total.false_positive / decided,
  };
}
