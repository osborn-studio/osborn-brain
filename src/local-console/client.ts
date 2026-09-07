/// <reference lib="dom" />
import type { BackupStatus } from "./backup-control.ts";
import type { BatchInput } from "./control.ts";
import type { ArticleReader } from "./reader.ts";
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
  let stopped = false;
  let failures = 0;
  let articleSequence = 0;
  let jobsSignature = "";
  const pending = new Map<string, { signature: string; key: string }>();
  const errors: Record<string, string> = {
    invalid_session: "会话已过期。请先复制未保存文字，再重新打开控制台。",
    invalid_csrf: "会话校验失效，请先复制未保存文字，再重新打开控制台。",
    invalid_origin: "请求来源校验失败，请使用本机控制台入口。",
    control_unavailable: "控制服务尚未接入，请检查服务配置。",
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
    disabled("batch-submit", unavailable || !ready || !valid(batchPayload));
    disabled("artifact-submit", unavailable || !artifactPattern.test(value("artifact-id").trim()));
    disabled("judgment-submit", unavailable || !article || !valid(() => judgmentPayload(false)));
    disabled("wiki-submit", unavailable || !article || !valid(() => wikiPayload(false)));
    disabled("pause", unavailable || !ready);
    disabled("resume", unavailable || !ready);
    disabled("refresh", expired || polling);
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
          active: boolean;
          background_error: string | null;
          backup?: BackupStatus;
        }>("/api/control/status"),
        api<SafeJob[]>("/api/jobs"),
      ]);
      if (expired || stopped) return;
      const [statusResult, jobsResult] = results;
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
      active = status.active;
      failures = 0;
      put(
        "service-status",
        status.background_error
          ? `服务：${explanation(new Error(status.background_error))}`
          : "服务：已连接",
      );
      put("pause-status", status.paused ? "自动处理：已暂停" : "自动处理：已恢复");
      put("work-status", status.active ? "当前工作：后台处理中" : "当前工作：空闲");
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
        pending.clear();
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
    if (ready) void mutate("/api/control/pause", {}, "暂停意图已保存；当前调用仍可完成。");
  });
  get("resume").addEventListener("click", () => {
    if (ready)
      void mutate("/api/control/resume", {}, "恢复意图已保存；未知或冲突任务不会自动重试。");
  });
  get("refresh").addEventListener("click", () => {
    failures = 0;
    void poll();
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
  refreshButtons();
  if (!/^[a-f0-9]{64}$/.test(csrf)) sessionExpired();
  else void poll();
  return {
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
