/// <reference lib="dom" />
import type { BackupStatus } from "./backup-control.ts";
import type { BatchInput } from "./control.ts";
import type { InboxItem, InboxView } from "./inbox-types.ts";
import type { ArticleReader } from "./reader.ts";
import type {
  ReadingCandidate,
  ReadingFeedbackInput,
  ReadingPlanInput,
  ReadingPlanView,
} from "./reading-types.ts";
import type { OwnerJudgmentInput, SafeJob, WikiRevisionInput } from "./store.ts";

type Article = ReturnType<ArticleReader["read"]>;
type Browser = Pick<
  Window,
  "setTimeout" | "clearTimeout" | "confirm" | "addEventListener" | "crypto"
>;

/** Self-contained closure: Bun strips types, and this exact function is served as fixed JS. */
export function mountConsole(
  document: Document,
  browser: Browser,
  fetcher: (url: string, init?: RequestInit) => Promise<Response> = fetch,
) {
  const get = (id: string) => {
    const node = document.getElementById(id);
    if (!node) throw new Error("missing_console_element");
    return node;
  };
  const input = (id: string) => get(id) as HTMLInputElement;
  const value = (id: string) => input(id).value;
  const put = (id: string, text: string) => {
    get(id).textContent = text;
  };
  const disabled = (id: string, state: boolean) => {
    (get(id) as HTMLButtonElement).disabled = state;
  };
  const node = (tag: string, text = "") => {
    const element = document.createElement(tag);
    element.textContent = text;
    return element;
  };
  const show = (data: unknown): string =>
    data === null || data === undefined
      ? "未知"
      : typeof data === "string"
        ? data
        : JSON.stringify(data, null, 2);
  const csrf = document.querySelector<HTMLMetaElement>('meta[name="csrf-token"]')?.content ?? "";
  const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
  const versionPattern = new RegExp(`^ver_${uuid}$`);
  const wikiPattern = new RegExp(`^wiki_${uuid}$`);
  const artifactPattern = /^art_[a-f0-9]{64}$/;
  let article: Article | null = null;
  let boundArtifact: string | null = null;
  let loadingRecords = false;
  let expired = false;
  let busy = false;
  let ready = false;
  let active = false;
  let backup: BackupStatus | undefined;
  const backupTargets = ["internal", "independent"] as const;
  const backupOperations = ["create", "verify", "restore-candidate"] as const;
  let timer: number | undefined;
  let polling = false;
  let cloudMachine = false;
  let hardPaused = false;
  let stopped = false;
  let failures = 0;
  let articleSequence = 0;
  let jobsSignature = "";
  let inbox: InboxView | null = null;
  let inboxAvailable = false;
  let inboxManagedSelection = false;
  let inboxSignature = "";
  let previewLoading = false;
  const inboxPattern = /^inb_[a-f0-9]{64}$/;
  const pending = new Map<string, { signature: string; key: string }>();
  const errors: Record<string, string> = {
    reading_idempotency_conflict: "保存身份已绑定其他内容，请先核对已保存的计划或反馈。",
    reading_plan_unavailable: "该阅读计划不可用，请读取最近计划后再核对。",
    reading_binding_mismatch: "文章与阅读计划不匹配，请重新选择计划中的材料。",
    reading_source_mismatch: "原文快照与计划保存时不一致，已停止预览。",
    reading_source_unavailable: "计划中的原文快照暂不可用，请检查来源卷与保存状态。",
    invalid_reading_plan: "阅读计划记录未通过检查，请核对本地服务与保存记录。",
    invalid_session: "会话已过期。请先复制未保存文字，再重新打开控制台。",
    invalid_csrf: "会话校验失效，请先复制未保存文字，再重新打开控制台。",
    invalid_origin: "请求来源校验失败，请使用本机控制台入口。",
    control_unavailable: "控制服务尚未接入，请检查服务配置。",
    inbox_unavailable: "收件服务尚未接入，请核对服务版本与固定来源配置。",
    ima_invalid_frontmatter: "文章头部信息不符合 IMA 同步格式，请核对同步版本。",
    ima_invalid_id: "IMA 文章身份无效，未登记为可加工材料。",
    ima_source_too_large: "文章超过本轮收件大小上限，系统没有截断原文。",
    ima_frontmatter_too_large: "文章头部信息超过上限，请核对同步文件。",
    ima_invalid_text: "文章文本编码或控制字符异常，请核对原始同步文件。",
    ima_wrong_source: "文件不是已识别的 IMA 同步材料，已跳过。",
    ima_invalid_media_type: "文章来源类型无效，请核对 IMA 同步信息。",
    ima_invalid_title: "文章缺少有效标题，请核对同步状态。",
    ima_invalid_synced_at: "文章同步时间无效，请核对同步文件。",
    ima_invalid_source_url: "文章来源地址无效，请核对原始链接。",
    ima_source_unavailable: "IMA 来源目录不可访问，请检查磁盘挂载与同步目录。",
    ima_unsafe_path: "IMA 来源位置未通过检查，已跳过不安全文件。",
    ima_scan_limit: "本次扫描达到数量或大小上限，请核对来源范围。",
    ima_source_changed: "文件仍在变化，等待稳定后再收件。",
    ima_read_failed: "读取 IMA 文件失败，请检查同步状态和文件权限。",
    ima_ingest_failed: "原文登记失败，请核对同步文件与本地服务。",
    locator_conflict: "来源身份发生冲突，请核对原有登记，系统没有覆盖原文。",
    missing_body: "缺少正文，请等待同步完成或补全来源。",
    ima_missing_body: "缺少正文，请等待 IMA 同步完成或补全来源。",
    ima_unsupported: "该 IMA 材料格式暂不支持正文处理，原文件保持原样。",
    ima_identity_conflict: "多份材料使用相同 IMA 身份且内容有差异，请先核对来源。",
    ima_source_missing: "原来的来源文件已不在该目录中，已保存的快照仍可阅读。",
    inbox_stopped: "服务正在停止，后续收件将在服务启动后继续。",
    backup_unconfigured: "备份目标尚未配置，请在服务启动配置中核对。",
    backup_not_verified: "请先校验最新备份；仅完整且已校验的备份可创建离线候选。",
    invalid_arguments: "备份启动配置无效，请核对固定配置。",
    unsafe_path: "备份或恢复位置未通过安全检查，请核对固定目录与链接。",
    unsafe_file: "备份文件类型、权限或配置内容不安全，已拒绝操作。",
    invalid_manifest: "备份清单无效或身份不匹配，不能用于恢复。",
    integrity_mismatch: "备份文件缺失、内容或权限与校验记录不符，不能用于恢复。",
    invalid_sqlite: "备份数据库未通过完整性或版本检查，不能用于恢复。",
    incomplete_backup: "备份不完整或尚无可校验副本，请核对原件与成果。",
    target_not_empty: "固定恢复候选目录非空，已拒绝覆盖；请由运维核对候选。",
    io_error: "备份读写失败，请核对磁盘挂载、空间与权限。",
    control_busy: "后台正在工作，请稍后再试。",
    budget_reconciliation_required: "预算恢复需先由运维登记对账记录，普通恢复按钮不能解除。",
    budget_reconciliation_conflict: "对账状态已改变，请刷新并重新核对。",
    budget_invalid_reconciliation: "对账记录不完整或金额不合法。",
    invalid_input: "请检查必填文字、ID 格式与所选来源。",
    invalid_read_id: "ID 格式无效，请复制完整的已登记 ID。",
    invalid_pipeline_input: "处理输入无效，请核对版本、问题与处理修订。",
    invalid_budget_batch: "批次预算身份无效，请核对已登记批次。",
    unknown_version: "来源版本未登记，请核对版本 ID。",
    unknown_job: "任务不存在，请刷新队列。",
    not_found: "记录不存在，请核对 ID。",
    artifact_unavailable: "成果尚不可读或校验失败，请核对已提交回执。",
    source_unavailable: "原文快照不可用，请检查来源卷与快照状态。",
    revision_conflict: "前版已变化。请读取最近修订，核对前版 ID 后再次保存。",
    idempotency_conflict: "保存身份发生冲突，请核对已保存记录。",
    processing_revision_conflict: "处理修订已绑定其他输入，请核对问题与版本。",
    budget_batch_conflict: "批次预算绑定冲突，请保留回执并核对批次身份。",
    budget_batch_not_found: "未找到批次预算记录，请核对原批次。",
    artifact_ambiguous: "存在多个成果候选，请指定确切的 art_ ID。",
    worker_instance_active: "已有工作实例正在运行，请等待并核对服务状态。",
    processing_input_unavailable: "原处理输入不可用，请核对批次记录后再重试。",
    retry_not_allowed: "当前阶段不能重试，请先核对前置阶段、等待时间或冲突。",
    binding_mismatch: "成果、来源版本或主张绑定不一致，请重新打开文章核对。",
    body_too_large: "提交文字过长，请缩短后重试。",
    body_timeout: "请求读取超时。请核对记录后再明确提交。",
    json_required: "请求需要 JSON 格式，请重新打开控制台后操作。",
    encoding_not_supported: "请求编码不受支持，请重新打开控制台后操作。",
    method_not_allowed: "此接口不支持该操作，请重新打开控制台。",
    invalid_host: "本机地址校验失败，请使用控制台的固定入口。",
    invalid_url: "本机地址格式无效，请使用控制台的固定入口。",
    session_capacity: "本地会话数量已达上限，请稍后重新打开控制台。",
    response_too_large: "结果超过读取上限，请核对成果大小。",
    dependency_unavailable: "后台依赖不可用，请检查服务配置与授权后再操作。",
    auth_required: "模型授权需要恢复；本页不会自动登录。",
    quota_exceeded: "模型额度不足，请核对额度后再明确重试。",
    policy_denied: "资料处理权限不允许本次调用，请核对材料授权。",
    input_too_large: "原文超过处理上限，请核对来源；本页不会自动截断原文。",
    timeout: "处理超时，请先核对已保存回执与任务状态再重试。",
    invalid_json: "请求或模型结果不是有效 JSON，请核对当前阶段。",
    invalid_schema: "结果未通过数据契约校验，不能作为成功成果。",
    evidence_mismatch: "证据与原文不匹配，请核对引用和来源版本。",
    source_changed: "来源内容发生变化，请核对已登记的快照版本。",
    export_disabled: "导出尚未启用；已提交成果仍可在本地阅读。",
    export_failed: "导出失败，请检查导出目标；已提交成果仍可在本地阅读。",
    package_drift: "Skill 包与固定版本不一致，请核对版本与 hash。",
    invalid_source: "原文来源未通过校验，请核对来源登记与快照。",
    blocked_budget: "本批预算不足，未完成阶段保持受阻。",
    unknown_outcome: "外部调用结果未知，重试可能重复计费。",
    output_conflict: "成果内容冲突，请保留原回执并核对。",
    internal_error: "服务未能完成请求，请检查本地服务状态。",
    network_error: "连接中断或超时。操作可能已被接受，请先刷新状态或读取记录，不会自动重发。",
    invalid_response: "服务返回格式异常，请刷新状态后检查本地服务。",
  };
  function explanation(error: unknown) {
    const raw = error instanceof Error ? error.message : "";
    const code = Object.hasOwn(errors, raw) ? raw : "internal_error";
    return `${code} · ${errors[code]}`;
  }
  function sessionExpired() {
    expired = true;
    ready = false;
    browser.clearTimeout(timer);
    get("session-status").hidden = false;
    get("reconnect").hidden = false;
    put("service-status", "服务：会话已过期");
    put("poll-status", "会话已过期，已停止轮询；请保留未保存文字后重新打开。");
    refreshButtons();
  }
  async function api<T>(url: string, body?: unknown): Promise<T> {
    if (expired) throw new Error("invalid_session");
    const controller = new AbortController();
    const timeout = browser.setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetcher(url, {
        method: body === undefined ? "GET" : "POST",
        credentials: "same-origin",
        mode: "same-origin",
        cache: "no-store",
        redirect: "error",
        signal: controller.signal,
        ...(body === undefined
          ? {}
          : {
              headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
              body: JSON.stringify(body),
            }),
      });
      if (response.status === 401) {
        sessionExpired();
        throw new Error("invalid_session");
      }
      if (response.headers.get("content-type") !== "application/json; charset=utf-8")
        throw new Error("invalid_response");
      const data = await response.json();
      if (!response.ok) {
        const code = data?.error?.code;
        if (code === "invalid_csrf") sessionExpired();
        throw new Error(
          typeof code === "string" && Object.hasOwn(errors, code) ? code : "internal_error",
        );
      }
      return data as T;
    } catch (error) {
      if (error instanceof Error && Object.hasOwn(errors, error.message)) throw error;
      throw new Error("network_error");
    } finally {
      browser.clearTimeout(timeout);
    }
  }
  function required(text: string, max = 16384) {
    if (!text.trim() || text.length > max || text.includes("\0") || !text.isWellFormed())
      throw new Error("invalid_input");
    return text;
  }
  function batchPayload(): BatchInput {
    const versions = value("batch-versions")
      .trim()
      .split(/[\s,，]+/);
    const revision = value("batch-revision").trim();
    if (
      versions.length < 1 ||
      versions.length > 5 ||
      new Set(versions).size !== versions.length ||
      versions.some((id) => !versionPattern.test(id)) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(revision) ||
      !input("batch-public").checked
    )
      throw new Error("invalid_input");
    return {
      version_ids: versions,
      question: required(value("batch-question")),
      revision,
      policy: { sensitivity: "public", provider_policy: "cloud_allowed" },
    };
  }
  function currentArticle() {
    if (!article) throw new Error("invalid_input");
    return article;
  }
  // Reuse the identity when the same payload is explicitly retried after a lost response.
  function identity(kind: string, body: unknown) {
    const signature = JSON.stringify(body);
    const prior = pending.get(kind);
    if (prior?.signature === signature) return prior.key;
    const key = browser.crypto.randomUUID();
    pending.set(kind, { signature, key });
    return key;
  }
  function judgmentPayload(assignIdentity = true): OwnerJudgmentInput {
    const current = currentArticle();
    const body = {
      canonical_id: current.canonical_id,
      version_id: current.version_id,
      artifact_id: current.artifact_id,
      question: required(value("judgment-question")),
      text: required(value("judgment-text")),
      decision: required(value("judgment-decision"), 128),
      reason: required(value("judgment-reason")),
    };
    return { idempotency_key: assignIdentity ? identity("judgment", body) : "", ...body };
  }
  function wikiPayload(assignIdentity = true): WikiRevisionInput {
    const current = currentArticle();
    const mode = value("wiki-mode");
    const previous = value("wiki-previous").trim();
    if (!["first", "next"].includes(mode) || (mode === "next" && !wikiPattern.test(previous)))
      throw new Error("invalid_input");
    const claim_references = current.claims.flatMap((_, index) =>
      input(`claim-${index}`).checked
        ? [{ version_id: current.version_id, artifact_id: current.artifact_id, claim_index: index }]
        : [],
    );
    if (claim_references.length > 100) throw new Error("invalid_input");
    const body = {
      question: required(value("wiki-question")),
      text: required(value("wiki-text"), 65536),
      source_version_ids: [current.version_id],
      claim_references,
      previous_revision_id: mode === "first" ? null : previous,
      change_reason: required(value("wiki-reason")),
      dispute_scope: required(value("wiki-dispute")),
    };
    return { idempotency_key: assignIdentity ? identity("wiki", body) : "", ...body };
  }
  function valid(build: () => unknown) {
    try {
      build();
      return true;
    } catch {
      return false;
    }
  }
  const readingDomains = [
    "finance",
    "biopharma",
    "technology",
    "socio-political",
    "linguistics",
    "mindset",
  ];
  const feedbackFields = [
    "reading-feedback-phase",
    "reading-feedback-decision",
    "reading-feedback-reason",
  ];
  const readingPlanPattern = /^rplan_[a-f0-9]{64}$/;
  let readingView: ReadingPlanView | null = null;
  let readingLoading = false;
  let readingPreviewLoading = false;
  let feedbackBinding: { view: ReadingPlanView; candidate: ReadingCandidate } | null = null;
  const readingDrafts = new Map<string, string[]>();
  function readingPayload(assignIdentity = true): ReadingPlanInput {
    const keywords = value("reading-keywords")
      .split(/[,，]/)
      .map((word) => word.trim())
      .filter(Boolean);
    const domain = value("reading-domain");
    const minutes = Number(value("reading-minutes"));
    if (
      keywords.length < 1 ||
      keywords.length > 12 ||
      new Set(keywords).size !== keywords.length ||
      keywords.some(
        (word) =>
          word.length > 64 ||
          [...word].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127),
      ) ||
      !readingDomains.includes(domain) ||
      ![60, 90, 120].includes(minutes)
    )
      throw new Error("invalid_input");
    for (const word of keywords) required(word, 64);
    const body = {
      question: required(value("reading-question"), 4096),
      domain: domain as ReadingPlanInput["domain"],
      minutes: minutes as ReadingPlanInput["minutes"],
      keywords,
    };
    return { idempotency_key: assignIdentity ? identity("reading-plan", body) : "", ...body };
  }
  function feedbackPayload(assignIdentity = true): ReadingFeedbackInput {
    const stage = value("reading-feedback-phase");
    const decision = value("reading-feedback-decision");
    if (
      !feedbackBinding?.candidate.version_id ||
      !["before_reading", "after_reading"].includes(stage) ||
      !["worth_reading", "defer", "not_relevant"].includes(decision)
    )
      throw new Error("invalid_input");
    const body = {
      plan_id: feedbackBinding.view.plan.plan_id,
      version_id: feedbackBinding.candidate.version_id,
      stage: stage as ReadingFeedbackInput["stage"],
      decision: decision as ReadingFeedbackInput["decision"],
      reason: required(value("reading-feedback-reason"), 1024),
    };
    return {
      idempotency_key: assignIdentity
        ? identity(`reading-feedback-${body.plan_id}-${body.version_id}`, body)
        : "",
      ...body,
    };
  }
  function validateReadingView(data: ReadingPlanView) {
    if (
      !data?.plan ||
      !readingPlanPattern.test(data.plan.plan_id) ||
      !Array.isArray(data.plan.items) ||
      data.plan.items.length > 100 ||
      !Array.isArray(data.feedback) ||
      data.feedback.length > 200 ||
      !data.plan.input ||
      typeof data.plan.input.question !== "string" ||
      !readingDomains.includes(data.plan.input.domain) ||
      ![60, 90, 120].includes(data.plan.input.minutes) ||
      !Array.isArray(data.plan.input.keywords) ||
      data.plan.input.keywords.length > 12 ||
      data.plan.input.keywords.some((v) => typeof v !== "string") ||
      !Number.isSafeInteger(data.plan.selected_count) ||
      !Number.isFinite(data.plan.selected_minutes) ||
      !Array.isArray(data.plan.limitations) ||
      data.plan.limitations.some((v) => typeof v !== "string")
    )
      throw new Error("invalid_response");
    for (const item of data.plan.items) {
      if (
        !item ||
        !inboxPattern.test(item.entry_id) ||
        typeof item.title !== "string" ||
        typeof item.reason !== "string" ||
        !(item.version_id === null || versionPattern.test(item.version_id)) ||
        !(item.artifact_id === null || artifactPattern.test(item.artifact_id)) ||
        typeof item.selected !== "boolean" ||
        typeof item.estimate_is_lower_bound !== "boolean" ||
        !["complete", "partial", "unknown"].includes(item.source_completeness) ||
        !(
          item.estimated_minutes === null ||
          (Number.isFinite(item.estimated_minutes) && item.estimated_minutes > 0)
        ) ||
        ![
          "selected",
          "outside_budget",
          "too_long",
          "unrelated",
          "deferred",
          "unavailable",
        ].includes(item.disposition) ||
        !Array.isArray(item.matched_keywords) ||
        item.matched_keywords.some((v) => typeof v !== "string") ||
        !item.semantic ||
        !["applicable", "unavailable", "question_mismatch", "invalid"].includes(
          item.semantic.state,
        ) ||
        !Array.isArray(item.semantic.reasons) ||
        item.semantic.reasons.some((v) => typeof v !== "string")
      )
        throw new Error("invalid_response");
    }
    for (const row of data.feedback) {
      if (
        !row ||
        row.plan_id !== data.plan.plan_id ||
        !versionPattern.test(row.version_id) ||
        row.author !== "owner" ||
        !["before_reading", "after_reading"].includes(row.stage) ||
        !["worth_reading", "defer", "not_relevant"].includes(row.decision) ||
        typeof row.reason !== "string"
      )
        throw new Error("invalid_response");
    }
    for (const stage of ["before_reading", "after_reading"] as const) {
      const result = data.evaluation?.[stage];
      if (
        !result ||
        result.accuracy !== null ||
        result.calibrated !== false ||
        [
          result.candidate_count,
          result.deferred_count,
          result.labelled_count,
          result.selected_count,
          result.selected_labelled_count,
          result.overlap_count,
          result.missed_selection_count,
          result.missed_selection_denominator,
          result.selected_worth_reading_denominator,
        ].some((v) => !Number.isSafeInteger(v) || v < 0)
      )
        throw new Error("invalid_response");
    }
  }
  function stashReadingDraft() {
    if (feedbackBinding)
      readingDrafts.set(
        `${feedbackBinding.view.plan.plan_id}/${feedbackBinding.candidate.version_id}`,
        feedbackFields.map(value),
      );
  }
  const feedbackStageLabels = { before_reading: "阅读前", after_reading: "阅读后" };
  const feedbackDecisionLabels = {
    worth_reading: "值得读",
    defer: "暂缓",
    not_relevant: "与当前问题无关",
  };
  function renderFeedbackRecords() {
    const root = get("reading-feedback-records");
    root.replaceChildren();
    if (!feedbackBinding) return;
    const rows = feedbackBinding.view.feedback.filter(
      (row) => row.version_id === feedbackBinding?.candidate.version_id,
    );
    root.append(node("h3", "已保存的反馈"));
    for (const row of rows) {
      const entry = node("div");
      entry.append(
        node(
          "p",
          `${feedbackStageLabels[row.stage]} · ${feedbackDecisionLabels[row.decision]} · ${inboxDate(row.created_at)}`,
        ),
        node("blockquote", row.reason),
      );
      root.append(entry);
    }
    if (!rows.length) root.append(node("p", "尚未保存反馈；选择与理由均由你填写。"));
  }
  function bindReadingFeedback(view: ReadingPlanView, candidate: ReadingCandidate) {
    if (busy || expired || !candidate.version_id) return;
    stashReadingDraft();
    feedbackBinding = { view, candidate };
    const draft = readingDrafts.get(`${view.plan.plan_id}/${candidate.version_id}`) ?? ["", "", ""];
    feedbackFields.forEach((key, index) => {
      input(key).value = draft[index] ?? "";
    });
    get("reading-feedback").hidden = false;
    put(
      "reading-feedback-binding",
      `${candidate.title}\n问题：${view.plan.input.question}\n计划保存于 ${inboxDate(view.plan.created_at)}；反馈绑定此计划与来源版本。`,
    );
    put(
      "reading-feedback-status",
      "请明确选择阅读前或阅读后，并填写实际理由。切换文章时本页会保留未保存草稿。",
    );
    renderFeedbackRecords();
    refreshButtons();
    get("reading-feedback-heading").focus();
  }
  function sendReadingToBatch(view: ReadingPlanView, candidate: ReadingCandidate) {
    if (busy || expired || !candidate.version_id) return;
    if (
      (selectedVersions().length ||
        value("batch-question").trim() ||
        value("batch-revision").trim() ||
        input("batch-public").checked) &&
      !browser.confirm(
        "处理表单已有内容。确认换成这篇文章与本计划的问题？修订号和公开授权将清空，请在运行前重新核对。",
      )
    )
      return;
    input("batch-versions").value = candidate.version_id;
    input("batch-question").value = view.plan.input.question;
    input("batch-revision").value = "";
    input("batch-public").checked = false;
    inboxManagedSelection = false;
    put(
      "reading-status",
      "已填写处理表单。请核对问题、修订号与公开授权，再点击“运行本批”；尚未调用模型。",
    );
    refreshButtons();
    get("batch-heading").focus();
  }
  async function previewReading(view: ReadingPlanView, candidate: ReadingCandidate) {
    if (busy || expired || stopped || readingPreviewLoading || !candidate.version_id) return;
    readingPreviewLoading = true;
    const root = get("reading-preview");
    root.hidden = true;
    root.setAttribute("aria-busy", "true");
    put("reading-preview-status", "正在读取计划对应的原文快照…");
    refreshButtons();
    try {
      const data = await api<{
        plan_id: string;
        version_id: string;
        title: string;
        source_text: string;
        source_url: string | null;
        source_completeness: string;
      }>(`/api/reading-plans/${view.plan.plan_id}/sources/${candidate.version_id}`);
      if (expired || stopped) return;
      if (
        data.plan_id !== view.plan.plan_id ||
        data.version_id !== candidate.version_id ||
        typeof data.title !== "string" ||
        typeof data.source_text !== "string" ||
        !(data.source_url === null || typeof data.source_url === "string") ||
        !["complete", "partial", "unknown"].includes(data.source_completeness)
      )
        throw new Error("invalid_response");
      root.replaceChildren();
      const heading = node("h3", data.title);
      heading.tabIndex = -1;
      root.append(
        heading,
        node(
          "p",
          data.source_completeness === "partial"
            ? "部分原文；未取得的内容未计入阅读时间。"
            : data.source_completeness === "complete"
              ? "来源标记完整，仍需核对上下文。"
              : "原文完整性未知；当前展示已保存内容。",
        ),
      );
      if (data.source_url) root.append(node("p", `来源地址（仅文字）：${data.source_url}`));
      const pre = node("pre", data.source_text);
      pre.tabIndex = 0;
      pre.setAttribute("aria-label", "计划原文纯文本");
      root.append(pre);
      root.hidden = false;
      put("reading-preview-status", "原文已打开。阅读与反馈由你决定，系统不会自动标为已读。");
      heading.focus();
    } catch (error) {
      put("reading-preview-status", `预览失败 · ${explanation(error)}`);
    } finally {
      readingPreviewLoading = false;
      root.setAttribute("aria-busy", "false");
      refreshButtons();
    }
  }
  function renderReading(data: ReadingPlanView) {
    validateReadingView(data);
    readingView = data;
    if (feedbackBinding?.view.plan.plan_id === data.plan.plan_id) {
      feedbackBinding.view = data;
      renderFeedbackRecords();
    }
    const { plan } = data;
    const summary = get("reading-summary");
    summary.replaceChildren();
    summary.append(
      node(
        "p",
        `已安排 ${plan.selected_count} 篇，预计 ${plan.selected_minutes} / ${plan.input.minutes} 分钟。`,
      ),
      node("p", `问题：${plan.input.question}`),
      node(
        "p",
        `关键词：${plan.input.keywords.join("、")} · 保存时间：${inboxDate(plan.created_at)}`,
      ),
    );
    const domainLabels: Record<string, string> = {
      finance: "财经与投资",
      biopharma: "生物医药",
      technology: "科技与工程",
      "socio-political": "社会与政治",
      linguistics: "语言与表达",
      mindset: "思维与成长",
    };
    summary.append(
      node(
        "p",
        `本次领域：${domainLabels[plan.input.domain]} · 计划保存后保持不变；调整表单不会改变此计划。`,
      ),
    );
    const scope = node("details");
    scope.append(node("summary", "计划范围与限制"));
    for (const limitation of plan.limitations) scope.append(node("p", limitation));
    summary.append(scope);
    const chosen = get("reading-selected"),
      other = get("reading-candidates");
    chosen.replaceChildren();
    other.replaceChildren();
    const dispositions = {
      selected: "本次选读",
      outside_budget: "未排入本次时间",
      too_long: "超过本次阅读时间",
      unrelated: "未匹配当前重点",
      deferred: "暂缓选读",
      unavailable: "原文暂不可用",
    };
    const semanticLabels = {
      read: "建议阅读",
      defer: "暂缓",
      investigate: "进一步调查",
      unknown: "未知",
    };
    for (const candidate of plan.items) {
      const row = node("li");
      row.append(
        node("h3", `${candidate.rank ? `${candidate.rank}. ` : ""}${candidate.title}`),
        node(
          "p",
          `${dispositions[candidate.disposition]}${candidate.exploration ? " · 探索材料" : ""} · ${candidate.estimated_minutes === null ? "阅读时间未知" : `预计${candidate.estimate_is_lower_bound ? "至少 " : " "}${candidate.estimated_minutes} 分钟`}`,
        ),
        node("p", candidate.reason),
      );
      row.append(
        node(
          "p",
          candidate.source_completeness === "partial"
            ? "部分原文，时间仅覆盖已取得的内容。"
            : candidate.source_completeness === "complete"
              ? "来源标记完整；阅读时间为估算。"
              : "原文完整性未知，时间仅按已取得的内容估算。",
        ),
      );
      row.append(
        node(
          "p",
          `关键词命中：${candidate.matched_keywords.length ? candidate.matched_keywords.join("、") : "无"}`,
        ),
      );
      const sem = candidate.semantic;
      row.append(
        node(
          "p",
          sem.state === "applicable"
            ? `已有模型判断：${semanticLabels[sem.conclusion ?? "unknown"]}（同一问题）`
            : sem.state === "question_mismatch"
              ? "已有模型判断的问题不同，未用于本次排序。"
              : sem.state === "invalid"
                ? "已有模型判断未通过检查，未用于排序。"
                : "尚无可用的模型判断；未自动调用模型补评。",
        ),
      );
      const more = node("details");
      more.append(node("summary", "查看判断依据与局限"));
      if (sem.question) more.append(node("p", `已有判断的问题：${sem.question}`));
      if (sem.state === "applicable") {
        more.append(
          node(
            "p",
            `可核查性：${sem.verifiability ?? "未知"}；知识增量：${sem.novelty ?? "未知"}；交叉支持：${sem.corroboration ?? "未知"}。这些是已有模型信号，未独立核实事实。`,
          ),
        );
        for (const reason of sem.reasons) more.append(node("p", reason));
        if (sem.reasons_truncated)
          more.append(node("p", "这里只展示部分模型理由，可打开已有成果核对。"));
      }
      const rule = candidate.rule_diagnostic;
      more.append(
        node(
          "p",
          rule
            ? `规则诊断：${rule.score} / ${rule.max_score}（${rule.level}）。规则得分不代表真实性，也不自动淘汰文章。`
            : "规则诊断暂不可用。",
        ),
      );
      if (rule)
        details(more, [
          ["规则版本", rule.rule_engine_version],
          ["配置版本", rule.config_version],
          ["快速规则命中", rule.fast_rejected ? "是；仍保留材料" : "否"],
          ["规则明细", rule.details],
        ]);
      row.append(more);
      const actions = node("div");
      actions.className = "actions";
      const button = (label: string, run: () => void) => {
        const el = document.createElement("button");
        el.type = "button";
        el.textContent = label;
        el.addEventListener("click", () => {
          if (!el.disabled) run();
        });
        actions.append(el);
      };
      if (candidate.version_id) {
        button("预览计划原文", () => {
          void previewReading(data, candidate);
        });
        if (candidate.artifact_id)
          button("打开已有成果", () => {
            input("artifact-id").value = candidate.artifact_id ?? "";
            void openArticle();
          });
        button("填写选文反馈", () => bindReadingFeedback(data, candidate));
        button("送到处理表单", () => sendReadingToBatch(data, candidate));
      }
      row.append(actions);
      (candidate.selected ? chosen : other).append(row);
    }
    if (!plan.selected_count)
      chosen.append(
        node("li", "没有安排选读材料。可查看未入选原因，或调整问题、关键词与阅读时间。"),
      );
    put(
      "reading-other-summary",
      `未入选材料（${plan.items.filter((candidate) => !candidate.selected).length} 篇，均可复核）`,
    );
    const evaluation = get("reading-evaluation");
    evaluation.replaceChildren();
    evaluation.append(node("p", "选文准确率：未知；尚未完成校准。未反馈不等于不值得读。"));
    for (const stage of ["before_reading", "after_reading"] as const) {
      const result = data.evaluation[stage];
      evaluation.append(
        node(
          "p",
          `${feedbackStageLabels[stage]}：已反馈 ${result.labelled_count} / ${result.candidate_count} 篇（暂缓 ${result.deferred_count} 篇）；选读中已反馈 ${result.selected_labelled_count} / ${result.selected_count} 篇。明确表态的选读中 ${result.overlap_count} / ${result.selected_worth_reading_denominator} 篇被你认为值得读；已反馈且认为值得读的材料中 ${result.missed_selection_count} / ${result.missed_selection_denominator} 篇未入选。“暂缓”不计入值得读比例的分母。`,
        ),
      );
    }
    get("reading-plan").hidden = false;
    refreshButtons();
  }
  async function loadReading() {
    if (readingLoading || busy || expired || stopped) return;
    readingLoading = true;
    refreshButtons();
    put("reading-status", "正在读取最近保存的计划…");
    try {
      const data = await api<ReadingPlanView | null>("/api/reading-plans/latest");
      if (expired || stopped) return;
      if (data === null) {
        put("reading-status", "尚未生成阅读计划。请填写问题和关键词，再明确点击生成。");
        return;
      }
      renderReading(data);
      put("reading-status", "已读取最近保存的计划；编辑中的问题和反馈草稿保持原样。");
    } catch (error) {
      put("reading-status", `计划暂不可用 · ${explanation(error)}。已有显示仅为上次保存结果。`);
    } finally {
      readingLoading = false;
      refreshButtons();
    }
  }
  async function submitReading(feedback = false) {
    if (busy || readingLoading || expired || stopped) return;
    const body = feedback ? feedbackPayload() : readingPayload();
    busy = true;
    refreshButtons();
    const status = feedback ? "reading-feedback-status" : "reading-status";
    put(status, "正在保存…请等待回执；不要重复点击。");
    try {
      const data = await api<ReadingPlanView>(
        feedback ? "/api/reading-feedback" : "/api/reading-plans",
        body,
      );
      if (expired || stopped) return;
      validateReadingView(data);
      if (feedback) {
        if (data.plan.plan_id !== (body as ReadingFeedbackInput).plan_id)
          throw new Error("invalid_response");
        if (feedbackBinding?.view.plan.plan_id === data.plan.plan_id) {
          feedbackBinding.view = data;
          renderFeedbackRecords();
        }
        if (readingView?.plan.plan_id === data.plan.plan_id) renderReading(data);
      } else {
        if (data.plan.input.idempotency_key !== body.idempotency_key)
          throw new Error("invalid_response");
        renderReading(data);
      }
      put(
        status,
        feedback
          ? "你的反馈已保存。输入文字保留，已保存记录见下方；可以继续修改后再次保存。"
          : "阅读计划已保存。计划生成未调用模型；未入选材料也可查看与反馈。",
      );
    } catch (error) {
      put(status, `保存失败 · ${explanation(error)}。输入保留；相同内容再次提交会复用保存身份。`);
    } finally {
      busy = false;
      refreshButtons();
    }
  }

  function refreshButtons() {
    const unavailable = expired || busy;
    const backupRunning = backupTargets.some((target) => backup?.[target].state === "running");
    for (const target of backupTargets)
      for (const operation of backupOperations) {
        const status = backup?.[target];
        disabled(
          `backup-${target}-${operation}`,
          unavailable ||
            !ready ||
            backupRunning ||
            !status?.configured ||
            (operation === "restore-candidate" &&
              (!status.verified || status.completeness !== "complete")),
        );
      }
    disabled(
      "reading-submit",
      unavailable || !ready || readingLoading || !valid(() => readingPayload(false)),
    );
    disabled("reading-refresh", unavailable || readingLoading);
    disabled(
      "reading-feedback-submit",
      unavailable || !ready || !valid(() => feedbackPayload(false)),
    );
    for (const root of ["reading-selected", "reading-candidates"])
      for (const button of Array.from(get(root).querySelectorAll<HTMLButtonElement>("button")))
        button.disabled = unavailable || !ready || readingPreviewLoading;
    disabled("batch-submit", unavailable || !ready || !valid(batchPayload));
    disabled("artifact-submit", unavailable || !artifactPattern.test(value("artifact-id").trim()));
    disabled("judgment-submit", unavailable || !article || !valid(() => judgmentPayload(false)));
    disabled("wiki-submit", unavailable || !article || !valid(() => wikiPayload(false)));
    disabled("pause", unavailable || !ready);
    disabled("resume", unavailable || !ready);
    disabled("refresh", expired || polling);
    disabled(
      "inbox-scan",
      unavailable ||
        !ready ||
        polling ||
        !inboxAvailable ||
        !inbox?.scan.configured ||
        inbox.scan.state === "running",
    );
    const chosen = selectedVersions();
    for (const checkbox of Array.from(
      get("inbox-items").querySelectorAll<HTMLInputElement>("input"),
    )) {
      checkbox.checked = chosen.includes(checkbox.dataset.version ?? "");
      checkbox.disabled =
        unavailable ||
        !ready ||
        !inboxAvailable ||
        checkbox.dataset.eligible !== "true" ||
        (!checkbox.checked && chosen.length >= 5);
    }
    for (const button of Array.from(
      get("inbox-items").querySelectorAll<HTMLButtonElement>("button"),
    ))
      button.disabled = unavailable || !ready || !inboxAvailable || previewLoading;
    put(
      "inbox-selection",
      `已选 ${chosen.length} / 5 篇。选择只填写处理表单，点击“运行本批”才会调用模型。`,
    );
    const selectedTitles = chosen.map(
      (version) =>
        inbox?.items.find((item) => item.version_id === version)?.title ?? "高级设置中的已登记版本",
    );
    put(
      "batch-selection",
      selectedTitles.length
        ? `已选 ${selectedTitles.length} 篇：${selectedTitles.join("；")}`
        : "尚未选文。请在收件箱选择 1–5 篇，或展开高级设置输入已登记版本。",
    );
    disabled("load-records", unavailable || loadingRecords);
    input("wiki-previous").disabled = value("wiki-mode") !== "next";
    input("wiki-previous").required = value("wiki-mode") === "next";
    for (const button of Array.from(get("jobs").querySelectorAll<HTMLButtonElement>("button")))
      button.disabled = unavailable || !ready || active || button.dataset.eligible !== "true";
  }
  function details(parent: HTMLElement, entries: [string, unknown][]) {
    const list = node("dl");
    for (const [label, data] of entries) list.append(node("dt", label), node("dd", show(data)));
    parent.append(list);
  }
  function section(parent: HTMLElement, title: string, data: unknown) {
    parent.append(node("h3", title));
    if (Array.isArray(data)) {
      const list = node("ul");
      for (const item of data) list.append(node("li", show(item)));
      parent.append(data.length ? list : node("p", "暂无记录。"));
    } else parent.append(node("p", show(data)));
  }
  function renderArticle(data: Article) {
    const root = get("article-content");
    root.replaceChildren();
    root.hidden = false;
    const warning = node("div");
    warning.className = "notice caution";
    const complete: Record<string, string> = {
      partial: "部分原文（partial）",
      unknown: "原文完整性未知（unknown）",
      complete: "来源标记完整（complete）",
    };
    warning.append(node("p", complete[data.source_completeness] ?? "原文完整性未知（unknown）"));
    warning.append(
      node(
        "p",
        `处理覆盖：${typeof data.processing_coverage === "number" ? `${data.processing_coverage * 100}%` : "未知（unknown）"} · 处理全部可用片段不代表取得全文。`,
      ),
    );
    warning.append(
      node(
        "p",
        `语义支持待复核 · semantic_support=${data.semantic_support}。原文定位不证明外部真实性。`,
      ),
    );
    root.append(warning);
    details(root, [
      ["成果", data.artifact_id],
      ["文章 / 来源版本", `${data.canonical_id}\n${data.version_id}`],
    ]);
    section(root, "摘要", data.summary);
    section(root, "相关性", data.relevance);
    section(
      root,
      "局限与缺口",
      data.limitations.length ? data.limitations.join("\n") : "未记录额外局限；仍需复核语义支持。",
    );
    section(
      root,
      "规则评分 · 仅作诊断，不代表真实性",
      `${data.rule_score.score} / ${data.rule_score.max_score}`,
    );
    const diagnostic = node("details");
    diagnostic.append(node("summary", "规则评分依据与版本（诊断记录）"));
    details(diagnostic, [
      ["规则版本", data.rule_score.rule_engine_version],
      ["配置版本", data.rule_score.config_version],
      ["规则级别", data.rule_score.level],
      ["快速规则命中", data.rule_score.fast_rejected ? "是；不会据此隐藏或删除材料" : "否"],
      ["评分明细", data.rule_score.details],
    ]);
    root.append(diagnostic);
    const semantic = data.semantic_score as {
      conclusion: string;
      dimensions: {
        id: string;
        value: number | null;
        reason: string;
        evidence_quote?: string;
        metadata_basis?: string;
        scope: unknown;
      }[];
    };
    const decisions: Record<string, string> = {
      read: "建议阅读",
      defer: "暂缓",
      investigate: "进一步调查",
      unknown: "未知",
    };
    section(root, "语义选读判断", decisions[semantic.conclusion] ?? "未知");
    const dimensionLabels: Record<string, string> = {
      relevance: "相关性",
      verifiability: "证据可核查性",
      novelty: "知识增量",
      freshness: "时效变化",
      explanatory_depth: "解释深度",
      actionability: "潜在用途",
      corroboration: "交叉支持 / 争议",
      attention_return: "注意力回报",
    };
    for (const dimension of semantic.dimensions) {
      details(root, [
        [
          dimensionLabels[dimension.id] ?? dimension.id,
          `${dimension.value ?? "unknown"} / 3 · ${dimension.reason}`,
        ],
        ["依据", dimension.evidence_quote ?? dimension.metadata_basis],
        ["判断范围", dimension.scope],
      ]);
    }
    root.append(node("h3", "主张与精确引文"));
    const claims = node("ol");
    for (const claim of data.claims) {
      const item = node("li");
      item.append(node("p", claim.claim), node("blockquote", claim.quote));
      details(item, [
        ["主张类型", claim.epistemic_type],
        ["定位状态", claim.locator.quote_status],
        ["引用版本", claim.locator.version_id],
        ["引文 hash", claim.locator.quote_hash],
      ]);
      for (const [index, location] of claim.locator.locations.entries()) {
        item.append(
          node(
            "p",
            `位置 ${index + 1}：行 ${location.line_start}–${location.line_end}；字符 [${location.character_start}, ${location.character_end})；字节 [${location.byte_start}, ${location.byte_end})。`,
          ),
        );
      }
      if (claim.locator.quote_status === "ambiguous")
        item.append(node("p", "存在多处候选，未选择单一位置。"));
      if (!claim.locator.locations.length)
        item.append(node("p", "没有精确位置，不能视为引用定位通过。"));
      claims.append(item);
    }
    root.append(data.claims.length ? claims : node("p", "暂无主张，请核对上方局限与缺口。"));
    root.append(node("p", `字符偏移单位：${data.character_offset_unit}`));
    section(root, "AI 后续建议 · 非 owner 判断", data.next_actions);
    section(root, "待复核事项", data.review_queue);
    root.append(node("h3", "模型与 Skill 来源"));
    details(root, [
      ["Provider", data.provenance.provider],
      ["请求模型", data.provenance.requested_model],
      ["回执实际模型", data.provenance.actual_models],
      ["Skill 版本与 hash", data.provenance.skill],
      ["提示版本", data.provenance.prompt_version],
      ["处理修订", data.provenance.processing_revision],
      ["语义评分来源", data.provenance.scoring],
      ["Curator 来源映射", data.provenance.curator_source],
      [
        "引用取得方式",
        data.provenance.quotation_method === "source-lines-v1"
          ? "模型选择原文片段，系统提取原文"
          : "模型引用文字，系统逐字校验",
      ],
    ]);
    const raw = node("details");
    raw.append(node("summary", "原文 · 纯文本（展开核对引用）"));
    const pre = node("pre", data.source_text);
    pre.tabIndex = 0;
    pre.setAttribute("aria-label", "原文纯文本");
    raw.append(pre);
    root.append(raw);
    const selection = get("wiki-claims");
    selection.replaceChildren();
    data.claims.forEach((claim, index) => {
      const label = node("label");
      label.setAttribute("for", `claim-${index}`);
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.id = `claim-${index}`;
      label.append(checkbox, document.createTextNode(`${index + 1}. ${claim.claim}`));
      selection.append(label);
    });
    if (!data.claims.length) selection.append(node("p", "当前文章没有主张；修订仅引用来源版本。"));
    put("judgment-binding", `当前绑定：${data.version_id} / ${data.artifact_id}`);
  }
  const stateLabels: Record<string, string> = {
    queued: "等待",
    running: "运行中",
    succeeded: "已完成",
    failed: "失败",
    blocked: "受阻",
    interrupted: "中断",
    outcome_unknown: "结果未知",
    conflict: "冲突",
  };
  const stageLabels: Record<string, string> = {
    snapshot: "原文快照",
    rule_score: "规则评分",
    semantic_score: "语义选读",
    curate: "Curator 加工",
    validate_quotes: "引用定位",
    commit_result: "提交成果",
    export: "导出",
  };
  function renderJobs(jobs: SafeJob[]) {
    put(
      "jobs-status",
      jobs.length
        ? `显示最近 ${jobs.length} 个阶段（最多 50 个，非全部历史）。`
        : "暂无任务。填写来源版本与问题后运行本批。",
    );
    const signature = JSON.stringify([
      jobs,
      jobs.map((job) => !job.next_retry_at || job.next_retry_at <= Date.now()),
    ]);
    if (signature === jobsSignature) return;
    jobsSignature = signature;
    const list = get("jobs");
    const focused = (document.activeElement as HTMLElement | null)?.id;
    list.replaceChildren();
    for (const job of jobs) {
      const item = node("li");
      item.className = "job-row";
      item.append(
        node(
          "strong",
          `${stageLabels[job.stage] ?? job.stage} · ${stateLabels[job.state] ?? job.state}`,
        ),
      );
      item.append(node("p", job.version_id), node("code", job.job_id));
      item.append(
        node(
          "p",
          `修订 ${job.processing_revision} · 更新 ${new Date(job.updated_at).toLocaleString("zh-CN")}`,
        ),
      );
      if (job.error_class) item.append(node("p", explanation(new Error(job.error_class))));
      if (job.next_retry_at)
        item.append(
          node("p", `可重试时间：${new Date(job.next_retry_at).toLocaleString("zh-CN")}`),
        );
      if (["failed", "blocked", "interrupted", "outcome_unknown"].includes(job.state)) {
        const button = document.createElement("button");
        button.type = "button";
        button.id = `retry-${job.job_id}`;
        button.textContent = "重试此阶段";
        button.setAttribute(
          "aria-label",
          `重试 ${stageLabels[job.stage] ?? job.stage}，${job.version_id}`,
        );
        button.dataset.eligible = String(
          (!job.next_retry_at || job.next_retry_at <= Date.now()) &&
            !jobs.some(
              (prior) =>
                prior.version_id === job.version_id &&
                prior.processing_revision === job.processing_revision &&
                prior.stage_index < job.stage_index &&
                prior.state !== "succeeded",
            ),
        );
        button.addEventListener("click", () => {
          if (button.disabled) return;
          const warning =
            job.state === "outcome_unknown"
              ? "调用结果未知：此前外部调用可能已经计费，重试可能重复计费。"
              : "将仅重试此阶段，可能产生新的模型调用费用；成功阶段会复用。";
          if (
            !browser.confirm(
              `${warning}\n${job.job_id}\n暂停期间的手动重试不会清除全局暂停意图。确认重试？`,
            )
          )
            return;
          void mutate(`/api/jobs/${job.job_id}/retry`, {}, "已接受重试，请查看阶段状态。");
        });
        item.append(button);
      }
      list.append(item);
    }
    if (focused?.startsWith("retry-")) document.getElementById(focused)?.focus();
  }
  function selectedVersions() {
    return value("batch-versions")
      .trim()
      .split(/[\s,，]+/)
      .filter(Boolean);
  }
  function selectable(item: InboxItem) {
    return (
      item.state === "captured" &&
      typeof item.version_id === "string" &&
      versionPattern.test(item.version_id) &&
      ["unprocessed", "needs_attention"].includes(item.processing_state)
    );
  }
  function inboxDate(date: string | number | null) {
    if (date === null || !Number.isFinite(new Date(date).getTime())) return "未知";
    return new Date(date).toLocaleString("zh-CN");
  }
  function validateInbox(data: InboxView) {
    if (
      !data ||
      !Array.isArray(data.items) ||
      data.items.length > 100 ||
      !data.scan ||
      typeof data.scan.configured !== "boolean" ||
      !["idle", "running", "succeeded", "failed"].includes(data.scan.state)
    )
      throw new Error("invalid_response");
    if (!Array.isArray(data.scan.issues) || data.scan.issues.length > 100)
      throw new Error("invalid_response");
    const counts = [
      data.scan.discovered,
      data.scan.imported,
      data.scan.unchanged,
      data.scan.waiting_stable,
      data.scan.excluded,
      data.scan.failed,
    ];
    if (counts.some((count) => !Number.isSafeInteger(count) || count < 0))
      throw new Error("invalid_response");
    for (const item of data.items) {
      if (
        !item ||
        typeof item.title !== "string" ||
        !inboxPattern.test(item.entry_id) ||
        typeof item.media_type !== "string" ||
        typeof item.synced_at !== "string" ||
        !Number.isFinite(item.updated_at) ||
        !["captured", "missing_body", "unsupported", "failed"].includes(item.state) ||
        !["partial", "unknown"].includes(item.observed_source_completeness) ||
        !["unprocessed", "queued", "running", "ready", "needs_attention"].includes(
          item.processing_state,
        )
      )
        throw new Error("invalid_response");
    }
  }
  function renderInbox(data: InboxView) {
    validateInbox(data);
    inbox = data;
    inboxAvailable = true;
    const scan = data.scan;
    const scanStates = {
      idle: "待检查",
      running: "检查中",
      succeeded: "检查完成",
      failed: "检查失败",
    };
    put(
      "inbox-status",
      scan.configured
        ? `${scanStates[scan.state]} · 最近检查：${inboxDate(scan.last_scan_at)}。本次发现 ${scan.discovered} 篇，新增 ${scan.imported} 篇，内容未变 ${scan.unchanged} 篇，等待文件稳定 ${scan.waiting_stable} 篇，范围外 ${scan.excluded} 篇，失败 ${scan.failed} 篇。显示最近 ${data.items.length} 篇（最多 100 篇）${scan.error_class ? ` · ${explanation(new Error(scan.error_class))}` : ""}`
        : "尚未配置 IMA 自动收件。请在本机服务配置中指定既有同步目录；本页不接受文件路径。",
    );
    const issues = get("inbox-issues");
    issues.replaceChildren();
    issues.hidden = !scan.issues.length;
    if (scan.issues.length) {
      issues.append(
        node(
          "p",
          "已有的旧快照保留；以下源文件的新变化未接收。请核对同步文件或恢复来源后再次检查。",
        ),
      );
      const list = node("ul");
      for (const issue of scan.issues.slice(0, 20)) {
        const filename =
          typeof issue?.filename === "string" && issue.filename.length <= 512
            ? issue.filename
            : "文件名不可用";
        const code = typeof issue?.error_class === "string" ? issue.error_class : "internal_error";
        list.append(node("li", `${filename} · ${explanation(new Error(code))}`));
      }
      issues.append(list, node("p", "仅列出本次检查记录的前 20 项异常；完整失败数量见收件状态。"));
    }
    if (inboxManagedSelection) {
      const selected = selectedVersions();
      const remaining = selected.filter((version) =>
        data.items.some((item) => item.version_id === version && selectable(item)),
      );
      if (remaining.length !== selected.length)
        input("batch-versions").value = remaining.join("\n");
    }
    const signature = JSON.stringify(data.items);
    if (signature === inboxSignature) return;
    inboxSignature = signature;
    const root = get("inbox-items");
    const focused = (document.activeElement as HTMLElement | null)?.dataset.inboxFocus;
    root.replaceChildren();
    const captureLabels = {
      captured: "已保存快照",
      missing_body: "缺少正文",
      unsupported: "格式暂不支持",
      failed: "收件失败",
    };
    const processingLabels = {
      unprocessed: "尚未加工",
      queued: "等待加工",
      running: "正在加工",
      ready: "成果可读",
      needs_attention: "加工待检查",
    };
    const mediaLabels: Record<string, string> = {
      wechat: "微信",
      article: "文章",
      web: "网页",
      webpage: "网页",
      pdf: "PDF",
      text: "文本",
    };
    data.items.forEach((item, index) => {
      const row = node("li");
      const label = node("label");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.id = `inbox-select-${index}`;
      checkbox.dataset.inboxFocus = `${item.entry_id}:select`;
      checkbox.dataset.version = item.version_id ?? "";
      checkbox.dataset.eligible = String(selectable(item));
      checkbox.setAttribute("aria-label", `选择文章：${item.title}`);
      // Commit the selection before the document's bubbling input listener redraws it.
      checkbox.addEventListener("input", () => {
        if (checkbox.disabled || !item.version_id) {
          refreshButtons();
          return;
        }
        const prior = selectedVersions().filter((version) =>
          inbox?.items.some((record) => record.version_id === version && selectable(record)),
        );
        const selected = checkbox.checked
          ? [...new Set([...prior, item.version_id])]
          : prior.filter((version) => version !== item.version_id);
        if (selected.length <= 5) {
          inboxManagedSelection = true;
          input("batch-versions").value = selected.join("\n");
        }
        refreshButtons();
      });
      label.setAttribute("for", checkbox.id);
      label.append(checkbox, document.createTextNode(item.title || "未命名文章"));
      row.append(label);
      const meta = node(
        "p",
        `${Object.hasOwn(mediaLabels, item.media_type) ? mediaLabels[item.media_type] : "IMA 材料"} · 同步时间：${inboxDate(item.synced_at)} · 收件更新：${inboxDate(item.updated_at)}`,
      );
      meta.className = "meta";
      row.append(
        meta,
        node(
          "p",
          `${captureLabels[item.state]} · ${processingLabels[item.processing_state]} · ${item.observed_source_completeness === "partial" ? "来源提示部分原文（partial），尚未取得完整内容。" : "原文完整性未知（收件不等于取得全文）。"}`,
        ),
      );
      for (const error of [item.error_class, item.processing_error])
        if (error) row.append(node("p", explanation(new Error(error))));
      const actions = node("div");
      actions.className = "actions";
      if (
        item.state === "captured" &&
        typeof item.version_id === "string" &&
        versionPattern.test(item.version_id)
      ) {
        const preview = document.createElement("button");
        preview.type = "button";
        preview.textContent = "预览原文";
        preview.dataset.inboxFocus = `${item.entry_id}:preview`;
        preview.setAttribute("aria-label", `预览原文：${item.title}`);
        preview.addEventListener("click", () => {
          if (!preview.disabled) void previewInbox(item);
        });
        actions.append(preview);
      }
      if (
        item.processing_state === "ready" &&
        typeof item.artifact_id === "string" &&
        artifactPattern.test(item.artifact_id)
      ) {
        const open = document.createElement("button");
        open.type = "button";
        open.textContent = "打开阅读";
        open.dataset.inboxFocus = `${item.entry_id}:open`;
        open.setAttribute("aria-label", `打开阅读：${item.title}`);
        open.addEventListener("click", () => {
          if (!open.disabled && item.artifact_id) {
            input("artifact-id").value = item.artifact_id;
            void openArticle();
          }
        });
        actions.append(open);
      }
      row.append(actions);
      root.append(row);
    });
    if (!data.items.length)
      root.append(
        node(
          "li",
          "暂无新收件。已配置的 IMA 同步任务落盘后，系统会自动检查；也可点击“检查新收件”。",
        ),
      );
    if (focused)
      for (const element of [
        ...Array.from(root.querySelectorAll<HTMLInputElement>("input")),
        ...Array.from(root.querySelectorAll<HTMLButtonElement>("button")),
      ])
        if (element.dataset.inboxFocus === focused) element.focus();
  }
  async function previewInbox(item: InboxItem) {
    if (busy || previewLoading || expired || stopped || !inboxAvailable) return;
    previewLoading = true;
    const root = get("inbox-preview");
    root.hidden = true;
    root.setAttribute("aria-busy", "true");
    put("inbox-preview-status", "正在核对已保存的原文快照…");
    refreshButtons();
    try {
      const data = await api<{
        entry_id: string;
        title: string;
        version_id: string;
        source_text: string;
        source_url: string | null;
        source_completeness: "complete" | "partial" | "unknown";
      }>(`/api/inbox/${item.entry_id}/source`);
      if (expired || stopped) return;
      if (
        data.entry_id !== item.entry_id ||
        data.version_id !== item.version_id ||
        typeof data.title !== "string" ||
        typeof data.source_text !== "string" ||
        !(data.source_url === null || typeof data.source_url === "string") ||
        !["complete", "partial", "unknown"].includes(data.source_completeness)
      )
        throw new Error("invalid_response");
      root.replaceChildren();
      const heading = node("h3", data.title);
      heading.tabIndex = -1;
      root.append(
        heading,
        node(
          "p",
          data.source_completeness === "partial"
            ? "部分原文；不能据此假定已取得全文。"
            : data.source_completeness === "complete"
              ? "来源标记完整；仍需核对文章上下文。"
              : "原文完整性未知；当前展示已保存快照。",
        ),
      );
      if (data.source_url) root.append(node("p", `来源地址（仅文字）：${data.source_url}`));
      const pre = node("pre", data.source_text);
      pre.tabIndex = 0;
      pre.setAttribute("aria-label", "收件原文纯文本");
      root.append(pre);
      root.hidden = false;
      put(
        "inbox-preview-status",
        "已核对快照并打开原文。下方成果绑定与判断草稿保持原样；尚未调用模型。",
      );
      heading.focus();
    } catch (error) {
      put("inbox-preview-status", `预览失败 · ${explanation(error)}`);
    } finally {
      previewLoading = false;
      root.setAttribute("aria-busy", "false");
      refreshButtons();
    }
  }
  function renderBackup(data: BackupStatus | undefined) {
    backup = data;
    const states = { idle: "空闲", running: "运行中", succeeded: "已完成", failed: "失败" };
    for (const target of backupTargets) {
      const status = data?.[target];
      if (!status?.configured) {
        put(
          `backup-${target}-status`,
          target === "independent" ? "尚未配置 · 尚无跨盘备份" : "尚未配置",
        );
        continue;
      }
      const id =
        typeof status.latest_backup_id === "string" &&
        /^backup-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
          status.latest_backup_id,
        )
          ? status.latest_backup_id
          : "尚无有效 ID";
      const time =
        typeof status.latest_backup_at === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(status.latest_backup_at)
          ? status.latest_backup_at
          : "未知时间";
      put(
        `backup-${target}-status`,
        `${Object.hasOwn(states, status.state) ? states[status.state] : "状态未知"} · 最新备份：${id} · ${time} · ${status.verified ? "校验通过" : "尚未通过校验"} · ${status.completeness === "complete" ? "完整" : status.completeness === "incomplete" ? "不完整" : "完整性未知"} · ${target === "independent" && status.machine_failure_protected && status.verified && status.completeness === "complete" ? "已有跨盘保护副本（按启动配置）" : "尚无已验证的坏机保护"}${status.last_error ? ` · ${explanation(new Error(status.last_error))}` : ""}`,
      );
    }
    const recovery = data?.recovery;
    put(
      "backup-recovery-status",
      `离线恢复候选：${recovery && Object.hasOwn(states, recovery.state) ? states[recovery.state] : "尚未创建"}${recovery?.last_error ? ` · ${explanation(new Error(recovery.last_error))}` : ""}。不替换或启动当前服务。`,
    );
  }
  async function poll() {
    if (polling || expired || stopped || document.hidden) return;
    browser.clearTimeout(timer);
    polling = true;
    refreshButtons();
    try {
      const results = await Promise.allSettled([
        api<{
          paused: boolean;
          machine?: { claims_stopped: boolean; active: boolean };
          active: boolean;
          background_error: string | null;
          backup?: BackupStatus;
        }>("/api/control/status"),
        api<SafeJob[]>("/api/jobs"),
        api<InboxView>("/api/inbox"),
      ]);
      if (expired || stopped) return;
      const [statusResult, jobsResult, inboxResult] = results;
      try {
        if (inboxResult.status === "rejected") throw inboxResult.reason;
        renderInbox(inboxResult.value);
      } catch (error) {
        inboxAvailable = false;
        put(
          "inbox-status",
          `收件箱暂不可用 · ${explanation(error)}。其余工作台功能仍可使用；已有收件仅为上次快照。`,
        );
      }
      if (statusResult.status === "rejected") throw statusResult.reason;
      if (jobsResult.status === "rejected") throw jobsResult.reason;
      const status = statusResult.value;
      const jobs = jobsResult.value;
      if (
        typeof status.paused !== "boolean" ||
        typeof status.active !== "boolean" ||
        !Array.isArray(jobs) ||
        jobs.length > 50
      )
        throw new Error("invalid_response");
      ready = true;
      hardPaused = status.paused;
      cloudMachine = status.machine !== undefined;
      get("machine-emergency-pause").hidden = !cloudMachine;
      (get("machine-emergency-pause") as HTMLButtonElement).disabled = false;
      active = status.active || status.machine?.active === true;
      failures = 0;
      put(
        "service-status",
        status.background_error
          ? `服务：${explanation(new Error(status.background_error))}`
          : "服务：已连接",
      );
      put(
        "pause-status",
        status.paused
          ? "自动处理：已暂停"
          : status.machine?.claims_stopped
            ? "新任务：停止领取；反馈同步继续"
            : "自动处理：已恢复",
      );
      put("work-status", active ? "当前工作：后台处理中" : "当前工作：空闲");
      put(
        "checked-status",
        `最近检查：${new Date().toLocaleString("zh-CN")} · 证据：控制状态与任务 API`,
      );
      renderBackup(status.backup);
      renderJobs(jobs);
      put("poll-status", "状态已更新；页面可见时每 5 秒检查，不会调用模型。");
    } catch (error) {
      ready = false;
      failures++;
      if (!expired) {
        put("service-status", "服务：状态未知");
        put("pause-status", "自动处理：待重新检查");
        put("work-status", "当前工作：状态已过时");
        put(
          "poll-status",
          `加载失败 · ${explanation(error)} ${failures >= 5 ? "已停止自动检查，请手动刷新。" : "已降低检查频率。"}`,
        );
        put("jobs-status", "加载失败；已有队列仅为上次快照。");
        for (const target of backupTargets)
          put(`backup-${target}-status`, "状态已过时，请刷新后再操作。");
      }
    } finally {
      polling = false;
      refreshButtons();
      if (!expired && !stopped && !document.hidden && failures < 5)
        timer = browser.setTimeout(
          () => {
            void poll();
          },
          failures ? Math.min(60000, 5000 * 2 ** failures) : 5000,
        );
    }
  }
  async function mutate(url: string, body: unknown, success: string) {
    if (busy || expired) return;
    busy = true;
    put("action-status", "正在提交…请等待服务回执。");
    refreshButtons();
    try {
      const result = await api<Record<string, unknown>>(url, body);
      put(
        "action-status",
        `${success}${result.judgment_id ? ` ${show(result.judgment_id)}` : result.revision_id ? ` ${show(result.revision_id)}` : result.batch_id ? ` ${show(result.batch_id)}` : ""}`,
      );
      if (url === "/api/wiki-revisions") {
        input("wiki-mode").value = "next";
        input("wiki-previous").value = show(result.revision_id);
      }
      if (url === "/api/wiki-revisions" || url === "/api/judgments") await loadRecords();
      else await poll();
    } catch (error) {
      put("action-status", `操作失败 · ${explanation(error)}`);
    } finally {
      busy = false;
      refreshButtons();
    }
  }
  async function openArticle() {
    if (busy || expired) return;
    const id = value("artifact-id").trim();
    if (!artifactPattern.test(id)) {
      put("reader-status", explanation(new Error("invalid_read_id")));
      return;
    }
    const editorFields = [
      "judgment-question",
      "judgment-text",
      "judgment-decision",
      "judgment-reason",
      "wiki-question",
      "wiki-text",
      "wiki-mode",
      "wiki-previous",
      "wiki-reason",
      "wiki-dispute",
    ];
    const switching = boundArtifact !== id;
    if (
      switching &&
      editorFields.some((key) => value(key).trim()) &&
      !browser.confirm(
        "切换文章会改变判断与修订的来源绑定，并清空编辑区。请先保存或复制未保存文字。确认切换？",
      )
    )
      return;
    const selectedClaims = switching
      ? []
      : Array.from(get("wiki-claims").querySelectorAll<HTMLInputElement>("input"))
          .filter((checkbox) => checkbox.checked)
          .map((checkbox) => checkbox.id);
    const sequence = ++articleSequence;
    busy = true;
    article = null;
    get("article-content").hidden = true;
    put("reader-status", "正在加载文章并核对来源…");
    get("article-content").setAttribute("aria-busy", "true");
    refreshButtons();
    try {
      const data = await api<Article>(`/api/artifacts/${id}`);
      if (sequence !== articleSequence || expired || stopped) return;
      if (
        data.artifact_id !== id ||
        !versionPattern.test(data.version_id) ||
        !Array.isArray(data.claims)
      )
        throw new Error("invalid_response");
      renderArticle(data);
      // Do not discard a draft until the replacement has actually loaded and rendered.
      if (switching) {
        for (const key of editorFields) input(key).value = "";
        pending.delete("judgment");
        pending.delete("wiki");
        boundArtifact = id;
      }
      article = data;
      for (const key of selectedClaims) {
        const checkbox = document.getElementById(key) as HTMLInputElement | null;
        if (checkbox) checkbox.checked = true;
      }
      put("reader-status", "文章已打开。请先核对完整性、局限与引用，再写下自己的判断。");
      get("reader-heading").focus();
    } catch (error) {
      get("article-content").hidden = true;
      put("reader-status", `加载失败 · ${explanation(error)}`);
      put("judgment-binding", "文章未就绪；编辑文字保留，保存已禁用。");
    } finally {
      busy = false;
      get("article-content").setAttribute("aria-busy", "false");
      refreshButtons();
    }
  }
  async function loadRecords() {
    if (loadingRecords || expired || stopped) return;
    loadingRecords = true;
    refreshButtons();
    put("records-status", "正在加载已保存记录…");
    try {
      const [judgments, revisions] = await Promise.all([
        api<Record<string, unknown>[]>("/api/judgments"),
        api<Record<string, unknown>[]>("/api/wiki-revisions"),
      ]);
      if (expired || stopped) return;
      if (
        !Array.isArray(judgments) ||
        !Array.isArray(revisions) ||
        judgments.length > 50 ||
        revisions.length > 50
      )
        throw new Error("invalid_response");
      const root = get("records-content");
      root.replaceChildren();
      for (const [heading, rows, idKey] of [
        ["我的判断 · owner", judgments, "judgment_id"],
        ["Wiki 修订 · owner", revisions, "revision_id"],
      ] as const) {
        root.append(node("h3", heading));
        for (const row of rows) {
          const entry = node("details");
          entry.append(node("summary", `${show(row.question)} · ${show(row[idKey])}`));
          details(entry, [
            ["保存时间", new Date(Number(row.created_at)).toLocaleString("zh-CN")],
            ["正文", row.text],
            ["来源版本", row.source_version_ids ?? row.version_id],
          ]);
          if (idKey === "judgment_id")
            details(entry, [
              ["决定", row.decision],
              ["依据", row.reason],
              ["成果", row.artifact_id],
              ["AI 提案（独立作者）", row.ai_proposal ?? "无"],
            ]);
          else
            details(entry, [
              ["前版", row.previous_revision_id ?? "首版"],
              ["变更原因", row.change_reason],
              ["争议范围", row.dispute_scope],
              ["主张引用", row.claim_references],
            ]);
          root.append(entry);
        }
        if (!rows.length) root.append(node("p", "暂无已保存记录。"));
      }
      put("records-status", "记录已加载；每类最多 50 条。保存的正文与作者身份来自服务记录。");
    } catch (error) {
      put("records-status", `加载失败 · ${explanation(error)}`);
    } finally {
      loadingRecords = false;
      refreshButtons();
    }
  }
  function bindForm(id: string, callback: () => void) {
    get(`${id}-form`).addEventListener("submit", (event) => {
      event.preventDefault();
      if ((get(`${id}-submit`) as HTMLButtonElement).disabled) return;
      try {
        callback();
      } catch (error) {
        put("action-status", explanation(error));
      }
    });
  }
  bindForm("reading", () => {
    void submitReading();
  });
  bindForm("reading-feedback", () => {
    void submitReading(true);
  });
  get("reading-refresh").addEventListener("click", () => {
    if (!(get("reading-refresh") as HTMLButtonElement).disabled) void loadReading();
  });
  bindForm("batch", () => {
    void mutate("/api/batches", batchPayload(), "批次已接受；等待真实阶段回执。");
  });
  bindForm("artifact", () => {
    void openArticle();
  });
  bindForm("judgment", () => {
    void mutate("/api/judgments", judgmentPayload(), "已保存你的判断。");
  });
  bindForm("wiki", () => {
    void mutate("/api/wiki-revisions", wikiPayload(), "已保存 Wiki 实际正文。");
  });
  for (const target of backupTargets)
    for (const operation of backupOperations) {
      const id = `backup-${target}-${operation}`;
      get(id).addEventListener("click", () => {
        if ((get(id) as HTMLButtonElement).disabled) return;
        const label = target === "internal" ? "内置盘" : "独立磁盘";
        const warning =
          operation === "restore-candidate"
            ? `确认从${label}最新已校验备份创建离线恢复候选？仅写入固定空候选目录，不替换或启动当前服务，不启动新写入者。非空目录将拒绝覆盖。`
            : `确认创建${label}备份？将复制已登记数据到固定备份目标，可能需要一些时间。`;
        if (operation !== "verify" && !browser.confirm(warning)) return;
        void mutate(
          `/api/backup/${target}/${operation}`,
          {},
          operation === "restore-candidate"
            ? "已接受离线候选请求；不替换或启动当前服务，请查看恢复结果。"
            : "备份操作已接受，请查看校验结果。",
        );
      });
    }
  get("pause").addEventListener("click", () => {
    if (ready)
      void mutate(
        cloudMachine ? "/api/control/machine-admission" : "/api/control/pause",
        cloudMachine ? { stopped: true } : {},
        "停止领取意图已保存；当前调用仍可完成。",
      );
  });
  get("machine-emergency-pause").addEventListener("click", () => {
    if (
      ready &&
      cloudMachine &&
      browser.confirm("紧急暂停可能使当前外部调用结果未知；已发生的费用不会撤销。确认暂停？")
    )
      void mutate("/api/control/pause", {}, "紧急暂停已保存；请核对在途调用回执。");
  });
  get("resume").addEventListener("click", () => {
    if (ready)
      void mutate(
        cloudMachine && !hardPaused ? "/api/control/machine-admission" : "/api/control/resume",
        cloudMachine && !hardPaused ? { stopped: false } : {},
        "恢复意图已保存；未知或冲突任务不会自动重试。",
      );
  });
  get("refresh").addEventListener("click", () => {
    failures = 0;
    void poll();
  });
  get("inbox-scan").addEventListener("click", () => {
    if ((get("inbox-scan") as HTMLButtonElement).disabled) return;
    void mutate("/api/inbox/scan", {}, "已请求检查固定 IMA 来源；收件不调用模型，请查看收件状态。");
  });
  input("batch-versions").addEventListener("input", () => {
    inboxManagedSelection = false;
  });
  get("load-records").addEventListener("click", () => {
    if (!busy && !expired) void loadRecords();
  });
  document.addEventListener("input", refreshButtons);
  document.addEventListener("change", refreshButtons);
  document.addEventListener("visibilitychange", () => {
    browser.clearTimeout(timer);
    if (!document.hidden && failures < 5) void poll();
  });
  browser.addEventListener("pagehide", () => {
    stopped = true;
    browser.clearTimeout(timer);
  });
  browser.addEventListener("pageshow", () => {
    stopped = false;
    if (failures < 5) void poll();
  });
  input("reading-minutes").value = "90";
  refreshButtons();
  if (!/^[a-f0-9]{64}$/.test(csrf)) sessionExpired();
  else {
    void poll();
    void loadReading();
  }
  return {
    readingPayload,
    feedbackPayload,
    loadReading,
    batchPayload,
    judgmentPayload,
    wikiPayload,
    renderArticle,
    poll,
    openArticle,
    loadRecords,
  };
}

export const CONSOLE_SCRIPT = `"use strict";\n(${mountConsole.toString()})(document, window);\n`;
