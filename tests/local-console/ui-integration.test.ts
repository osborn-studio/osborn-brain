import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { apiJson, SessionManager } from "../../src/local-console/api.ts";
import { CONSOLE_SCRIPT, mountConsole } from "../../src/local-console/client.ts";
import type { ConsoleControl } from "../../src/local-console/control.ts";
import { renderConsolePage } from "../../src/local-console/page.ts";
import type { ArticleReader } from "../../src/local-console/reader.ts";
import { handleConsoleRequest } from "../../src/local-console/server.ts";
import { exactKeys } from "../../src/local-console/store.ts";

// Small DOM test double: deliberately no parser/HTML sinks. Browser layout QA is a separate gate.
class Element {
  children: Element[] = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, (() => void)[]>();
  id = "";
  value = "";
  checked = false;
  disabled = false;
  hidden = false;
  required = false;
  content = "";
  type = "";
  className = "";
  tabIndex = -1;
  dataset: Record<string, string> = {};
  ownText = "";
  constructor(
    readonly tag: string,
    readonly document: TestDocument,
  ) {}
  set textContent(text: string) {
    this.ownText = text;
    this.children = [];
  }
  get textContent(): string {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }
  append(...nodes: Element[]) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: Element[]) {
    this.ownText = "";
    this.children = nodes;
  }
  setAttribute(key: string, value: string) {
    this.attributes.set(key, value);
  }
  addEventListener(event: string, callback: () => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), callback]);
  }
  emit(event: string) {
    for (const callback of this.listeners.get(event) ?? [])
      (callback as (event: unknown) => void)({ preventDefault() {} });
  }
  focus() {
    this.document.activeElement = this;
  }
  querySelectorAll(tag: string): Element[] {
    return this.children.flatMap((child) => [
      ...(child.tag === tag ? [child] : []),
      ...child.querySelectorAll(tag),
    ]);
  }
}
class TestDocument {
  hidden = false;
  activeElement: Element | null = null;
  root = new Element("body", this);
  meta = new Element("meta", this);
  events = new Element("events", this);
  constructor() {
    this.meta.content = "a".repeat(64);
    for (const match of renderConsolePage().matchAll(
      /<([a-z][a-z0-9]*)\b([^>]*\bid="([^"]+)"[^>]*)>/g,
    )) {
      const element = this.createElement(match[1]!);
      element.id = match[3]!;
      element.disabled = /\bdisabled\b/.test(match[2]!);
      element.hidden = /\bhidden\b/.test(match[2]!);
      this.root.append(element);
    }
  }
  createElement(tag: string) {
    return new Element(tag, this);
  }
  createTextNode(text: string) {
    const node = this.createElement("#text");
    node.textContent = text;
    return node;
  }
  getElementById(id: string): Element | null {
    const find = (node: Element): Element | null =>
      node.id === id ? node : (node.children.map(find).find(Boolean) ?? null);
    return find(this.root);
  }
  querySelector() {
    return this.meta;
  }
  addEventListener(event: string, callback: () => void) {
    this.events.addEventListener(event, callback);
  }
  emit(event: string) {
    this.events.emit(event);
  }
}
const ver = "ver_00000000-0000-4000-8000-000000000001";
const art = `art_${"a".repeat(64)}`;
const jobId = `job_${"b".repeat(64)}`;
const wikiId = "wiki_00000000-0000-4000-8000-000000000002";
const malicious =
  '<img src=x onerror="steal()"><script>steal()</script> javascript:alert(1) https://evil.example/ & </textarea>';
function articleFixture() {
  return {
    artifact_id: art,
    canonical_id: "cnt_fixture",
    version_id: ver,
    source_text: malicious,
    summary: malicious,
    relevance: malicious,
    limitations: [malicious],
    next_actions: [malicious],
    review_queue: [malicious],
    source_completeness: "partial",
    processing_coverage: 0.5,
    semantic_support: "unchecked",
    character_offset_unit: "unicode_code_point",
    rule_score: { score: 0, max_score: 110 },
    semantic_score: {
      conclusion: "unknown",
      dimensions: [
        {
          id: "relevance",
          value: null,
          reason: malicious,
          metadata_basis: malicious,
          scope: { kind: "source" },
        },
      ],
    },
    claims: [
      {
        claim: malicious,
        quote: malicious,
        epistemic_type: "source_claim",
        locator: {
          version_id: ver,
          quote_hash: "c".repeat(64),
          quote_status: "ambiguous",
          locations: [
            {
              line_start: 2,
              line_end: 3,
              character_start: 4,
              character_end: 8,
              byte_start: 4,
              byte_end: 12,
            },
            {
              line_start: 6,
              line_end: 7,
              character_start: 15,
              character_end: 19,
              byte_start: 15,
              byte_end: 23,
            },
          ],
        },
      },
    ],
    provenance: {
      provider: "fixture",
      requested_model: "fixture",
      actual_models: ["fixture"],
      skill: { version: "fixture" },
      scoring: {},
      curator_source: {},
      prompt_version: "fixture",
      processing_revision: "fixture",
    },
  } as unknown as ReturnType<ArticleReader["read"]>;
}
function job(state = "outcome_unknown", extra = {}) {
  return {
    job_id: jobId,
    version_id: ver,
    canonical_id: "cnt_fixture",
    state,
    stage: "semantic_score",
    stage_index: 2,
    updated_at: 1000,
    processing_revision: "fixture",
    error_class: "unknown_outcome",
    next_retry_at: null,
    ...extra,
  };
}
async function settle() {
  for (let n = 0; n < 12; n++) await new Promise<void>((resolve) => setImmediate(resolve));
}
function harness(
  response: (url: string, init?: RequestInit) => Promise<Response> = async (url) =>
    apiJson(
      url === "/api/control/status"
        ? { paused: true, active: false, background_error: null }
        : url.startsWith("/api/artifacts/")
          ? articleFixture()
          : [],
    ),
  script = false,
  csrf = "a".repeat(64),
) {
  const document = new TestDocument();
  document.meta.content = csrf;
  const tasks = new Map<number, { run: () => void; ms: number }>();
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const confirms: string[] = [];
  let confirmResult = false;
  let nextTimer = 1;
  const events = new Element("window", document);
  const browser = {
    crypto,
    setTimeout(run: () => void, ms: number) {
      const id = nextTimer++;
      tasks.set(id, { run, ms });
      return id;
    },
    clearTimeout(id: number) {
      tasks.delete(id);
    },
    confirm(text: string) {
      confirms.push(text);
      return confirmResult;
    },
    addEventListener(event: string, callback: () => void) {
      events.addEventListener(event, callback);
    },
  };
  const fetcher = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return response(url, init);
  };
  const client = script
    ? (runInNewContext(CONSOLE_SCRIPT, {
        document,
        window: browser,
        fetch: fetcher,
        AbortController,
      }) as ReturnType<typeof mountConsole>)
    : mountConsole(
        document as unknown as Document,
        browser as unknown as Parameters<typeof mountConsole>[1],
        fetcher,
      );
  const get = (id: string) => {
    const node = document.getElementById(id);
    if (!node) throw new Error(`missing ${id}`);
    return node;
  };
  return {
    document,
    tasks,
    calls,
    confirms,
    client,
    get,
    events,
    allowConfirm() {
      confirmResult = true;
    },
    fill(values: Record<string, string>) {
      for (const [id, value] of Object.entries(values)) get(id).value = value;
      document.emit("input");
    },
    tick() {
      const task = [...tasks.entries()].find(([, value]) => value.ms !== 15000);
      if (task) {
        tasks.delete(task[0]);
        task[1].run();
      }
    },
  };
}

function fillBatch(f: ReturnType<typeof harness>) {
  f.get("batch-public").checked = true;
  f.fill({
    "batch-versions": ver,
    "batch-question": "哪些证据支持恢复方案？",
    "batch-revision": "reader_1",
  });
}
function fillJudgment(f: ReturnType<typeof harness>) {
  f.fill({
    "judgment-question": "恢复方案？",
    "judgment-text": "我需要先验证中断恢复。",
    "judgment-decision": "继续核对",
    "judgment-reason": "引文尚未外部核实。",
  });
}
function fillWiki(f: ReturnType<typeof harness>) {
  f.fill({
    "wiki-question": "恢复方案？",
    "wiki-text": "可恢复方案需要保留回执。",
    "wiki-mode": "first",
    "wiki-reason": "首次记录证据",
    "wiki-dispute": "语义支持待复核",
  });
}

test("served JavaScript actually boots, requests only bounded same-origin reads and handles empty state", async () => {
  const f = harness(undefined, true);
  await settle();
  expect(f.get("jobs-status").textContent).toContain("暂无任务");
  expect(f.calls.map((call) => call.url)).toEqual([
    "/api/control/status",
    "/api/jobs",
    "/api/inbox",
    "/api/reading-plans/latest",
  ]);
  for (const call of f.calls)
    expect(call.init).toMatchObject({
      method: "GET",
      credentials: "same-origin",
      mode: "same-origin",
      cache: "no-store",
      redirect: "error",
    });
  expect([...f.tasks.values()].map((timer) => timer.ms)).toEqual([5000]);
  f.document.hidden = true;
  f.document.emit("visibilitychange");
  expect(f.tasks.size).toBe(0);
  await f.client.poll();
  expect(f.calls).toHaveLength(4);
  f.document.hidden = false;
  f.document.emit("visibilitychange");
  await settle();
  expect(f.calls).toHaveLength(7);
  f.events.emit("pagehide");
  expect(f.tasks.size).toBe(0);
});

test("batch payload has only approved fields, rejects paths, missing consent, duplicate or >5 versions", async () => {
  const f = harness();
  await settle();
  expect(f.get("batch-submit").disabled).toBe(true);
  fillBatch(f);
  expect(f.client.batchPayload()).toEqual({
    version_ids: [ver],
    question: "哪些证据支持恢复方案？",
    revision: "reader_1",
    policy: { sensitivity: "public", provider_policy: "cloud_allowed" },
  });
  expect(f.get("batch-submit").disabled).toBe(false);
  for (const invalid of [
    "/private/source.md",
    "https://evil.example",
    `${ver}\n${ver}`,
    Array.from(
      { length: 6 },
      (_, i) => `ver_00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    ).join("\n"),
  ]) {
    f.fill({ "batch-versions": invalid });
    expect(() => f.client.batchPayload()).toThrow("invalid_input");
    expect(f.get("batch-submit").disabled).toBe(true);
  }
  fillBatch(f);
  for (const revision of ["../output", "with space", "$(touch a)", ""]) {
    f.fill({ "batch-revision": revision });
    expect(() => f.client.batchPayload()).toThrow("invalid_input");
  }
  fillBatch(f);
  f.get("batch-public").checked = false;
  expect(() => f.client.batchPayload()).toThrow("invalid_input");
  expect(f.calls.every((call) => call.init?.method === "GET")).toBe(true);
});

test("malicious article strings remain plain text with coverage, ambiguous exact locations and no navigation", async () => {
  const f = harness(undefined, true);
  await settle();
  f.fill({ "artifact-id": art });
  await f.client.openArticle();
  const root = f.get("article-content");
  expect(root.hidden).toBe(false);
  expect(root.textContent).toContain(malicious);
  for (const copy of [
    "部分原文",
    "50%",
    "semantic_support=unchecked",
    "仅作诊断",
    "位置 1：行 2–3",
    "位置 2：行 6–7",
    "字符 [4, 8)",
    "unicode_code_point",
    "多处候选",
    "模型与 Skill 来源",
  ])
    expect(root.textContent).toContain(copy);
  expect(root.querySelectorAll("pre")[0]?.textContent).toBe(malicious);
  for (const tag of ["a", "img", "script", "iframe", "textarea"])
    expect(root.querySelectorAll(tag)).toHaveLength(0);
  expect(f.get("wiki-claims").querySelectorAll("label")[0]?.textContent).toContain(malicious);
  expect(f.get("judgment-text").value).toBe("");
  expect(f.get("judgment-submit").disabled).toBe(true);
  expect(f.get("wiki-submit").disabled).toBe(true);
  expect(f.document.activeElement?.id).toBe("reader-heading");
  f.client.renderArticle({
    ...articleFixture(),
    source_completeness: "unknown",
    processing_coverage: "unknown",
    claims: [],
  });
  expect(root.textContent).toContain("原文完整性未知");
  expect(root.textContent).toContain("处理覆盖：未知");
  expect(root.textContent).toContain("暂无主张");
});

test("owner and Wiki payloads bind current evidence, retain user text and require explicit previous revision", async () => {
  const f = harness();
  await settle();
  fillJudgment(f);
  expect(() => f.client.judgmentPayload()).toThrow();
  f.fill({ "artifact-id": art });
  await f.client.openArticle();
  expect(f.confirms[0]).toContain("清空编辑区");
  expect(f.get("judgment-text").value).toBe("我需要先验证中断恢复。");
  expect(() => f.client.judgmentPayload()).toThrow();
  f.allowConfirm();
  await f.client.openArticle();
  fillJudgment(f);
  const judgment = f.client.judgmentPayload();
  expect(judgment).toMatchObject({
    canonical_id: "cnt_fixture",
    version_id: ver,
    artifact_id: art,
    text: "我需要先验证中断恢复。",
  });
  expect(judgment).not.toHaveProperty("ai_proposal");
  expect(judgment).not.toHaveProperty("author");
  expect(f.client.judgmentPayload().idempotency_key).toBe(judgment.idempotency_key);
  fillWiki(f);
  f.get("claim-0").checked = true;
  const wiki = f.client.wikiPayload();
  expect(wiki).toMatchObject({
    previous_revision_id: null,
    source_version_ids: [ver],
    claim_references: [{ version_id: ver, artifact_id: art, claim_index: 0 }],
    text: "可恢复方案需要保留回执。",
  });
  f.fill({ "wiki-mode": "next" });
  expect(() => f.client.wikiPayload()).toThrow();
  expect(f.get("wiki-submit").disabled).toBe(true);
  f.fill({ "wiki-previous": wikiId });
  expect(f.client.wikiPayload().previous_revision_id).toBe(wikiId);
  expect(f.get("wiki-submit").disabled).toBe(false);
  f.fill({ "wiki-dispute": " " });
  expect(f.get("wiki-submit").disabled).toBe(true);
});

test("unknown-outcome retry needs explicit repeat-cost confirmation; busy, future and conflict jobs cannot retry", async () => {
  let rows = [job()];
  const f = harness(async (url, init) =>
    apiJson(
      url === "/api/control/status"
        ? { paused: true, active: false, background_error: null }
        : init?.method === "POST"
          ? job("queued")
          : rows,
    ),
  );
  await settle();
  f.get(`retry-${jobId}`).emit("click");
  expect(f.confirms[0]).toContain("重复计费");
  expect(f.calls.filter((call) => call.init?.method === "POST")).toHaveLength(0);
  f.allowConfirm();
  f.get(`retry-${jobId}`).emit("click");
  await settle();
  const post = f.calls.find((call) => call.init?.method === "POST");
  expect(post?.url).toBe(`/api/jobs/${jobId}/retry`);
  expect(post?.init).toMatchObject({
    body: "{}",
    credentials: "same-origin",
    mode: "same-origin",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": "a".repeat(64) },
  });
  rows = [job("blocked", { next_retry_at: Date.now() + 60000 })];
  await f.client.poll();
  expect(f.get(`retry-${jobId}`).disabled).toBe(true);
  rows = [job("conflict")];
  await f.client.poll();
  expect(f.get("jobs").querySelectorAll("button")).toHaveLength(0);
});

test("errors back off and stop after five checks; session expiry preserves drafts and stops every request", async () => {
  let status = 503;
  const f = harness(async () =>
    apiJson(
      { error: { code: status === 401 ? "invalid_session" : "control_unavailable" } },
      status,
    ),
  );
  await settle();
  expect(f.get("poll-status").textContent).toContain("control_unavailable");
  expect([...f.tasks.values()].map((timer) => timer.ms)).toEqual([10000]);
  for (let i = 0; i < 4; i++) {
    f.tick();
    await settle();
  }
  expect(f.get("poll-status").textContent).toContain("已停止自动检查");
  expect(f.tasks.size).toBe(0);
  status = 401;
  f.fill({ "judgment-text": "尚未保存的真实判断" });
  await f.client.poll();
  expect(f.get("session-status").hidden).toBe(false);
  expect(f.get("reconnect").hidden).toBe(false);
  expect(f.get("judgment-text").value).toBe("尚未保存的真实判断");
  expect(f.get("batch-submit").disabled).toBe(true);
  expect(f.get("refresh").disabled).toBe(true);
  const calls = f.calls.length;
  await f.client.poll();
  await f.client.loadRecords();
  expect(f.calls).toHaveLength(calls);
  expect(f.tasks.size).toBe(0);
});

test("loading and failed article states never leave a stale artifact available for saving", async () => {
  let fail = false;
  let release!: (response: Response) => void;
  const f = harness(async (url) =>
    url.startsWith("/api/artifacts/")
      ? fail
        ? apiJson({ error: { code: "/private/secret stack trace" } }, 500)
        : new Promise<Response>((resolve) => {
            release = resolve;
          })
      : apiJson(
          url === "/api/control/status"
            ? { paused: true, active: false, background_error: null }
            : [],
        ),
  );
  await settle();
  f.fill({ "artifact-id": art });
  const loading = f.client.openArticle();
  expect(f.get("reader-status").textContent).toContain("正在加载");
  expect(f.get("judgment-submit").disabled).toBe(true);
  release(apiJson(articleFixture()));
  await loading;
  fillJudgment(f);
  fail = true;
  await f.client.openArticle();
  expect(f.get("reader-status").textContent).toContain("internal_error");
  expect(f.get("reader-status").textContent).not.toContain("/private");
  expect(f.get("article-content").hidden).toBe(true);
  expect(f.get("judgment-submit").disabled).toBe(true);
  expect(f.get("judgment-text").value).toBe("我需要先验证中断恢复。");
});

test("client forms cross the real authenticated handler with exact JSON and recover saved records", async () => {
  const origin = "http://127.0.0.1:43127";
  const sessions = new SessionManager();
  const saved: Record<string, unknown>[] = [];
  const revisions: Record<string, unknown>[] = [];
  const nextWikiId = "wiki_00000000-0000-4000-8000-000000000003";
  const control = {
    status: () => ({ paused: true, active: false, background_error: null }),
    jobs: () => [],
    artifact: () => articleFixture(),
    judgments: () => saved,
    revisions: () => revisions,
    saveJudgment(body: Record<string, unknown>) {
      exactKeys(body, [
        "idempotency_key",
        "canonical_id",
        "version_id",
        "artifact_id",
        "question",
        "text",
        "decision",
        "reason",
      ]);
      const prior = saved.find((row) => row.idempotency_key === body.idempotency_key);
      if (prior) return prior;
      const row = { ...body, judgment_id: "jdg_fixture", author: "owner", created_at: 1000 };
      saved.push(row);
      return row;
    },
    saveWikiRevision(body: Record<string, unknown>) {
      exactKeys(body, [
        "idempotency_key",
        "question",
        "text",
        "source_version_ids",
        "claim_references",
        "previous_revision_id",
        "change_reason",
        "dispute_scope",
      ]);
      if (body.previous_revision_id !== (revisions[0]?.revision_id ?? null))
        throw new Error("revision_conflict");
      const row = {
        ...body,
        revision_id: revisions.length ? nextWikiId : wikiId,
        author: "owner",
        created_at: 1000,
      };
      revisions.unshift(row);
      return row;
    },
  } as unknown as ConsoleControl;
  const bootstrap = await handleConsoleRequest(
    new Request(origin, { headers: { Host: "127.0.0.1:43127" } }),
    43127,
    { sessions, control },
  );
  const cookie = bootstrap.headers.get("set-cookie")!.split(";")[0]!;
  const csrf = bootstrap.headers.get("x-csrf-token")!;
  let loseResponse = true;
  const f = harness(
    async (url, init) => {
      const result = await handleConsoleRequest(
        new Request(`${origin}${url}`, {
          ...init,
          headers: { ...init?.headers, Host: "127.0.0.1:43127", Cookie: cookie, Origin: origin },
        }),
        43127,
        { sessions, control },
      );
      if (url === "/api/judgments" && init?.method === "POST" && loseResponse) {
        loseResponse = false;
        throw new Error("connection lost");
      }
      return result;
    },
    false,
    csrf,
  );
  await settle();
  f.fill({ "artifact-id": art });
  await f.client.openArticle();
  fillJudgment(f);
  f.get("judgment-form").emit("submit");
  await settle();
  expect(f.get("action-status").textContent).toContain("network_error");
  expect(saved).toHaveLength(1);
  f.get("judgment-form").emit("submit");
  await settle();
  expect(saved).toHaveLength(1);
  expect(f.get("records-content").textContent).toContain("我需要先验证中断恢复。");
  fillWiki(f);
  f.get("claim-0").checked = true;
  f.get("wiki-form").emit("submit");
  await settle();
  expect(revisions).toHaveLength(1);
  expect(f.get("wiki-previous").value).toBe(wikiId);
  expect(f.get("wiki-mode").value).toBe("next");
  expect(revisions[0]).toMatchObject({
    source_version_ids: [ver],
    claim_references: [{ version_id: ver, artifact_id: art, claim_index: 0 }],
  });
  f.fill({ "wiki-text": "复核后保留争议范围。", "wiki-reason": "记录第二次核对" });
  f.get("wiki-form").emit("submit");
  await settle();
  expect(revisions).toHaveLength(2);
  expect(revisions[0]).toMatchObject({
    previous_revision_id: wikiId,
    text: "复核后保留争议范围。",
  });
  expect(f.get("wiki-previous").value).toBe(nextWikiId);
  f.fill({ "wiki-mode": "first", "wiki-text": "有差异的新正文" });
  f.get("wiki-form").emit("submit");
  await settle();
  expect(revisions).toHaveLength(2);
  expect(f.get("action-status").textContent).toContain("revision_conflict");
  expect(f.get("wiki-text").value).toBe("有差异的新正文");
});

test("reloading the same article preserves drafts and selected evidence; switching binding requires confirmation", async () => {
  const second = `art_${"d".repeat(64)}`;
  const f = harness(async (url) =>
    apiJson(
      url === "/api/control/status"
        ? { paused: true, active: false, background_error: null }
        : url.startsWith("/api/artifacts/")
          ? { ...articleFixture(), artifact_id: url.endsWith(second) ? second : art }
          : [],
    ),
  );
  await settle();
  f.fill({ "artifact-id": art });
  await f.client.openArticle();
  fillJudgment(f);
  fillWiki(f);
  f.get("claim-0").checked = true;
  await f.client.openArticle();
  expect(f.get("judgment-text").value).toBe("我需要先验证中断恢复。");
  expect(f.get("wiki-text").value).toBe("可恢复方案需要保留回执。");
  expect(f.get("claim-0").checked).toBe(true);
  f.fill({ "artifact-id": second });
  await f.client.openArticle();
  expect(f.confirms[0]).toContain("清空编辑区");
  expect(f.client.judgmentPayload().artifact_id).toBe(art);
  f.allowConfirm();
  await f.client.openArticle();
  expect(f.get("judgment-text").value).toBe("");
  expect(f.get("judgment-submit").disabled).toBe(true);
});

test("retry eligibility respects failed predecessors and changes when the retry time passes", async () => {
  const originalNow = Date.now;
  let now = 1000;
  Date.now = () => now;
  try {
    let rows = [job("blocked", { next_retry_at: 2000 })];
    const f = harness(async (url) =>
      apiJson(
        url === "/api/control/status"
          ? { paused: true, active: false, background_error: null }
          : rows,
      ),
    );
    await settle();
    expect(f.get(`retry-${jobId}`).disabled).toBe(true);
    now = 3000;
    await f.client.poll();
    expect(f.get(`retry-${jobId}`).disabled).toBe(false);
    rows = [
      job("failed"),
      job("failed", { job_id: `job_${"c".repeat(64)}`, stage_index: 1, stage: "rule_score" }),
    ];
    await f.client.poll();
    expect(f.get(`retry-${jobId}`).disabled).toBe(true);
  } finally {
    Date.now = originalNow;
  }
});

test("failed article switches keep both drafts and never enable saving against the replacement", async () => {
  const other = `art_${"e".repeat(64)}`;
  const f = harness(async (url) =>
    url.endsWith(other)
      ? apiJson({ error: { code: "artifact_unavailable" } }, 404)
      : apiJson(
          url === "/api/control/status"
            ? { paused: true, active: false, background_error: null }
            : url.startsWith("/api/artifacts/")
              ? articleFixture()
              : [],
        ),
  );
  await settle();
  f.fill({ "artifact-id": art });
  await f.client.openArticle();
  fillJudgment(f);
  fillWiki(f);
  f.allowConfirm();
  f.fill({ "artifact-id": other });
  await f.client.openArticle();
  expect(f.get("reader-status").textContent).toContain("artifact_unavailable");
  expect(f.get("judgment-text").value).toBe("我需要先验证中断恢复。");
  expect(f.get("wiki-text").value).toBe("可恢复方案需要保留回执。");
  expect(f.get("judgment-submit").disabled).toBe(true);
  expect(f.get("wiki-submit").disabled).toBe(true);
  expect(() => f.client.judgmentPayload()).toThrow("invalid_input");
  f.fill({ "artifact-id": art });
  await f.client.openArticle();
  expect(f.client.judgmentPayload().artifact_id).toBe(art);
  expect(f.get("wiki-text").value).toBe("可恢复方案需要保留回执。");
});

test("draft validation cannot rotate a lost-response identity when text is edited then restored", async () => {
  const f = harness();
  await settle();
  f.fill({ "artifact-id": art });
  await f.client.openArticle();
  fillJudgment(f);
  fillWiki(f);
  const judgment = f.client.judgmentPayload();
  const wiki = f.client.wikiPayload();
  f.fill({ "judgment-text": "临时修改", "wiki-text": "临时修改" });
  f.fill({ "judgment-text": judgment.text, "wiki-text": wiki.text });
  expect(f.client.judgmentPayload()).toEqual(judgment);
  expect(f.client.wikiPayload()).toEqual(wiki);
});

test("polls cannot overlap when one endpoint fails while the other is still pending", async () => {
  let release!: (response: Response) => void;
  const f = harness(async (url) =>
    url === "/api/control/status"
      ? apiJson({ error: { code: "control_unavailable" } }, 503)
      : url === "/api/inbox" || url === "/api/reading-plans/latest"
        ? apiJson([])
        : new Promise<Response>((resolve) => {
            release = resolve;
          }),
  );
  await settle();
  await f.client.poll();
  expect(f.calls).toHaveLength(4);
  expect([...f.tasks.values()].some((task) => task.ms === 10000)).toBe(false);
  release(apiJson([]));
  await settle();
  expect([...f.tasks.values()].map((task) => task.ms)).toEqual([10000]);
});

test("CSRF expiry and malformed bootstrap stop requests while preserving written judgments", async () => {
  const invalid = harness(undefined, false, "invalid");
  await settle();
  expect(invalid.calls).toHaveLength(0);
  expect(invalid.get("session-status").hidden).toBe(false);
  const f = harness(async (url, init) =>
    init?.method === "POST"
      ? apiJson({ error: { code: "invalid_csrf" } }, 403)
      : apiJson(
          url === "/api/control/status"
            ? { paused: true, active: false, background_error: null }
            : [],
        ),
  );
  await settle();
  f.fill({ "judgment-text": "保留我的文字" });
  f.get("pause").emit("click");
  await settle();
  expect(f.get("session-status").hidden).toBe(false);
  expect(f.get("action-status").textContent).toContain("invalid_csrf");
  expect(f.get("judgment-text").value).toBe("保留我的文字");
  expect(f.tasks.size).toBe(0);
  expect(f.get("pause").disabled).toBe(true);
  expect(f.get("resume").disabled).toBe(true);
});

test("all batch and pause/resume submissions use exact bodies; repeated clicks do not duplicate requests", async () => {
  let release!: (response: Response) => void;
  const f = harness(async (url, init) =>
    init?.method === "POST"
      ? new Promise<Response>((resolve) => {
          release = resolve;
        })
      : apiJson(
          url === "/api/control/status"
            ? { paused: true, active: false, background_error: null }
            : [],
        ),
  );
  await settle();
  fillBatch(f);
  f.get("batch-form").emit("submit");
  f.get("batch-form").emit("submit");
  let posts = f.calls.filter((call) => call.init?.method === "POST");
  expect(posts).toHaveLength(1);
  expect(posts[0]?.url).toBe("/api/batches");
  expect(JSON.parse(posts[0]!.init!.body as string)).toEqual(f.client.batchPayload());
  expect(f.get("batch-submit").disabled).toBe(true);
  release(apiJson({ batch_id: "cbatch_fixture" }, 202));
  await settle();
  for (const id of ["pause", "resume"]) {
    f.get(id).emit("click");
    f.get(id).emit("click");
    posts = f.calls.filter((call) => call.init?.method === "POST");
    expect(posts.at(-1)?.url).toBe(`/api/control/${id}`);
    expect(posts.at(-1)?.init?.body).toBe("{}");
    release(apiJson({ paused: id === "pause" }));
    await settle();
  }
  expect(f.calls.filter((call) => call.init?.method === "POST")).toHaveLength(3);
});

test("job error categories retain their stable codes and Chinese recovery explanations", async () => {
  const codes = ["policy_denied", "timeout", "invalid_schema", "export_failed", "package_drift"];
  const f = harness(async (url) =>
    apiJson(
      url === "/api/control/status"
        ? { paused: true, active: true, background_error: null }
        : codes.map((error_class, index) =>
            job("failed", {
              job_id: `job_${String(index).repeat(64)}`,
              error_class,
            }),
          ),
    ),
  );
  await settle();
  for (const code of codes) expect(f.get("jobs").textContent).toContain(code);
  for (const button of f.get("jobs").querySelectorAll("button")) expect(button.disabled).toBe(true);
  expect(f.get("jobs").textContent).toContain("已提交成果仍可在本地阅读");
  expect(f.get("jobs").textContent).not.toContain("internal_error");
});

function backupFixture() {
  const target = {
    configured: true,
    state: "succeeded",
    latest_backup_id: `backup-${crypto.randomUUID()}`,
    latest_backup_at: "2026-09-06T10:00:00.000Z",
    verified: true,
    completeness: "complete",
    last_error: null,
    machine_failure_protected: false,
  };
  return {
    internal: { ...target },
    independent: { ...target, configured: false },
    recovery: { state: "idle", offline: true, last_error: null },
  };
}
test("backup polling preserves drafts, distinguishes protection, and requires create/restore confirmation", async () => {
  const backup = backupFixture();
  const f = harness(
    async (url) =>
      apiJson(
        url === "/api/control/status"
          ? { paused: true, active: false, background_error: null, backup }
          : [],
      ),
    true,
  );
  await settle();
  f.fill({ "judgment-text": "未保存判断", "wiki-text": "未保存综合" });
  expect(f.get("backup-internal-status").textContent).toContain("校验通过");
  expect(f.get("backup-internal-status").textContent).toContain("尚无已验证的坏机保护");
  expect(f.get("backup-independent-status").textContent).toContain("尚无跨盘备份");
  expect(f.get("backup-independent-create").disabled).toBe(true);
  for (const operation of ["create", "restore-candidate"])
    f.get(`backup-internal-${operation}`).emit("click");
  await settle();
  expect(f.calls.filter((call) => call.init?.method === "POST")).toHaveLength(0);
  expect(f.confirms).toHaveLength(2);
  expect(f.confirms[1]).toContain("不替换或启动当前服务");
  expect(f.confirms[1]).toContain("不启动新写入者");
  f.allowConfirm();
  for (const operation of ["create", "verify", "restore-candidate"]) {
    f.get(`backup-internal-${operation}`).emit("click");
    f.get(`backup-internal-${operation}`).emit("click");
    await settle();
  }
  const posts = f.calls.filter((call) => call.init?.method === "POST");
  expect(posts.map((call) => call.url)).toEqual([
    "/api/backup/internal/create",
    "/api/backup/internal/verify",
    "/api/backup/internal/restore-candidate",
  ]);
  for (const post of posts) expect(post.init?.body).toBe("{}");
  expect(f.get("judgment-text").value).toBe("未保存判断");
  expect(f.get("wiki-text").value).toBe("未保存综合");
  backup.independent.configured = true;
  backup.independent.machine_failure_protected = true;
  await f.client.poll();
  expect(f.get("backup-independent-status").textContent).toContain("已有跨盘保护副本");
  backup.internal.state = "running";
  await f.client.poll();
  expect(f.get("backup-internal-status").textContent).toContain("运行中");
  expect(f.get("backup-independent-create").disabled).toBe(true);
  expect(f.get("backup-internal-restore-candidate").disabled).toBe(true);
});

test("all backup errors have Chinese explanations and malicious backup IDs/errors stay inert and hidden", async () => {
  const { BACKUP_ERROR_CODES } = await import("../../src/local-console/backup-control.ts");
  const backup = backupFixture();
  const f = harness(async (url) =>
    apiJson(
      url === "/api/control/status"
        ? { paused: true, active: false, background_error: null, backup }
        : [],
    ),
  );
  await settle();
  for (const code of BACKUP_ERROR_CODES) {
    Object.assign(backup.internal, { state: "failed", last_error: code, verified: false });
    await f.client.poll();
    expect(f.get("backup-internal-status").textContent).toContain(`${code} ·`);
    expect(f.get("backup-internal-restore-candidate").disabled).toBe(true);
  }
  Object.assign(backup.internal, {
    latest_backup_id: "/private/<img src=x onerror=alert(1)>",
    latest_backup_at: "<script>attack()</script>",
    last_error: "/private/credential",
  });
  await f.client.poll();
  const text = f.get("backup-internal-status").textContent;
  expect(text).not.toContain("/private/");
  expect(text).not.toContain("<script>");
  expect(text).not.toContain("<img");
  expect(text).toContain("internal_error");
  expect(f.get("backup-internal-status").querySelectorAll("img")).toHaveLength(0);
});

test("cloud pause uses durable admission without emergency interruption", async () => {
  const f = harness(async (url) =>
    apiJson(
      url === "/api/control/status"
        ? {
            paused: false,
            active: false,
            background_error: null,
            machine: { active: true, claims_stopped: false },
          }
        : [],
    ),
  );
  await settle();
  f.get("pause").emit("click");
  await settle();
  const post = f.calls.find((c) => c.init?.method === "POST");
  expect(post?.url).toBe("/api/control/machine-admission");
  expect(post?.init?.body).toBe('{"stopped":true}');
});
