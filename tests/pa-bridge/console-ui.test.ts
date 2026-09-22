import { expect, test } from "bun:test";
import { BRIDGE_HTML, type BridgeStatus, mountBridgeConsole } from "../../src/pa-bridge/console.ts";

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
      ...(child.tag === tag || (tag === "input:checked" && child.tag === "input" && child.checked)
        ? [child]
        : []),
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
    for (const match of BRIDGE_HTML.matchAll(/<([a-z][a-z0-9]*)\b([^>]*\bid="([^"]+)"[^>]*)>/g)) {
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

function fixture() {
  const document = new TestDocument();
  const get = (id: string) => must(document.getElementById(id));
  const candidate = {
    candidate_id: "candidate_1",
    question: "fixture question",
    text: "fixture quote",
    content_sha256: "a".repeat(64),
    previous_revision_id: null,
    previous_content_sha256: null,
    claim_refs: [
      { claim_id: "claim_1", mapping_id: "map_1", quote: "fixture quote", start: 0, end: 13 },
    ],
    review_status: "pending",
    validity: "valid",
  };
  let snapshot: BridgeStatus = {
    sources: [
      {
        mapping_id: "map_1",
        source_id: "source_1",
        version_id: "version_1",
        visible: true,
        reason: "allowed",
      },
    ],
    candidates: [candidate],
    revisions: [
      {
        ...candidate,
        revision_id: "wiki_1",
        evaluation_mode: "fixture",
        exposure_status: "unexposed",
      },
    ],
    external_feedback_count: 0,
    behavior_count: 0,
  };
  let failure: string | null = null;
  let pause: Promise<void> | null = null;
  let writes = 0;
  const fetcher = async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") writes++;
    if (pause) await pause;
    if (failure) return Response.json({ error: { code: failure } }, { status: 403 });
    if (url === "/api/bridge") return Response.json(snapshot);
    if (url.includes("/sources/"))
      return Response.json({
        source_ref: {},
        text: "fixture quote",
        normalized_text_sha256: "a".repeat(64),
      });
    return Response.json(candidate);
  };
  mountBridgeConsole(document as unknown as Document, { crypto }, fetcher as typeof fetch);
  return {
    get,
    document,
    setFailure: (code: string) => {
      failure = code;
    },
    setSnapshot: (next: BridgeStatus) => {
      snapshot = next;
    },
    setPause: (next: Promise<void> | null) => {
      pause = next;
    },
    writes: () => writes,
  };
}
async function openReview(f: ReturnType<typeof fixture>) {
  await settle();
  must(f.get("bridge-candidates").children[0]).emit("click");
  await settle();
  must(f.get("bridge-claims").querySelectorAll("button")[0]).emit("click");
  await settle();
  f.get("bridge-reason").value = "synthetic review reason";
  f.get("bridge-question").value = "my question";
  f.get("bridge-confirm").checked = true;
  f.get("bridge-confirm").emit("change");
  expect(f.get("bridge-accept").disabled).toBe(false);
  expect(f.get("bridge-source-text").textContent).toContain("fixture quote");
}
function cleared(f: ReturnType<typeof fixture>) {
  expect(f.get("bridge-detail").hidden).toBe(true);
  expect(f.get("bridge-evidence").hidden).toBe(true);
  for (const id of [
    "bridge-before",
    "bridge-after",
    "bridge-claims",
    "bridge-source-text",
    "bridge-revisions",
  ])
    expect(f.get(id).textContent).toBe("");
  expect(f.get("bridge-confirm").checked).toBe(false);
  expect(f.get("bridge-accept").disabled).toBe(true);
  expect(f.get("bridge-reason").value).toBe("synthetic review reason");
  expect(f.get("bridge-question").value).toBe("my question");
}
test("refresh clears retained evidence before slow authorization check, including when it fails", async () => {
  const f = fixture();
  await openReview(f);
  let release!: () => void;
  f.setPause(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  f.get("bridge-refresh").emit("click");
  cleared(f);
  f.setFailure("invalid_session");
  release();
  await settle();
  cleared(f);
  f.get("bridge-accept-form").emit("submit");
  await settle();
  expect(f.writes()).toBe(0);
  expect(f.get("bridge-status").textContent).toContain("会话已过期");
});
test("withdrawal refresh removes old review even when new empty snapshot succeeds", async () => {
  const f = fixture();
  await openReview(f);
  f.setSnapshot({
    sources: [],
    candidates: [],
    revisions: [],
    external_feedback_count: 0,
    behavior_count: 0,
  });
  f.get("bridge-refresh").emit("click");
  await settle();
  expect(f.get("bridge-after").textContent).toBe("");
  expect(f.get("bridge-source-text").textContent).toBe("");
  expect(f.get("bridge-accept").disabled).toBe(true);
  expect(f.get("bridge-revisions").textContent).not.toContain("fixture quote");
});
test("denied source preview invalidates previously rendered revisions and acceptance state", async () => {
  const f = fixture();
  await openReview(f);
  f.setFailure("source_access_blocked");
  must(f.get("bridge-claims").querySelectorAll("button")[0]).emit("click");
  await settle();
  cleared(f);
  expect(f.get("bridge-status").textContent).toContain("来源已撤回");
});

test("reopening the same refreshed candidate preserves its reason but requires a fresh confirmation", async () => {
  const f = fixture();
  await openReview(f);
  f.get("bridge-refresh").emit("click");
  await settle();
  must(f.get("bridge-candidates").children[0]).emit("click");
  await settle();
  expect(f.get("bridge-reason").value).toBe("synthetic review reason");
  expect(f.get("bridge-confirm").checked).toBe(false);
  expect(f.get("bridge-accept").disabled).toBe(true);
});
