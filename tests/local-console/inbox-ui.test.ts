import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { apiJson } from "../../src/local-console/api.ts";
import { CONSOLE_SCRIPT, type mountConsole } from "../../src/local-console/client.ts";
import type { InboxItem, InboxView } from "../../src/local-console/inbox-types.ts";
import { renderConsolePage } from "../../src/local-console/page.ts";
import type { ArticleReader } from "../../src/local-console/reader.ts";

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
const ver = "ver_00000000-0000-4000-8000-000000000001";
const art = `art_${"a".repeat(64)}`;
const malicious = '<img src=x onerror="steal()"> /private/source.md <script>steal()</script>';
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

function inboxFixture(count = 1): InboxView {
  return {
    scan: {
      configured: true,
      state: "succeeded",
      last_scan_at: 1000,
      error_class: null,
      discovered: count,
      imported: count,
      unchanged: 0,
      waiting_stable: 0,
      excluded: 0,
      failed: 0,
      issues: [],
    },
    items: Array.from(
      { length: count },
      (_, index): InboxItem => ({
        entry_id: `inb_${String(index).padStart(64, "0")}`,
        title: index ? `文章 ${index + 1}` : malicious,
        source_url: "javascript:steal()",
        media_type: "wechat",
        synced_at: "2026-09-08T01:00:00Z",
        observed_source_completeness: "unknown",
        raw_sha256: "a".repeat(64),
        body_sha256: "b".repeat(64),
        canonical_id: "cnt_fixture",
        version_id: `ver_00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        state: "captured",
        error_class: null,
        updated_at: 1000,
        artifact_id: null,
        processing_state: "unprocessed",
        processing_error: null,
      }),
    ),
  };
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
    return response(url, init);
  };
  const client = runInNewContext(CONSOLE_SCRIPT, {
    document,
    window: browser,
    fetch: fetcher,
    AbortController,
  }) as ReturnType<typeof mountConsole>;
  const get = (id: string) => {
    const found = document.getElementById(id);
    if (!found) throw new Error(`missing ${id}`);
    return found;
  };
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
    select(index: number, checked = true) {
      const checkbox = get("inbox-items").querySelectorAll("input")[index];
      if (!checkbox) throw new Error("missing checkbox");
      checkbox.checked = checked;
      // Native checkboxes fire input (target then document bubble) before change.
      checkbox.emit("input");
      document.emit("input");
      checkbox.emit("change");
      document.emit("change");
    },
  };
}

test("inbox safely shows bounded Chinese metadata and honest completeness without automatic model dispatch", async () => {
  const view = inboxFixture(3);
  view.items[1] = {
    ...must(view.items[1]),
    state: "missing_body",
    observed_source_completeness: "partial",
    version_id: null,
    error_class: "missing_body",
  };
  view.items[2] = {
    ...must(view.items[2]),
    state: "failed",
    version_id: null,
    error_class: "/private/secret-token",
  };
  const f = harness(async () => apiJson(view));
  await settle();
  const items = f.get("inbox-items");
  expect(items.textContent).toContain(malicious);
  expect(items.textContent).toContain("微信");
  expect(items.textContent).toContain("同步时间");
  expect(items.textContent).toContain("完整性未知");
  expect(items.textContent).toContain("缺少正文");
  expect(items.textContent).toContain("来源提示部分原文");
  expect(items.textContent).not.toContain("secret-token");
  expect(items.textContent).not.toContain("javascript:");
  for (const tag of ["a", "img", "script", "iframe"])
    expect(items.querySelectorAll(tag)).toHaveLength(0);
  expect(items.querySelectorAll("input").filter((item) => !item.disabled)).toHaveLength(1);
  expect(f.calls.every((call) => call.init?.method === "GET")).toBe(true);
  expect(renderConsolePage().indexOf('id="inbox-heading"')).toBeLessThan(
    renderConsolePage().indexOf('id="reader-heading"'),
  );
  expect(renderConsolePage()).toContain('<details id="advanced-batch">');
  expect(renderConsolePage()).toContain('<details id="advanced-artifact">');
});

test("selecting up to five inbox articles fills the batch without dispatch; polling retains selections and drafts", async () => {
  const view = inboxFixture(6);
  const f = harness(async () => apiJson(view));
  await settle();
  f.get("judgment-text").value = "我的未保存判断";
  f.get("wiki-text").value = "我的未保存综合";
  f.get("batch-question").value = "这对工程实践有什么帮助？";
  f.get("batch-revision").value = "inbox_1";
  f.get("batch-public").checked = true;
  for (let i = 0; i < 5; i++) f.select(i);
  expect(f.get("batch-versions").value.split("\n")).toEqual(
    view.items.slice(0, 5).map((item) => must(item.version_id)),
  );
  expect(f.get("inbox-selection").textContent).toContain("5 / 5");
  expect(f.get("inbox-items").querySelectorAll("input")[5]?.disabled).toBe(true);
  f.select(5); // Synthetic event must not bypass the disabled guard.
  expect(f.client.batchPayload().version_ids).toHaveLength(5);
  expect(f.get("batch-submit").disabled).toBe(false);
  must(view.items[0]).processing_state = "running";
  await f.client.poll();
  expect(f.get("batch-versions").value.split("\n")).toHaveLength(4);
  expect(f.get("judgment-text").value).toBe("我的未保存判断");
  expect(f.get("wiki-text").value).toBe("我的未保存综合");
  expect(f.get("batch-question").value).toBe("这对工程实践有什么帮助？");
  expect(f.calls.every((call) => call.init?.method === "GET")).toBe(true);
});

test("ready inbox action uses safe article loader and its existing draft protection", async () => {
  const view = inboxFixture();
  must(view.items[0]).processing_state = "ready";
  must(view.items[0]).artifact_id = art;
  const f = harness(async (url) =>
    apiJson(url.startsWith("/api/artifacts/") ? articleFixture() : view),
  );
  await settle();
  f.get("judgment-text").value = "保留未保存判断";
  const button = must(
    f
      .get("inbox-items")
      .querySelectorAll("button")
      .find((item) => item.textContent === "打开阅读"),
  );
  expect(button.textContent).toBe("打开阅读");
  button.emit("click");
  await settle();
  expect(f.confirms[0]).toContain("清空编辑区");
  expect(f.calls.filter((call) => call.url.startsWith("/api/artifacts/"))).toHaveLength(0);
  expect(f.get("judgment-text").value).toBe("保留未保存判断");
  f.allowConfirm();
  button.emit("click");
  await settle();
  expect(f.calls.filter((call) => call.url.startsWith("/api/artifacts/"))).toHaveLength(1);
  expect(f.get("article-content").hidden).toBe(false);
  f.get("judgment-text").value = "新的判断草稿";
  button.emit("click");
  await settle();
  expect(f.get("judgment-text").value).toBe("新的判断草稿");
});

test("fixed rescan is serialized, sends empty authenticated body, and session expiry disables every inbox action", async () => {
  let resolveScan!: (response: Response) => void;
  let expired = false;
  const f = harness(async (url) => {
    if (expired) return apiJson({ error: { code: "invalid_session" } }, 401);
    if (url === "/api/inbox/scan")
      return new Promise<Response>((resolve) => {
        resolveScan = resolve;
      });
    return apiJson(inboxFixture());
  });
  await settle();
  f.get("inbox-scan").emit("click");
  f.get("inbox-scan").emit("click");
  expect(f.calls.filter((call) => call.init?.method === "POST")).toHaveLength(1);
  expect(f.calls.find((call) => call.init?.method === "POST")).toMatchObject({
    url: "/api/inbox/scan",
    init: {
      body: "{}",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": "a".repeat(64) },
    },
  });
  resolveScan(apiJson({ accepted: true }));
  await settle();
  expired = true;
  f.get("judgment-text").value = "不能丢失的判断";
  await f.client.poll();
  expect(f.get("inbox-scan").disabled).toBe(true);
  expect(
    f
      .get("inbox-items")
      .querySelectorAll("input")
      .every((item) => item.disabled),
  ).toBe(true);
  const total = f.calls.length;
  f.get("inbox-scan").emit("click");
  await f.client.poll();
  expect(f.calls).toHaveLength(total);
  expect(f.get("judgment-text").value).toBe("不能丢失的判断");
  expect(f.tasks.size).toBe(0);
});

test("missing or malformed inbox degrades only inbox and displays fixed errors", async () => {
  let missing = true;
  const f = harness(async () =>
    missing
      ? apiJson({ error: { code: "not_found" } }, 404)
      : apiJson({ items: "/private/secret", scan: {} }),
  );
  await settle();
  expect(f.get("service-status").textContent).toBe("服务：已连接");
  expect(f.get("inbox-status").textContent).toContain("收件箱暂不可用");
  expect(f.get("inbox-scan").disabled).toBe(true);
  missing = false;
  await f.client.poll();
  expect(f.get("service-status").textContent).toBe("服务：已连接");
  expect(f.get("inbox-status").textContent).toContain("格式异常");
  expect(f.get("inbox-status").textContent).not.toContain("/private/secret");
});

test("raw inbox preview reads only the checked snapshot and preserves article, owner and Wiki drafts", async () => {
  const view = inboxFixture();
  const f = harness(async (url) =>
    apiJson(
      url.endsWith("/source")
        ? {
            entry_id: must(view.items[0]).entry_id,
            title: malicious,
            version_id: ver,
            source_text: malicious,
            source_url: "javascript:steal()",
            source_completeness: "unknown",
          }
        : view,
    ),
  );
  await settle();
  f.get("judgment-text").value = "原判断草稿";
  f.get("wiki-text").value = "原综合草稿";
  must(
    f
      .get("inbox-items")
      .querySelectorAll("button")
      .find((item) => item.textContent === "预览原文"),
  ).emit("click");
  await settle();
  expect(f.calls.at(-1)?.url).toBe(`/api/inbox/${must(view.items[0]).entry_id}/source`);
  expect(f.get("inbox-preview").textContent).toContain(malicious);
  expect(f.get("inbox-preview").textContent).toContain("完整性未知");
  expect(f.get("inbox-preview").querySelectorAll("pre")[0]?.textContent).toBe(malicious);
  for (const tag of ["a", "img", "script", "iframe"])
    expect(f.get("inbox-preview").querySelectorAll(tag)).toHaveLength(0);
  expect(f.get("judgment-text").value).toBe("原判断草稿");
  expect(f.get("wiki-text").value).toBe("原综合草稿");
  expect(f.confirms).toHaveLength(0);
  expect(f.calls.every((call) => call.init?.method === "GET")).toBe(true);
});

test("a captured article with newly malformed metadata keeps its snapshot while bounded scan issues explain the failed update", async () => {
  const view = inboxFixture();
  const f = harness(async () => apiJson(view));
  await settle();
  const originalVersion = must(must(view.items[0]).version_id);
  const injectedFilename = '<img src=x onerror="steal()">broken.md';
  view.scan.failed = 23;
  view.scan.issues = Array.from({ length: 23 }, (_, index) => ({
    filename: index ? `broken-${index}.md` : injectedFilename,
    error_class: index ? "/private/secret-token" : "ima_invalid_frontmatter",
  }));
  await f.client.poll();
  expect(f.get("inbox-issues").hidden).toBe(false);
  expect(f.get("inbox-issues").textContent).toContain("已有的旧快照保留");
  expect(f.get("inbox-issues").textContent).toContain("新变化未接收");
  expect(f.get("inbox-issues").textContent).toContain(injectedFilename);
  expect(f.get("inbox-issues").textContent).toContain("文章头部信息不符合 IMA 同步格式");
  expect(f.get("inbox-issues").textContent).not.toContain("secret-token");
  expect(f.get("inbox-issues").querySelectorAll("li")).toHaveLength(20);
  for (const tag of ["a", "img", "script", "iframe"])
    expect(f.get("inbox-issues").querySelectorAll(tag)).toHaveLength(0);
  expect(f.get("inbox-items").querySelectorAll("input")[0]?.dataset.version).toBe(originalVersion);
  expect(f.calls.every((call) => call.init?.method === "GET")).toBe(true);
  view.scan.issues = [];
  view.scan.failed = 0;
  await f.client.poll();
  expect(f.get("inbox-issues").hidden).toBe(true);
  expect(f.get("inbox-issues").textContent).toBe("");
});

test("native checkbox input-before-change bubbling commits both select and deselect before document refresh", async () => {
  const view = inboxFixture();
  const f = harness(async () => apiJson(view));
  await settle();
  const checkbox = must(f.get("inbox-items").querySelectorAll("input")[0]);
  f.select(0);
  expect(checkbox.checked).toBe(true);
  expect(f.get("batch-versions").value).toBe(must(must(view.items[0]).version_id));
  expect(f.get("inbox-selection").textContent).toContain("1 / 5");
  f.select(0, false);
  expect(checkbox.checked).toBe(false);
  expect(f.get("batch-versions").value).toBe("");
  expect(f.get("inbox-selection").textContent).toContain("0 / 5");
  expect(f.calls.every((call) => call.init?.method === "GET")).toBe(true);
});
