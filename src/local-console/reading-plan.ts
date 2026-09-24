import semanticSchema from "../../config/local-semantic-score.schema.json" with { type: "json" };
import { hashBytes } from "../capture/local-source.ts";
import { sourceEvidence, stableJson } from "./curation.ts";
import type { InboxItem } from "./inbox-types.ts";
import { validateProviderEnvelope } from "./provider.ts";
import {
  READING_DOMAINS,
  type ReadingCandidate,
  type ReadingFeedback,
  type ReadingFeedbackInput,
  type ReadingFeedbackSummary,
  type ReadingPlan,
  type ReadingPlanInput,
  type ReadingPlanView,
} from "./reading-types.ts";
import { analyzeArticle, validateSemanticScore } from "./scoring.ts";
import { articleBody, SOURCE_QUALITY_PROMPT_VERSION } from "./source-quality.ts";
import { boundedText, controlId, exactKeys, type LocalConsoleStore } from "./store.ts";

export const READING_POLICY_VERSION = "local-reading-v2";
const SOURCE_LIMIT = 2 * 1024 * 1024;
const TOTAL_LIMIT = 64 * 1024 * 1024;
const FORMULA =
  "ceil(汉字数/400 + 拉丁词数/200 + 3分钟思考)；仅估算已取得正文，完整性未知或部分正文时是下限";

/** A local, explicit shortlist. Creating, retrieving and labelling never dispatches a model. */
export class ReadingPlanner {
  constructor(
    readonly store: LocalConsoleStore,
    readonly options: { now?: () => number } = {},
  ) {}

  create(value: unknown): ReadingPlanView {
    const input = normalizePlanInput(value);
    // Replay happens before inbox or filesystem reads; later scans cannot rerank a saved plan.
    const replay = this.store.readingPlanReplay(input);
    if (replay) return this.#view(replay);
    const seen = new Set<string>();
    let sourceBytes = 0;
    const items: ReadingCandidate[] = [];
    for (const item of this.store.listInbox(100)) {
      if (item.version_id && seen.has(item.version_id)) continue;
      if (item.version_id) seen.add(item.version_id);
      const candidate = emptyCandidate(item);
      items.push(candidate);
      if (item.state !== "captured" || !item.version_id) continue;
      try {
        const metadata = this.store.readingSnapshotMetadata(item.version_id);
        if (
          !Number.isSafeInteger(metadata.byte_length) ||
          metadata.byte_length < 1 ||
          metadata.byte_length > SOURCE_LIMIT
        )
          throw new Error("reading_source_too_large");
        if (sourceBytes + metadata.byte_length > TOTAL_LIMIT)
          throw new Error("reading_source_budget_exceeded");
        sourceBytes += metadata.byte_length;
        const source = this.store.readingSnapshot(item.version_id);
        const evidence = sourceEvidence(source.bytes, source.snapshot.source_key);
        const bodyHash = hashBytes(evidence.text);
        if (bodyHash !== item.body_sha256) throw new Error("reading_source_mismatch");
        candidate.raw_sha256 = source.snapshot.raw_sha256;
        candidate.body_sha256 = bodyHash;
        candidate.title = evidence.title || item.title;
        candidate.source_completeness =
          item.observed_source_completeness === "partial"
            ? "partial"
            : source.snapshot.source_completeness;
        candidate.estimate_is_lower_bound = candidate.source_completeness !== "complete";
        candidate.estimated_minutes = estimateReadingMinutes(evidence.text);
        candidate.rule_diagnostic = analyzeArticle(candidate.title, evidence.text, input.domain);
        candidate.error_class = null;
        candidate.semantic = this.#semantic(
          item.version_id,
          input.question,
          evidence.text,
          candidate.source_completeness,
        );
        const title = candidate.title.toLocaleLowerCase("en-US");
        const body = evidence.text.toLocaleLowerCase("en-US");
        const matchBasis: string[] = [];
        for (const keyword of input.keywords) {
          const titleMatch = keywordMatches(title, keyword);
          const bodyMatch = keywordMatches(body, keyword);
          if (titleMatch || bodyMatch) {
            candidate.matched_keywords.push(keyword);
            matchBasis.push(
              `${keyword}（${[titleMatch ? "标题元数据" : "", bodyMatch ? "正文" : ""].filter(Boolean).join("、")}）`,
            );
          }
          candidate.relevance_score += Number(titleMatch) * 2 + Number(bodyMatch);
        }
        const relevant =
          candidate.matched_keywords.length > 0 || candidate.semantic.conclusion === "read";
        candidate.disposition =
          candidate.semantic.conclusion === "defer"
            ? "deferred"
            : relevant
              ? "outside_budget"
              : "unrelated";
        candidate.reason =
          candidate.disposition === "deferred"
            ? "同一问题的已有语义评价建议暂缓；保留材料供你判断。"
            : relevant
              ? `命中关键词：${matchBasis.join("、") || "无"}；${candidate.semantic.conclusion === "read" ? "已有同问题模型建议阅读，优先于仅关键词匹配。" : candidate.semantic.state === "applicable" ? "已有模型评价未建议直接阅读。" : "尚无适用的模型评价。"}`
              : "未命中本次关键词，也没有同一问题的阅读建议；未加入今日队列。";
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        candidate.error_class = [
          "reading_source_too_large",
          "reading_source_budget_exceeded",
          "reading_source_mismatch",
        ].includes(code)
          ? code
          : "reading_source_unavailable";
        candidate.reason = "原文快照不可验证或超过本次读取限制，未参与推荐。";
      }
    }
    items.sort(
      (a, b) =>
        Number(b.semantic.state === "applicable" && b.semantic.conclusion === "read") -
          Number(a.semantic.state === "applicable" && a.semantic.conclusion === "read") ||
        b.relevance_score - a.relevance_score ||
        (a.version_id ?? a.entry_id).localeCompare(b.version_id ?? b.entry_id, "en"),
    );
    let selectedMinutes = 0;
    let selectedCount = 0;
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      if (!item || item.disposition === "unavailable") continue;
      item.rank = index + 1;
      if (item.disposition !== "outside_budget" || item.estimated_minutes === null) continue;
      if (item.estimated_minutes > input.minutes) {
        item.disposition = "too_long";
        item.reason += " 单篇估计时长超过今日预算，可单独安排。";
      } else if (selectedCount < 12 && selectedMinutes + item.estimated_minutes <= input.minutes) {
        item.selected = true;
        item.disposition = "selected";
        selectedMinutes += item.estimated_minutes;
        selectedCount++;
      } else item.reason += " 超过剩余时长或12篇数量上限。";
    }
    const createdAt = (this.options.now ?? Date.now)();
    const body: Omit<ReadingPlan, "plan_id"> = {
      author: "system",
      input,
      created_at: createdAt,
      generated_at: new Date(createdAt).toISOString(),
      timezone: "UTC",
      policy_version: READING_POLICY_VERSION,
      time_formula: FORMULA,
      scope: {
        inbox_limit: 100,
        unique_versions: seen.size,
        max_source_bytes: TOTAL_LIMIT,
        source_bytes_read: sourceBytes,
        max_selected: 12,
      },
      items,
      selected_minutes: selectedMinutes,
      selected_count: selectedCount,
      limitations: [
        "同一问题的有效模型阅读建议优先，其余按本次关键词初筛；没有调用新模型，也未搜索互联网或验证文章事实。",
        "八维规则分只是所选领域的诊断特征，不决定可信度、入选资格或删除。",
        "已有模型评价只有版本和问题相同时适用；证据可信度、交叉佐证和新颖性缺失时保持未知。",
        "每次只检查最近100条收件中的不同版本，最多读取64MiB正文来源；未取得全文时阅读时长是下限。",
        "最多选择12篇，不用无关内容填满预算。计划保存后固定；新收件或反馈不会暗中改变它。",
        "读前反馈仅是阅读意愿；读后反馈是你明确提交的评价，不会生成 owner judgment 或 Wiki。",
        "暂无校准准确率；反馈用于可核对的重叠与漏选计数，本阶段不会自动训练推荐模型。",
      ],
    };
    const plan = { ...body, plan_id: `rplan_${hashBytes(stableJson(body))}` };
    return this.#view(this.store.saveReadingPlan(input, plan));
  }

  latest(): ReadingPlanView | null {
    const plan = this.store.readReadingPlan();
    return plan ? this.#view(plan) : null;
  }
  view(planId: string): ReadingPlanView {
    const plan = this.store.readReadingPlan(planId);
    if (!plan) throw new Error("reading_plan_unavailable");
    return this.#view(plan);
  }
  feedback(value: unknown): ReadingPlanView {
    const input = normalizeFeedback(value);
    this.store.saveReadingFeedback(input);
    return this.view(input.plan_id);
  }
  source(planId: string, versionId: string) {
    const plan = this.store.readReadingPlan(planId);
    if (!plan) throw new Error("reading_plan_unavailable");
    const item = plan.items.find((item) => item.version_id === versionId);
    if (!item?.body_sha256 || !item.raw_sha256) throw new Error("reading_binding_mismatch");
    const source = this.store.readingSnapshot(versionId);
    const evidence = sourceEvidence(source.bytes, source.snapshot.source_key);
    if (
      source.snapshot.raw_sha256 !== item.raw_sha256 ||
      hashBytes(evidence.text) !== item.body_sha256
    )
      throw new Error("reading_source_mismatch");
    return {
      plan_id: planId,
      version_id: versionId,
      canonical_id: item.canonical_id,
      title: item.title,
      source_text: evidence.text,
      source_url: item.source_url,
      source_completeness: item.source_completeness,
      body_sha256: item.body_sha256,
    };
  }
  #view(plan: ReadingPlan): ReadingPlanView {
    const feedback = this.store.readingFeedback(plan.plan_id);
    return {
      plan,
      feedback,
      evaluation: {
        before_reading: summarize(plan, feedback, "before_reading"),
        after_reading: summarize(plan, feedback, "after_reading"),
      },
    };
  }
  #semantic(
    versionId: string,
    question: string,
    text: string,
    completeness: "complete" | "partial" | "unknown",
  ): ReadingCandidate["semantic"] {
    const empty = emptySemantic();
    try {
      const saved = this.store.readingSemantic(versionId);
      if (!saved) return empty;
      if (saved.input.question !== question || saved.input.version_id !== versionId)
        return {
          ...empty,
          state: "question_mismatch",
          processing_revision: saved.job.processing_revision,
        };
      const envelope = validateProviderEnvelope(saved.output, semanticSchema);
      const checked =
        envelope.status === "succeeded" &&
        envelope.operation === "score" &&
        validateSemanticScore(envelope.output, {
          source_text:
            saved.job.prompt_version === SOURCE_QUALITY_PROMPT_VERSION ? articleBody(text) : text,
          question,
          version_id: versionId,
          skill_version: saved.job.skill_version,
          prompt_version: saved.job.prompt_version,
          source_completeness: completeness,
        });
      if (checked === false || !checked.ok) return { ...empty, state: "invalid" };
      const reasons = checked.output.dimensions.map((d) => d.reason);
      const value = (id: string) =>
        checked.output.dimensions.find((d) => d.id === id)?.value ?? null;
      return {
        state: "applicable",
        conclusion: checked.output.conclusion,
        question,
        processing_revision: saved.job.processing_revision,
        reasons: reasons.map((reason) => [...reason].slice(0, 256).join("")),
        reasons_truncated: reasons.some((reason) => [...reason].length > 256),
        verifiability: value("verifiability"),
        novelty: value("novelty"),
        corroboration: value("corroboration"),
      };
    } catch {
      return { ...empty, state: "invalid" };
    }
  }
}

function normalizePlanInput(value: unknown): ReadingPlanInput {
  exactKeys(value, ["idempotency_key", "question", "domain", "minutes", "keywords"]);
  controlId(value.idempotency_key);
  boundedText(value.question, 4096);
  if (
    !READING_DOMAINS.includes(value.domain as ReadingPlanInput["domain"]) ||
    ![60, 90, 120].includes(value.minutes as number) ||
    !Array.isArray(value.keywords) ||
    value.keywords.length < 1 ||
    value.keywords.length > 12
  )
    throw new Error("invalid_input");
  const keywords = value.keywords.map((keyword) => {
    boundedText(keyword, 64);
    const normalized = keyword.trim().toLocaleLowerCase("en-US");
    if ([...normalized].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
      throw new Error("invalid_input");
    return normalized;
  });
  return {
    idempotency_key: value.idempotency_key,
    question: value.question.trim(),
    domain: value.domain as ReadingPlanInput["domain"],
    minutes: value.minutes as ReadingPlanInput["minutes"],
    keywords: [...new Set(keywords)].sort(),
  };
}
function normalizeFeedback(value: unknown): ReadingFeedbackInput {
  exactKeys(value, ["idempotency_key", "plan_id", "version_id", "decision", "stage", "reason"]);
  controlId(value.idempotency_key);
  if (
    typeof value.plan_id !== "string" ||
    !/^rplan_[a-f0-9]{64}$/.test(value.plan_id) ||
    typeof value.version_id !== "string" ||
    !/^ver_[a-f0-9-]{36}$/.test(value.version_id) ||
    !["worth_reading", "defer", "not_relevant"].includes(value.decision as string) ||
    !["before_reading", "after_reading"].includes(value.stage as string)
  )
    throw new Error("invalid_input");
  boundedText(value.reason, 1024);
  return {
    idempotency_key: value.idempotency_key,
    plan_id: value.plan_id,
    version_id: value.version_id,
    decision: value.decision as ReadingFeedbackInput["decision"],
    stage: value.stage as ReadingFeedbackInput["stage"],
    reason: value.reason.trim(),
  };
}
function emptySemantic(): ReadingCandidate["semantic"] {
  return {
    state: "unavailable",
    conclusion: null,
    question: null,
    processing_revision: null,
    reasons: [],
    reasons_truncated: false,
    verifiability: null,
    novelty: null,
    corroboration: null,
  };
}
function emptyCandidate(item: InboxItem): ReadingCandidate {
  return {
    entry_id: item.entry_id,
    canonical_id: item.canonical_id,
    version_id: item.version_id,
    title: item.title,
    source_url: item.source_url,
    artifact_id: item.artifact_id,
    raw_sha256: null,
    body_sha256: null,
    source_completeness: item.observed_source_completeness,
    estimated_minutes: null,
    estimate_is_lower_bound: true,
    matched_keywords: [],
    relevance_score: 0,
    semantic: emptySemantic(),
    rule_diagnostic: null,
    rank: null,
    selected: false,
    exploration: false,
    disposition: "unavailable",
    reason: "收件尚无可验证正文，未参与推荐。",
    error_class: item.error_class,
  };
}
export function estimateReadingMinutes(text: string): number {
  const chinese = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  const latin = text.match(/\p{Script=Latin}+(?:['’-]\p{Script=Latin}+)*/gu)?.length ?? 0;
  return Math.ceil(chinese / 400 + latin / 200 + 3);
}
function keywordMatches(text: string, keyword: string): boolean {
  if (/^[\p{Script=Latin}\d\s'-]+$/u.test(keyword)) {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(
      `(?<![\\p{Script=Latin}\\d_])${escaped}(?![\\p{Script=Latin}\\d_])`,
      "u",
    ).test(text);
  }
  return text.includes(keyword);
}
function summarize(
  plan: ReadingPlan,
  feedback: ReadingFeedback[],
  stage: ReadingFeedbackInput["stage"],
): ReadingFeedbackSummary {
  const labels = feedback.filter((item) => item.stage === stage);
  const selected = new Set(
    plan.items.filter((item) => item.selected).map((item) => item.version_id),
  );
  const worth = labels.filter((item) => item.decision === "worth_reading");
  const overlap = worth.filter((item) => selected.has(item.version_id)).length;
  const selectedLabelled = labels.filter((item) => selected.has(item.version_id)).length;
  return {
    stage,
    candidate_count: plan.items.filter((item) => item.version_id !== null).length,
    labelled_count: labels.length,
    selected_count: plan.selected_count,
    selected_labelled_count: selectedLabelled,
    worth_reading_count: worth.length,
    overlap_count: overlap,
    missed_selection_count: worth.length - overlap,
    missed_selection_denominator: worth.length,
    selected_worth_reading_denominator: labels.filter(
      (item) => selected.has(item.version_id) && item.decision !== "defer",
    ).length,
    deferred_count: labels.filter((item) => item.decision === "defer").length,
    accuracy: null,
    calibrated: false,
  };
}
