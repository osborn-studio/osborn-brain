import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { apiJson } from "../../src/local-console/api.ts";
import { CONSOLE_SCRIPT, type mountConsole } from "../../src/local-console/client.ts";
import { renderConsolePage } from "../../src/local-console/page.ts";

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("missing fixture value");
  return value;
}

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
      const element = this.createElement(must(match[1]));
      element.id = must(match[3]);
      element.disabled = /\bdisabled\b/.test(must(match[2]));
      element.hidden = /\bhidden\b/.test(must(match[2]));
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

async function settle() {
  for (let n = 0; n < 12; n++) await new Promise<void>((resolve) => setImmediate(resolve));
}
function harness(response: (url: string, init?: RequestInit) => Promise<Response>) {
  const document = new TestDocument();
  const tasks = new Map<number, { run: () => void; ms: number }>();
  let nextTimer = 1;
  let confirmed = false;
  const confirms: string[] = [];
  const calls: { url: string; init: RequestInit | undefined }[] = [];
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
      return confirmed;
    },
    addEventListener() {},
  };
  const fetcher = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url === "/api/control/status")
      return apiJson({ paused: true, active: false, background_error: null });
    if (url === "/api/jobs") return apiJson([]);
    if (url === "/api/inbox") return apiJson({ error: { code: "inbox_unavailable" } }, 503);
    return response(url, init);
  };
  const client = runInNewContext(CONSOLE_SCRIPT, {
    document,
    window: browser,
    fetch: fetcher,
    AbortController,
  }) as ReturnType<typeof mountConsole>;
  const get = (id: string) => must(document.getElementById(id));
  return {
    document,
    client,
    calls,
    tasks,
    confirms,
    get,
    allowConfirm() {
      confirmed = true;
    },
  };
}

test("daily reading starts empty, defaults to ninety minutes, and never creates a plan on mount or poll", async () => {
  const f = harness(async () => apiJson(null));
  await settle();
  expect(f.get("reading-minutes").value).toBe("90");
  expect(f.get("reading-status").textContent).toContain("尚未生成");
  expect(f.get("reading-feedback-phase").value).toBe("");
  expect(f.get("reading-feedback-decision").value).toBe("");
  expect(f.get("reading-feedback-reason").value).toBe("");
  f.get("reading-question").value = "还没写完的问题";
  await f.client.poll();
  expect(f.get("reading-question").value).toBe("还没写完的问题");
  expect(f.calls.filter((call) => call.url === "/api/reading-plans/latest")).toHaveLength(1);
  expect(f.calls.every((call) => call.init?.method === "GET")).toBe(true);
});

const ver = "ver_00000000-0000-4000-8000-000000000001";
const ver2 = "ver_00000000-0000-4000-8000-000000000002";
const malicious = '<img src=x onerror="steal()"><script>steal()</script>';
function planFixture(): import("../../src/local-console/reading-types.ts").ReadingPlanView {
  const candidate = {
    entry_id: `inb_${"a".repeat(64)}`,
    canonical_id: "cnt_fixture",
    version_id: ver,
    title: malicious,
    source_url: "javascript:steal()",
    artifact_id: null,
    raw_sha256: "a".repeat(64),
    body_sha256: "b".repeat(64),
    source_completeness: "unknown" as const,
    estimated_minutes: 10,
    estimate_is_lower_bound: true,
    matched_keywords: ["知识库"],
    relevance_score: 2,
    semantic: {
      state: "question_mismatch" as const,
      conclusion: "read" as const,
      question: "另一个问题",
      processing_revision: "prior",
      reasons: [malicious],
      reasons_truncated: false,
      verifiability: null,
      novelty: null,
      corroboration: null,
    },
    rule_diagnostic: {
      config_version: "fixture",
      rule_engine_version: "fixture",
      score: 110,
      max_score: 110,
      level: "S" as const,
      fast_rejected: false,
      profile: "technology",
      details: {},
    },
    rank: 1,
    selected: true,
    exploration: false,
    disposition: "selected" as const,
    reason: malicious,
    error_class: null,
  };
  const summary = {
    stage: "before_reading" as const,
    candidate_count: 2,
    labelled_count: 0,
    selected_count: 1,
    selected_labelled_count: 0,
    worth_reading_count: 0,
    deferred_count: 0,
    overlap_count: 0,
    missed_selection_count: 0,
    missed_selection_denominator: 0,
    selected_worth_reading_denominator: 0,
    accuracy: null,
    calibrated: false as const,
  };
  return {
    plan: {
      plan_id: `rplan_${"a".repeat(64)}`,
      author: "system",
      input: {
        idempotency_key: crypto.randomUUID(),
        question: "如何建立知识库？",
        domain: "technology",
        minutes: 90,
        keywords: ["知识库"],
      },
      created_at: Date.now(),
      generated_at: "2026-09-09T00:00:00.000Z",
      timezone: "UTC",
      policy_version: "fixture",
      time_formula: "fixture",
      scope: {
        inbox_limit: 100,
        unique_versions: 2,
        max_source_bytes: 1000,
        source_bytes_read: 1000,
        max_selected: 12,
      },
      items: [
        candidate,
        {
          ...candidate,
          entry_id: `inb_${"b".repeat(64)}`,
          version_id: ver2,
          title: "超长的候选文章",
          selected: false,
          rank: null,
          estimated_minutes: 130,
          disposition: "too_long",
          reason: "需要另留时间",
        },
      ],
      selected_minutes: 10,
      selected_count: 1,
      limitations: ["仅覆盖最近收件。"],
    },
    feedback: [],
    evaluation: { before_reading: summary, after_reading: { ...summary, stage: "after_reading" } },
  };
}
function button(f: ReturnType<typeof harness>, root: string, label: string, index = 0) {
  return must(
    f
      .get(root)
      .querySelectorAll("button")
      .filter((item) => item.textContent === label)[index],
  );
}
function fillPlan(f: ReturnType<typeof harness>) {
  f.get("reading-question").value = "如何建立知识库？";
  f.get("reading-domain").value = "technology";
  f.get("reading-keywords").value = "知识库，自动采集";
  f.document.emit("input");
}

test("explicit plan creation validates owner inputs, uses CSRF and durable request identity, and never runs processing", async () => {
  let posts = 0;
  const f = harness(async (url, init) => {
    if (url === "/api/reading-plans/latest") return apiJson(null);
    posts++;
    if (posts === 1) throw new Error("lost response");
    const view = planFixture();
    view.plan.input.idempotency_key = JSON.parse(String(init?.body)).idempotency_key;
    return apiJson(view);
  });
  await settle();
  fillPlan(f);
  f.get("reading-keywords").value = Array.from({ length: 13 }, (_, i) => `词${i}`).join(",");
  f.document.emit("input");
  expect(f.get("reading-submit").disabled).toBe(true);
  fillPlan(f);
  expect(f.get("reading-submit").disabled).toBe(false);
  f.get("reading-form").emit("submit");
  f.get("reading-form").emit("submit");
  await settle();
  expect(posts).toBe(1);
  expect(f.get("reading-status").textContent).toContain("network_error");
  expect(f.get("reading-question").value).toBe("如何建立知识库？");
  f.get("reading-form").emit("submit");
  await settle();
  const sent = f.calls.filter((call) => call.init?.method === "POST");
  expect(sent).toHaveLength(2);
  expect(sent[0]?.init?.body).toBe(sent[1]?.init?.body);
  expect(sent[0]?.init?.headers).toEqual({
    "Content-Type": "application/json",
    "X-CSRF-Token": "a".repeat(64),
  });
  expect(JSON.parse(String(sent[1]?.init?.body))).toMatchObject({
    question: "如何建立知识库？",
    domain: "technology",
    minutes: 90,
    keywords: ["知识库", "自动采集"],
  });
  expect(sent.every((call) => call.url === "/api/reading-plans")).toBe(true);
  expect(f.get("reading-status").textContent).toContain("计划生成未调用模型");
});

test("saved plans display all candidates with scope warnings and safely preview frozen text without implying owner feedback", async () => {
  const view = planFixture();
  const f = harness(async (url) =>
    apiJson(
      url.includes("/sources/")
        ? {
            plan_id: view.plan.plan_id,
            version_id: ver,
            title: malicious,
            source_text: malicious,
            source_url: "javascript:steal()",
            source_completeness: "unknown",
          }
        : view,
    ),
  );
  await settle();
  expect(f.get("reading-selected").textContent).toContain(malicious);
  expect(f.get("reading-selected").textContent).toContain("问题不同，未用于本次排序");
  expect(f.get("reading-selected").textContent).toContain("规则诊断：110 / 110");
  expect(f.get("reading-selected").textContent).toContain("完整性未知");
  expect(f.get("reading-candidates").textContent).toContain("超过本次阅读时间");
  expect(f.get("reading-evaluation").textContent).toContain("准确率：未知");
  expect(f.get("reading-evaluation").textContent).toContain("0 / 2");
  f.get("judgment-text").value = "实际判断草稿";
  button(f, "reading-selected", "预览计划原文").emit("click");
  await settle();
  expect(f.get("reading-preview").textContent).toContain(malicious);
  expect(f.get("reading-preview").hidden).toBe(false);
  expect(f.get("judgment-text").value).toBe("实际判断草稿");
  for (const root of ["reading-selected", "reading-preview"])
    for (const tag of ["img", "script", "a", "iframe"])
      expect(f.get(root).querySelectorAll(tag)).toHaveLength(0);
  expect(f.calls.every((call) => call.init?.method === "GET")).toBe(true);
  expect(f.get("reading-feedback").hidden).toBe(true);
});

test("feedback requires explicit owner stage and reason, keeps drafts per article, survives refresh and reuses identity after response loss", async () => {
  const view = planFixture();
  let posts = 0;
  const f = harness(async (url, init) => {
    if (url === "/api/reading-feedback") {
      const saved = JSON.parse(String(init?.body));
      view.feedback = [
        { ...saved, feedback_id: "feedback_fixture", author: "owner", created_at: Date.now() },
      ];
      view.evaluation.after_reading.labelled_count = 1;
      posts++;
      if (posts === 1) throw new Error("lost after commit");
    }
    return apiJson(view);
  });
  await settle();
  button(f, "reading-selected", "填写选文反馈").emit("click");
  expect(f.get("reading-feedback-phase").value).toBe("");
  expect(f.get("reading-feedback-decision").value).toBe("");
  expect(f.get("reading-feedback-submit").disabled).toBe(true);
  f.get("reading-feedback-phase").value = "after_reading";
  f.get("reading-feedback-decision").value = "worth_reading";
  f.document.emit("change");
  expect(f.get("reading-feedback-submit").disabled).toBe(true);
  f.get("reading-feedback-reason").value = "我读后想实现一个可追溯的收件实验。";
  f.document.emit("input");
  expect(f.get("reading-feedback-submit").disabled).toBe(false);
  button(f, "reading-candidates", "填写选文反馈").emit("click");
  expect(f.get("reading-feedback-reason").value).toBe("");
  f.get("reading-feedback-reason").value = "另一篇的未保存草稿";
  button(f, "reading-selected", "填写选文反馈").emit("click");
  expect(f.get("reading-feedback-reason").value).toBe("我读后想实现一个可追溯的收件实验。");
  expect(f.get("reading-feedback-phase").value).toBe("after_reading");
  f.get("reading-feedback-reason").focus();
  await f.client.poll();
  await f.client.loadReading();
  expect(f.document.activeElement).toBe(f.get("reading-feedback-reason"));
  expect(f.get("reading-feedback-reason").value).toBe("我读后想实现一个可追溯的收件实验。");
  f.get("reading-feedback-form").emit("submit");
  await settle();
  expect(f.get("reading-feedback-status").textContent).toContain("network_error");
  f.get("reading-feedback-form").emit("submit");
  await settle();
  const writes = f.calls.filter((call) => call.url === "/api/reading-feedback");
  expect(writes).toHaveLength(2);
  expect(writes[0]?.init?.body).toBe(writes[1]?.init?.body);
  expect(f.get("reading-feedback-records").textContent).toContain(
    "我读后想实现一个可追溯的收件实验。",
  );
  expect(f.get("reading-feedback-reason").value).toBe("我读后想实现一个可追溯的收件实验。");
  const restored = harness(async () => apiJson(view));
  await settle();
  button(restored, "reading-selected", "填写选文反馈").emit("click");
  expect(restored.get("reading-feedback-records").textContent).toContain("阅读后 · 值得读");
  expect(restored.get("reading-feedback-reason").value).toBe("");
  expect(restored.get("reading-evaluation").textContent).toContain("准确率：未知");
});

test("processing handoff cannot overwrite unsaved batch inputs without consent or dispatch models", async () => {
  const view = planFixture();
  const f = harness(async () => apiJson(view));
  await settle();
  f.get("batch-versions").value = ver2;
  f.get("batch-question").value = "我的另一个研究问题";
  f.get("batch-revision").value = "existing";
  f.get("batch-public").checked = true;
  button(f, "reading-selected", "送到处理表单").emit("click");
  expect(f.get("batch-versions").value).toBe(ver2);
  expect(f.get("batch-question").value).toBe("我的另一个研究问题");
  expect(f.confirms).toHaveLength(1);
  f.allowConfirm();
  button(f, "reading-selected", "送到处理表单").emit("click");
  expect(f.get("batch-versions").value).toBe(ver);
  expect(f.get("batch-question").value).toBe(view.plan.input.question);
  expect(f.get("batch-revision").value).toBe("");
  expect(f.get("batch-public").checked).toBe(false);
  expect(f.calls.every((call) => call.init?.method === "GET")).toBe(true);
});

test("malformed plans fail closed and session expiry disables reading actions while keeping drafts", async () => {
  let mode = "valid";
  const f = harness(async () =>
    mode === "expired"
      ? apiJson({ error: { code: "invalid_session" } }, 401)
      : apiJson(mode === "valid" ? planFixture() : { plan: { plan_id: "/private/secret" } }),
  );
  await settle();
  fillPlan(f);
  mode = "invalid";
  await f.client.loadReading();
  expect(f.get("reading-status").textContent).toContain("invalid_response");
  expect(f.get("reading-status").textContent).not.toContain("/private/secret");
  mode = "expired";
  await f.client.loadReading();
  expect(f.get("reading-submit").disabled).toBe(true);
  expect(f.get("reading-refresh").disabled).toBe(true);
  expect(
    f
      .get("reading-selected")
      .querySelectorAll("button")
      .every((item) => item.disabled),
  ).toBe(true);
  expect(f.get("reading-question").value).toBe("如何建立知识库？");
  const count = f.calls.length;
  f.get("reading-form").emit("submit");
  expect(f.calls).toHaveLength(count);
});
