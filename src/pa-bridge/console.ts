/// <reference lib="dom" />
import { ApiError, apiFailure, apiJson, MAX_BODY_BYTES } from "../local-console/api.ts";
import type { ConsoleExtension } from "../local-console/server.ts";

export interface BridgeCandidate {
  candidate_id: string;
  question: string;
  text: string;
  content_sha256: string;
  previous_revision_id: string | null;
  previous_content_sha256: string | null;
  previous_text?: string | null;
  claim_refs: { claim_id: string; mapping_id: string; quote: string; start: number; end: number }[];
  review_status: string;
  validity: unknown;
  generation_method?: string;
}

const ID = "[a-zA-Z0-9_-]{1,128}";
const bridgeRoutes = [
  ["GET", /^\/api\/bridge$/],
  ["GET", new RegExp(`^/api/bridge/sources/(${ID})$`)],
  ["GET", new RegExp(`^/api/bridge/candidates/(${ID})$`)],
  ["POST", /^\/api\/bridge\/candidates$/],
  ["POST", /^\/api\/bridge\/accept$/],
] as const;

async function body(request: Request): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") ?? ""))
    throw new ApiError(415, "json_required");
  if (request.headers.has("content-encoding")) throw new ApiError(415, "encoding_not_supported");
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BODY_BYTES))
    throw new ApiError(413, "body_too_large");
  if (!request.body) throw new ApiError(400, "invalid_json");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ApiError(408, "body_timeout")), 5000);
  });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), timeout]);
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > MAX_BODY_BYTES) throw new ApiError(413, "body_too_large");
      chunks.push(next.value);
    }
    if (length !== null && bytes !== Number(length)) throw new ApiError(400, "invalid_json");
    const data: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    );
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new ApiError(400, "invalid_input");
    return data as Record<string, unknown>;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, "invalid_json");
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
function keys(data: Record<string, unknown>, expected: string[]): void {
  if (
    Object.keys(data).length !== expected.length ||
    expected.some((key) => !Object.hasOwn(data, key))
  )
    throw new ApiError(400, "invalid_input");
}
function string(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || !value.isWellFormed())
    throw new ApiError(400, "invalid_input");
  return value;
}
function id(value: unknown): string {
  const result = string(value, 128);
  if (!new RegExp(`^${ID}$`).test(result)) throw new ApiError(400, "invalid_input");
  return result;
}
function previous(value: unknown): string | null {
  return value === null ? null : id(value);
}

export function createBridgeConsole(port: BridgeConsolePort): ConsoleExtension {
  return {
    html: BRIDGE_HTML,
    script: `(${mountBridgeConsole.toString()})(document, window);`,
    async handle(request, url, sessions) {
      if (url.pathname !== "/api/bridge" && !url.pathname.startsWith("/api/bridge/")) return null;
      try {
        const matches = bridgeRoutes.filter(([, pattern]) => pattern.test(url.pathname));
        if (!matches.length) throw new ApiError(404, "not_found");
        const route = matches.find(([method]) => method === request.method);
        if (!route) {
          const response = apiJson({ error: { code: "method_not_allowed" } }, 405);
          response.headers.set("Allow", matches.map(([method]) => method).join(", "));
          return response;
        }
        const write = request.method === "POST";
        if (write && request.headers.get("origin") !== url.origin)
          throw new ApiError(403, "invalid_origin");
        sessions.authenticate(request, url.origin, write);
        if (request.headers.has("content-encoding"))
          throw new ApiError(415, "encoding_not_supported");
        const recordId = route[1].exec(url.pathname)?.[1] ?? "";
        if (!write) {
          if (url.pathname === "/api/bridge") return apiJson(await port.status());
          if (url.pathname.startsWith("/api/bridge/sources/"))
            return apiJson(await port.source(recordId));
          return apiJson(await port.candidate(recordId));
        }
        const data = await body(request);
        if (url.pathname === "/api/bridge/candidates") {
          keys(data, [
            "idempotency_key",
            "question",
            "mapping_ids",
            "previous_revision_id",
            "evaluation_period_id",
          ]);
          if (
            !Array.isArray(data.mapping_ids) ||
            data.mapping_ids.length < 1 ||
            data.mapping_ids.length > 20
          )
            throw new ApiError(400, "invalid_input");
          const mappingIds = data.mapping_ids.map(id);
          if (new Set(mappingIds).size !== mappingIds.length)
            throw new ApiError(400, "invalid_input");
          return apiJson(
            await port.propose({
              idempotency_key: id(data.idempotency_key),
              question: string(data.question, 4096),
              mapping_ids: mappingIds,
              previous_revision_id: previous(data.previous_revision_id),
              evaluation_period_id: id(data.evaluation_period_id),
            }),
            201,
          );
        }
        keys(data, [
          "idempotency_key",
          "candidate_id",
          "expected_content_sha256",
          "previous_revision_id",
          "change_reason",
        ]);
        if (
          typeof data.expected_content_sha256 !== "string" ||
          !/^[a-f0-9]{64}$/.test(data.expected_content_sha256)
        )
          throw new ApiError(400, "invalid_input");
        return apiJson(
          await port.accept({
            idempotency_key: id(data.idempotency_key),
            candidate_id: id(data.candidate_id),
            expected_content_sha256: data.expected_content_sha256,
            previous_revision_id: previous(data.previous_revision_id),
            change_reason: string(data.change_reason, 4096),
          }),
          201,
        );
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        const errors: Record<string, number> = {
          source_access_blocked: 403,
          external_processing_denied: 403,
          source_identity_conflict: 409,
          actor_binding_required: 403,
        };
        if (Object.hasOwn(errors, code)) return apiJson({ error: { code } }, errors[code]);
        return apiFailure(error);
      }
    },
  };
}

export const BRIDGE_HTML = `<style>
#brain-bridge { border-top: 3px solid var(--accent); margin-top: 2rem; padding-top: 1.5rem; }
#brain-bridge * { box-sizing: border-box; }
#brain-bridge input:not([type=checkbox]), #brain-bridge textarea, #brain-bridge select { display: block; width: 100%; font: inherit; color: inherit; margin: .5rem 0 1rem; padding: .5rem; border: 1px solid var(--line); background: white; }
#brain-bridge button { font: inherit; padding: .5rem .75rem; color: var(--accent); background: white; border: 1px solid var(--accent); border-radius: .25rem; cursor: pointer; margin: .5rem .5rem .5rem 0; }
#brain-bridge button:disabled { opacity: .5; cursor: default; }
#brain-bridge :focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }
#brain-bridge pre { white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; background: #f5f7f8; padding: 1rem; }
#brain-bridge p, #brain-bridge li { overflow-wrap: anywhere; }
#brain-bridge fieldset { border: 1px solid var(--line); margin: 1rem 0; padding: 1rem; min-width: 0; }
#brain-bridge .bridge-columns { display: grid; gap: 1rem; }
#brain-bridge .bridge-source { padding: .5rem 0; border-bottom: 1px solid var(--line); }
#brain-bridge mark { background: #fff0b3; color: #202b32; }
@media(min-width:48rem) { #brain-bridge .bridge-columns { grid-template-columns: 1fr 1fr; } }
</style>
<section id="brain-bridge" aria-labelledby="bridge-title">
<h2 id="bridge-title">PA → Brain · 引用型 Wiki</h2>
<p>本机合成工程验收 · 离线加工，不调用外部模型。选择来源、核对引用后，由你明确接受修订。</p>
<p id="bridge-status" role="status" aria-live="polite">正在读取交接资料…</p>
<button id="bridge-refresh" type="button">刷新交接状态</button>
<p>刷新会清除已打开的正文和核对勾选；请重新打开候选审阅。填写的问题和理由会保留。</p>
<form id="bridge-propose-form">
<fieldset><legend>1 · 选择需要加工的来源</legend><div id="bridge-sources"></div></fieldset>
<label for="bridge-question">Wiki 要回答的问题</label><textarea id="bridge-question" required maxlength="4096" rows="3"></textarea>
<label for="bridge-period">评测期标识</label><input id="bridge-period" required maxlength="128" placeholder="例如 2026-09-s2-fixture">
<label for="bridge-previous">上一版基线</label><select id="bridge-previous"><option value="">新建 Wiki</option></select>
<button type="submit" id="bridge-propose">生成离线引用候选</button>
</form>
<h3>2 · 查看候选与原始证据</h3><div id="bridge-candidates"></div>
<section id="bridge-detail" aria-labelledby="bridge-detail-title" hidden>
<h3 id="bridge-detail-title">候选修订</h3><p id="bridge-candidate-meta"></p>
<div class="bridge-columns"><div><h4>上一版基线</h4><pre id="bridge-before"></pre></div><div><h4>候选正文</h4><pre id="bridge-after"></pre></div></div>
<h4>引用列表</h4><ul id="bridge-claims"></ul>
<form id="bridge-accept-form"><fieldset><legend>3 · 明确接受这一版</legend>
<label><input type="checkbox" id="bridge-confirm" required> 我已核对引用及修改范围</label>
<label for="bridge-reason">接受理由与修改范围</label><textarea id="bridge-reason" rows="3" required maxlength="4096"></textarea>
<button id="bridge-accept" type="submit" disabled>接受候选为 Wiki 修订</button>
<p>接受时核对候选摘要和前版；发现新修订时保留冲突，不覆盖现有正文。</p>
</fieldset></form></section>
<section id="bridge-evidence" aria-labelledby="bridge-evidence-title" hidden><h3 id="bridge-evidence-title">来源与引用位置</h3><p id="bridge-source-meta"></p><pre id="bridge-source-text"></pre></section>
<h3>已保存的 Wiki 修订</h3><div id="bridge-revisions"></div>
</section>`;

/** Self-contained and stringified as an external CSP-compatible script. All records use textContent. */
export function mountBridgeConsole(
  document: Document,
  browser: Pick<Window, "crypto">,
  fetcher: typeof fetch = fetch,
) {
  const get = (id: string) => {
    const found = document.getElementById(id);
    if (!found) throw new Error("missing_bridge_element");
    return found;
  };
  const input = (id: string) => get(id) as HTMLInputElement;
  const node = (tag: string, text = "") => {
    const element = document.createElement(tag);
    element.textContent = text;
    return element;
  };
  const status = (text: string) => {
    get("bridge-status").textContent = text;
  };
  let selected: BridgeCandidate | null = null;
  let reasonCandidateId: string | null = null;
  let busy = false;
  const requestKeys = new Map<string, string>();
  const identity = (kind: string, payload: unknown) => {
    const key = `${kind}:${JSON.stringify(payload)}`;
    const prior = requestKeys.get(key);
    if (prior) return prior;
    const created = `ui_${browser.crypto.randomUUID()}`;
    requestKeys.set(key, created);
    return created;
  };
  async function api(path: string, payload?: unknown): Promise<unknown> {
    const csrf = document.querySelector<HTMLMetaElement>('meta[name="csrf-token"]')?.content ?? "";
    const response = await fetcher(path, {
      method: payload ? "POST" : "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: payload ? { "Content-Type": "application/json", "X-CSRF-Token": csrf } : {},
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
    const value = await response.json();
    if (!response.ok) throw new Error(value?.error?.code ?? `http_${response.status}`);
    return value;
  }
  const acceptEnabled = () => {
    (get("bridge-accept") as HTMLButtonElement).disabled =
      busy ||
      !selected ||
      selected.review_status === "accepted" ||
      !input("bridge-confirm").checked ||
      !input("bridge-reason").value.trim();
  };
  function clearReview() {
    selected = null;
    input("bridge-confirm").checked = false;
    get("bridge-detail").hidden = true;
    get("bridge-evidence").hidden = true;
    for (const name of [
      "bridge-detail-title",
      "bridge-candidate-meta",
      "bridge-before",
      "bridge-after",
      "bridge-claims",
      "bridge-source-meta",
      "bridge-source-text",
    ])
      get(name).replaceChildren();
    acceptEnabled();
  }
  function clearSnapshot() {
    clearReview();
    for (const name of [
      "bridge-sources",
      "bridge-candidates",
      "bridge-revisions",
      "bridge-previous",
    ])
      get(name).replaceChildren();
  }
  async function action(work: () => Promise<void>) {
    if (busy) return;
    busy = true;
    (get("bridge-propose") as HTMLButtonElement).disabled = true;
    acceptEnabled();
    try {
      await work();
    } catch (error) {
      const code = error instanceof Error ? error.message : "unknown_error";
      if (
        [
          "source_access_blocked",
          "actor_binding_required",
          "invalid_session",
          "invalid_csrf",
        ].includes(code)
      )
        clearSnapshot();
      const explanations: Record<string, string> = {
        source_access_blocked: "来源已撤回、过期或权限不足，请刷新交接状态",
        external_processing_denied: "当前授权禁止外部模型加工",
        source_identity_conflict: "来源身份或版本冲突，需要核查交接包",
        actor_binding_required: "当前操作人尚未通过来源作用域绑定",
        revision_conflict: "基线已出现新修订，请刷新并重新比较差异",
        invalid_session: "本机会话已过期；保留填写内容后重新打开工作台",
        invalid_csrf: "会话校验未通过；保留填写内容后重新打开工作台",
        citation_span_mismatch: "引用与原始字节不一致，本候选暂停接受",
      };
      status(
        `操作未完成：${explanations[code] ?? code}。已保存修订不会被覆盖；填写的问题和理由已保留。`,
      );
    } finally {
      busy = false;
      (get("bridge-propose") as HTMLButtonElement).disabled = false;
      acceptEnabled();
    }
  }
  async function source(mappingId: string, claim?: BridgeCandidate["claim_refs"][number]) {
    get("bridge-evidence").hidden = true;
    get("bridge-source-text").textContent = "";
    const value = (await api(`/api/bridge/sources/${mappingId}`)) as Awaited<
      ReturnType<BridgeConsolePort["source"]>
    >;
    get("bridge-source-meta").textContent =
      `${JSON.stringify(value.source_ref)} · 正文 sha256: ${value.normalized_text_sha256}${claim ? ` · 引用坐标 [${claim.start}, ${claim.end}) UTF-8 bytes` : ""}`;
    const body = get("bridge-source-text");
    body.textContent = value.text;
    if (claim) {
      const bytes = new TextEncoder().encode(value.text);
      const decode = (data: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(data);
      if (
        !Number.isSafeInteger(claim.start) ||
        !Number.isSafeInteger(claim.end) ||
        claim.start < 0 ||
        claim.end < claim.start ||
        claim.end > bytes.length ||
        decode(bytes.slice(claim.start, claim.end)) !== claim.quote
      ) {
        selected = null;
        acceptEnabled();
        throw new Error("citation_span_mismatch");
      }
      body.replaceChildren(
        document.createTextNode(decode(bytes.slice(0, claim.start))),
        node("mark", claim.quote),
        document.createTextNode(decode(bytes.slice(claim.end))),
      );
    }
    get("bridge-evidence").hidden = false;
    get("bridge-source-text").setAttribute("tabindex", "-1");
    get("bridge-source-text").focus();
  }
  function show(candidate: BridgeCandidate) {
    selected = candidate;
    input("bridge-confirm").checked = false;
    if (reasonCandidateId !== candidate.candidate_id) input("bridge-reason").value = "";
    reasonCandidateId = candidate.candidate_id;
    get("bridge-detail").hidden = false;
    get("bridge-accept-form").hidden = candidate.review_status === "accepted";
    get("bridge-detail-title").textContent = candidate.question;
    get("bridge-candidate-meta").textContent =
      `${candidate.candidate_id} · ${candidate.review_status} · 有效性 ${JSON.stringify(candidate.validity)} · sha256 ${candidate.content_sha256} · 前版 ${candidate.previous_revision_id ?? "无"} / ${candidate.previous_content_sha256 ?? "无"}`;
    get("bridge-before").textContent =
      candidate.previous_text ??
      (candidate.previous_revision_id
        ? "前版正文不可用，请先刷新并核查基线。"
        : "新建 Wiki，没有上一版。");
    get("bridge-after").textContent = candidate.text;
    const claims = get("bridge-claims");
    claims.replaceChildren();
    for (const claim of candidate.claim_refs) {
      const row = node("li");
      const button = node("button", `查看引用 ${claim.claim_id}`) as HTMLButtonElement;
      button.type = "button";
      button.addEventListener("click", () => void action(() => source(claim.mapping_id, claim)));
      row.append(node("p", `${claim.quote} · [${claim.start}, ${claim.end}) UTF-8 bytes`), button);
      claims.append(row);
    }
    acceptEnabled();
  }
  async function refresh() {
    const previousValue = input("bridge-previous").value;
    const checked = new Set(
      Array.from(get("bridge-sources").querySelectorAll<HTMLInputElement>("input:checked")).map(
        (entry) => entry.value,
      ),
    );
    // Clear before awaiting: a failed or slow refresh cannot keep revoked content visible.
    clearSnapshot();
    const snapshot = (await api("/api/bridge")) as BridgeStatus;
    const sources = get("bridge-sources");
    sources.replaceChildren();
    if (!snapshot.sources.length) sources.append(node("p", "尚无已验证的交接来源。"));
    for (const entry of snapshot.sources) {
      const row = node("div");
      row.className = "bridge-source";
      const label = node("label");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.value = entry.mapping_id;
      checkbox.disabled = !entry.visible;
      checkbox.checked = entry.visible && checked.has(entry.mapping_id);
      label.append(checkbox, document.createTextNode(` ${entry.source_id} · ${entry.version_id}`));
      row.append(label, node("p", entry.visible ? "来源可用" : `来源不可用：${entry.reason}`));
      const preview = node("button", "查看来源原文") as HTMLButtonElement;
      preview.type = "button";
      preview.disabled = !entry.visible;
      preview.addEventListener("click", () => void action(() => source(entry.mapping_id)));
      row.append(preview);
      sources.append(row);
    }
    const candidates = get("bridge-candidates");
    candidates.replaceChildren();
    if (!snapshot.candidates.length)
      candidates.append(node("p", "尚无候选；请选择来源并填写问题。"));
    for (const entry of snapshot.candidates) {
      const button = node(
        "button",
        `审阅：${entry.question} · ${entry.review_status}`,
      ) as HTMLButtonElement;
      button.type = "button";
      button.addEventListener(
        "click",
        () =>
          void action(async () => {
            clearReview();
            show((await api(`/api/bridge/candidates/${entry.candidate_id}`)) as BridgeCandidate);
          }),
      );
      candidates.append(button);
    }
    const baseline = input("bridge-previous");
    baseline.replaceChildren();
    const fresh = node("option", "新建 Wiki") as HTMLOptionElement;
    fresh.value = "";
    baseline.append(fresh);
    const revisions = get("bridge-revisions");
    revisions.replaceChildren();
    if (!snapshot.revisions.length) revisions.append(node("p", "尚无人接受的 Wiki 修订。"));
    for (const revision of snapshot.revisions) {
      const option = node(
        "option",
        `${revision.question} · ${revision.revision_id}`,
      ) as HTMLOptionElement;
      option.value = revision.revision_id;
      baseline.append(option);
      const detail = node("details");
      detail.append(
        node("summary", revision.question),
        node(
          "p",
          `${revision.revision_id} · ${revision.review_status} · ${revision.evaluation_mode} · ${revision.exposure_status} · 有效性 ${JSON.stringify(revision.validity)} · sha256 ${revision.content_sha256}`,
        ),
        node("pre", revision.text),
      );
      for (const claim of revision.claim_refs ?? []) {
        const button = node("button", `查看修订引用 ${claim.claim_id}`) as HTMLButtonElement;
        button.type = "button";
        button.addEventListener("click", () => void action(() => source(claim.mapping_id, claim)));
        detail.append(button);
      }
      revisions.append(detail);
    }
    if (snapshot.revisions.some((revision) => revision.revision_id === previousValue))
      baseline.value = previousValue;
    status(
      `已验证来源 ${snapshot.sources.filter((entry) => entry.visible).length} / ${snapshot.sources.length} · 候选 ${snapshot.candidates.length} · 已保存修订 ${snapshot.revisions.length} · 外部价值反馈 ${snapshot.external_feedback_count} · 阅读行为 ${snapshot.behavior_count}。行为与价值标签分别保存。`,
    );
  }
  get("bridge-refresh").addEventListener("click", () => void action(refresh));
  get("bridge-confirm").addEventListener("change", acceptEnabled);
  get("bridge-reason").addEventListener("input", acceptEnabled);
  get("bridge-propose-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void action(async () => {
      const payload = {
        question: input("bridge-question").value.trim(),
        mapping_ids: Array.from(
          get("bridge-sources").querySelectorAll<HTMLInputElement>("input:checked"),
        )
          .map((entry) => entry.value)
          .sort(),
        previous_revision_id: input("bridge-previous").value || null,
        evaluation_period_id: input("bridge-period").value.trim(),
      };
      if (!payload.mapping_ids.length || !payload.question || !payload.evaluation_period_id)
        throw new Error("请选择来源并填写问题与评测期");
      const candidate = (await api("/api/bridge/candidates", {
        ...payload,
        idempotency_key: identity("candidate", payload),
      })) as BridgeCandidate;
      await refresh();
      show(candidate);
      status("候选已生成，尚未接受。请逐条核对引用及前版差异。");
    });
  });
  get("bridge-accept-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (
      !selected ||
      selected.review_status === "accepted" ||
      !input("bridge-confirm").checked ||
      !input("bridge-reason").value.trim()
    )
      return;
    const candidate = selected;
    void action(async () => {
      const payload = {
        candidate_id: candidate.candidate_id,
        expected_content_sha256: candidate.content_sha256,
        previous_revision_id: candidate.previous_revision_id,
        change_reason: input("bridge-reason").value.trim(),
      };
      const revision = (await api("/api/bridge/accept", {
        ...payload,
        idempotency_key: identity("accept", payload),
      })) as BridgeRevision;
      selected = null;
      get("bridge-detail").hidden = true;
      await refresh();
      status(
        `已明确接受并保存 ${revision.revision_id} · ${revision.evaluation_mode} · ${revision.exposure_status}。`,
      );
    });
  });
  void action(refresh);
}
export interface BridgeRevision {
  revision_id: string;
  question: string;
  text: string;
  content_sha256: string;
  evaluation_mode: string;
  exposure_status: string;
  review_status: string;
  validity: unknown;
  candidate_id?: string;
  claim_refs?: BridgeCandidate["claim_refs"];
}
export interface BridgeStatus {
  sources: {
    mapping_id: string;
    source_id: string;
    version_id: string;
    visible: boolean;
    reason: string;
  }[];
  candidates: BridgeCandidate[];
  revisions: BridgeRevision[];
  external_feedback_count: number;
  behavior_count: number;
}
type MaybePromise<T> = T | Promise<T>;
export interface BridgeConsolePort {
  status(): MaybePromise<BridgeStatus>;
  propose(input: {
    idempotency_key: string;
    question: string;
    mapping_ids: string[];
    previous_revision_id: string | null;
    evaluation_period_id: string;
  }): MaybePromise<BridgeCandidate>;
  accept(input: {
    idempotency_key: string;
    candidate_id: string;
    expected_content_sha256: string;
    previous_revision_id: string | null;
    change_reason: string;
  }): MaybePromise<BridgeRevision>;
  source(
    mappingId: string,
  ): MaybePromise<{ source_ref: unknown; text: string; normalized_text_sha256: string }>;
  candidate(id: string): MaybePromise<BridgeCandidate>;
}
