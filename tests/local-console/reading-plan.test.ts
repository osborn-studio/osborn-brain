import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hashBytes } from "../../src/capture/local-source.ts";
import { imaSourceKey, parseImaMarkdown } from "../../src/local-console/ima-source.ts";
import { estimateReadingMinutes, ReadingPlanner } from "../../src/local-console/reading-plan.ts";
import type {
  ReadingFeedbackInput,
  ReadingPlanInput,
} from "../../src/local-console/reading-types.ts";
import { analyzeArticle, SEMANTIC_DIMENSIONS } from "../../src/local-console/scoring.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});
function fixture() {
  const root = temporaryDirectory("brain-reading-plan-");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(`${root}/input`);
  mkdirSync(`${root}/snapshots`);
  let now = Date.parse("2026-09-09T00:00:00.000Z");
  const store = new LocalConsoleStore({
    path: `${root}/brain.sqlite`,
    snapshots: `${root}/snapshots`,
    now: () => now,
  });
  cleanup.push(() => store.close());
  const planner = new ReadingPlanner(store, { now: () => now });
  const add = async (id: string, body: string, title = "合成文章") => {
    now++;
    const locator = `${root}/input/${id}.md`;
    const raw = `---\nsource: ima\nmedia_id: ${id}\nkb_id: reading-fixture\nmedia_type: wechat\ntitle: ${title}\nsynced_at: "2026-09-09T00:00:00.000Z"\ncontent_format: markdown-from-html\nsource_url: "https://example.com/${id}"\n---\n${body}\n`;
    writeFileSync(locator, raw);
    const parsed = parseImaMarkdown(Buffer.from(raw));
    const sourceKey = imaSourceKey(parsed);
    const ids = await store.ingest({ locator, allowlist: [`${root}/input`], sourceKey });
    const record = {
      entry_id: `inb_${sourceKey.slice(4)}`,
      source_key: sourceKey,
      locator,
      title: parsed.title,
      source_url: parsed.sourceUrl,
      media_type: parsed.mediaType,
      synced_at: parsed.syncedAt,
      raw_sha256: parsed.rawHash,
      body_sha256: parsed.bodyHash,
      observed_source_completeness: parsed.completeness,
      canonical_id: ids.canonical_id,
      version_id: ids.version_id,
      state: "captured" as const,
      error_class: null,
    };
    store.recordInbox(record);
    return { ...ids, record, locator, raw, body: parsed.bodyText };
  };
  return {
    root,
    store,
    planner,
    add,
    advance: () => {
      now += 1000;
    },
  };
}
function input(key = "plan1", patch: Partial<ReadingPlanInput> = {}): ReadingPlanInput {
  return {
    idempotency_key: key,
    question: "如何构建我的信息获取系统？",
    domain: "technology",
    minutes: 60,
    keywords: ["工程"],
    ...patch,
  };
}
function feedback(
  planId: string,
  versionId: string,
  patch: Partial<ReadingFeedbackInput> = {},
): ReadingFeedbackInput {
  return {
    idempotency_key: "feedback1",
    plan_id: planId,
    version_id: versionId,
    stage: "before_reading",
    decision: "worth_reading",
    reason: "合成测试：希望阅读这个工程实验。",
    ...patch,
  };
}
function seedSemantic(
  f: ReturnType<typeof fixture>,
  versionId: string,
  question: string,
  conclusion: "read" | "defer",
) {
  const revision = `fixture-semantic-${crypto.randomUUID()}`;
  const jobs = f.store.registerProcessingBatch([
    {
      version_id: versionId,
      input: { version_id: versionId, question },
      spec: {
        revision,
        skill_version: "synthetic",
        prompt_version: "synthetic",
        config: { question },
      },
    },
  ]);
  const job = jobs.find((job) => job.stage === "semantic_score");
  if (!job) throw new Error("fixture_missing_job");
  const envelope = {
    schema_version: 1,
    operation: "score",
    run_id: "run_fixture",
    trace_id: "trc_fixture",
    input_hash: "a".repeat(64),
    provider: "claude-cli",
    requested_model: "synthetic",
    actual_models: ["synthetic"],
    started_at: "2026-09-09T00:00:00.000Z",
    finished_at: "2026-09-09T00:00:01.000Z",
    status: "succeeded",
    output: {
      dimensions: SEMANTIC_DIMENSIONS.map((id) => ({
        id,
        value: null,
        reason: "合成测试：没有外部查证。",
        metadata_basis: "合成测试正文范围未知。",
        scope: { kind: "metadata" },
      })),
      conclusion,
    },
    usage: null,
    cost_usd: null,
    cost_basis: "unknown",
    error_class: null,
    raw_receipt_hash: "b".repeat(64),
  };
  // Synthetic storage fixture only. No provider transport is invoked or represented as live evidence.
  const db = new Database(`${f.root}/brain.sqlite`);
  const encoded = JSON.stringify(envelope);
  db.run("INSERT INTO results VALUES (?,?,?)", [job.job_id, encoded, hashBytes(encoded)]);
  db.run("UPDATE jobs SET state='succeeded' WHERE job_id=?", [job.job_id]);
  db.close();
  return job;
}

test("local shortlist separates source-body relevance, diagnostic domains, unknown evidence and owner intent", async () => {
  const f = fixture();
  const match = await f.add("match", "工程实践。".repeat(150), "一图读懂合成实验");
  await f.add("unrelated", "园艺花卉。".repeat(150));
  const beforeEvents = f.store.events().length;
  const view = f.planner.create(input());
  const selected = view.plan.items.find((item) => item.version_id === match.version_id);
  expect(selected?.selected).toBe(true);
  expect(selected?.rule_diagnostic?.fast_rejected).toBe(true);
  expect(selected?.rule_diagnostic?.score).toBe(0);
  expect(selected?.source_completeness).toBe("unknown");
  expect(selected?.estimate_is_lower_bound).toBe(true);
  expect(selected?.semantic).toMatchObject({
    state: "unavailable",
    verifiability: null,
    novelty: null,
    corroboration: null,
  });
  expect(view.plan.items.find((item) => !item.selected)?.disposition).toBe("unrelated");
  expect(view.plan.selected_count).toBe(1);
  expect(view.feedback).toEqual([]);
  expect(view.evaluation.before_reading).toMatchObject({
    labelled_count: 0,
    accuracy: null,
    calibrated: false,
  });
  expect(
    f.store
      .events()
      .slice(beforeEvents)
      .map((event) => event.payload.decision),
  ).toEqual(["reading_plan_created"]);
  expect(f.store.listJudgments()).toEqual([]);
  expect(readFileSync(match.locator, "utf8")).toBe(match.raw);
  expect(f.planner.source(view.plan.plan_id, match.version_id).source_text).toBe(match.body);
  expect(f.planner.source(view.plan.plan_id, match.version_id).source_text).not.toContain("kb_id:");
});

test("idempotent replay and normal poll never rerank or reread sources after inbox changes", async () => {
  const f = fixture();
  await f.add("first", "工程自动采集。");
  const original = f.planner.create(input());
  await f.add("later", "工程自动采集。".repeat(100));
  f.store.listInbox = () => {
    throw new Error("unexpected_inbox_read");
  };
  f.store.readingSnapshot = () => {
    throw new Error("unexpected_snapshot_read");
  };
  const before = f.store.events().length;
  expect(f.planner.create(input())).toEqual(original);
  expect(f.planner.latest()).toEqual(original);
  expect(f.planner.view(original.plan.plan_id)).toEqual(original);
  expect(f.store.events()).toHaveLength(before);
  expect(() => f.planner.create(input("plan1", { minutes: 90 }))).toThrow(
    "reading_idempotency_conflict",
  );
  expect(() => f.planner.create(input("plan1", { domain: "finance" }))).toThrow(
    "reading_idempotency_conflict",
  );
});

test("normalization is stable, empty/oversized inputs are rejected and Latin keywords match Chinese boundaries", async () => {
  const f = fixture();
  const yes = await f.add("yes", "AI工程部署API的合成文章。");
  const no = await f.add("no", "paid rainfall bicycle");
  const request = input("normalize", { keywords: [" AI ", "ai", "API"], question: " 我的问题 " });
  const view = f.planner.create(request);
  expect(view.plan.input.keywords).toEqual(["ai", "api"]);
  expect(
    view.plan.items.find((item) => item.version_id === yes.version_id)?.matched_keywords,
  ).toEqual(["ai", "api"]);
  expect(view.plan.items.find((item) => item.version_id === no.version_id)?.selected).toBe(false);
  expect(f.planner.create({ ...request, keywords: ["api", "ai"], question: "我的问题" })).toEqual(
    view,
  );
  for (const patch of [
    { keywords: [] },
    { keywords: Array(13).fill("a") },
    { minutes: 5 },
    { domain: "other" },
    { question: "q".repeat(4097) },
    { keywords: ["a\nb"] },
  ])
    expect(() => f.planner.create({ ...input(crypto.randomUUID()), ...patch })).toThrow(
      "invalid_input",
    );
  expect(() => f.planner.create({ ...input(), extra: "untrusted" })).toThrow("invalid_input");
});

test("time budget, 12-article cap and too-long/excluded visibility are deterministic without unrelated filler", async () => {
  const f = fixture();
  for (let i = 0; i < 15; i++) await f.add(`short${i}`, "工程。".repeat(100));
  const long = await f.add("long", "工程。".repeat(24000));
  await f.add("unrelated", "花草。".repeat(100));
  const view = f.planner.create(input("budget", { minutes: 90 }));
  expect(view.plan.selected_count).toBe(12);
  expect(view.plan.selected_minutes).toBeLessThanOrEqual(90);
  expect(view.plan.items.find((item) => item.version_id === long.version_id)?.disposition).toBe(
    "too_long",
  );
  expect(view.plan.items.filter((item) => item.disposition === "outside_budget")).toHaveLength(3);
  expect(view.plan.items.filter((item) => item.disposition === "unrelated")).toHaveLength(1);
  expect(estimateReadingMinutes("中".repeat(400) + " word".repeat(200))).toBe(5);
  const second = f.planner.create(input("budget-again", { minutes: 90 }));
  expect(second.plan.items).toEqual(view.plan.items);
});

test("domain diagnostics use requested profile while historical finance engine stays unchanged", async () => {
  const f = fixture();
  const article = await f.add("technology", "# 技术报告\n工程 大模型 算法 开源 GPU。".repeat(100));
  const old = analyzeArticle("合成文章", article.body);
  const tech = f.planner.create(input("tech"));
  const finance = f.planner.create(input("finance", { domain: "finance" }));
  expect(tech.plan.items[0]?.rule_diagnostic?.profile).toBe("technology");
  expect(finance.plan.items[0]?.rule_diagnostic?.profile).toBe("finance");
  expect(tech.plan.items[0]?.selected).toBe(finance.plan.items[0]?.selected);
  expect(analyzeArticle("合成文章", article.body)).toEqual(old);
});

test("semantic conclusion only applies to its exact version and question; defer is explicit", async () => {
  const f = fixture();
  const first = await f.add("scored", "合成材料：自动采集。".repeat(100));
  seedSemantic(f, first.version_id, input().question, "read");
  const matching = f.planner.create(input("matching"));
  expect(matching.plan.items[0]?.semantic.state).toBe("applicable");
  expect(matching.plan.items[0]?.semantic.question).toBe(input().question);
  expect(matching.plan.items[0]?.selected).toBe(true);
  const mismatch = f.planner.create(input("mismatch", { question: "如何改善花园？" }));
  expect(mismatch.plan.items[0]?.semantic.state).toBe("question_mismatch");
  expect(mismatch.plan.items[0]?.selected).toBe(false);
  seedSemantic(f, first.version_id, input().question, "defer");
  expect(f.planner.create(input("defer")).plan.items[0]?.disposition).toBe("deferred");
  const changed = await f.add("scored", "这是新版本的工程资料。");
  expect(changed.version_id).not.toBe(first.version_id);
  expect(f.planner.create(input("newversion")).plan.items[0]?.semantic.state).toBe("unavailable");
  expect(f.planner.source(matching.plan.plan_id, first.version_id).source_text).toBe(first.body);
});

test("applicable semantic reading intent outranks broad keyword matches without changing prior plans", async () => {
  const f = fixture();
  const specific = await f.add("specific", "这是一份具体的来源记录。".repeat(160));
  const broad = await f.add("broad", "工程资料。".repeat(5200), "工程资料");
  const before = f.planner.create(input("before-semantic"));
  expect(before.plan.items.find((item) => item.version_id === broad.version_id)?.selected).toBe(
    true,
  );
  expect(before.plan.items.find((item) => item.version_id === specific.version_id)?.selected).toBe(
    false,
  );
  seedSemantic(f, specific.version_id, input().question, "read");
  const after = f.planner.create(input("after-semantic"));
  expect(after.plan.items[0]?.version_id).toBe(specific.version_id);
  expect(after.plan.items[0]?.selected).toBe(true);
  expect(after.plan.items.find((item) => item.version_id === broad.version_id)?.selected).toBe(
    false,
  );
  expect(after.plan.selected_minutes).toBeLessThanOrEqual(60);
  expect(f.planner.create(input("before-semantic"))).toEqual(before);
  const mismatch = f.planner.create(input("different-question", { question: "另一个问题" }));
  expect(mismatch.plan.items[0]?.version_id).toBe(broad.version_id);
});

test("corrupt source is visible but ineligible; replay remains immutable and preview fails without scanning other sources", async () => {
  const f = fixture();
  const article = await f.add("corrupt", "工程依据。".repeat(100));
  const old = f.planner.create(input("before"));
  const version = f.store.versions().find((version) => version.version_id === article.version_id);
  if (!version) throw new Error("fixture_missing_version");
  const snapshot = JSON.parse(version.snapshot_json);
  writeFileSync(snapshot.raw_path, "corrupted");
  f.store.recoverSnapshots = () => {
    throw new Error("unexpected_full_inventory");
  };
  const bad = f.planner.create(input("after"));
  expect(bad.plan.items[0]).toMatchObject({
    selected: false,
    disposition: "unavailable",
    error_class: "reading_source_unavailable",
  });
  expect(f.planner.view(old.plan.plan_id).plan).toEqual(old.plan);
  expect(() => f.planner.source(old.plan.plan_id, article.version_id)).toThrow(
    "reading_source_unavailable",
  );
});

test("partial observation survives same-body metadata update and source-read budget is bounded", async () => {
  const f = fixture();
  const article = await f.add("partial", "工程正文。");
  f.store.recordInbox({ ...article.record, observed_source_completeness: "partial" });
  expect(f.planner.create(input("partial")).plan.items[0]?.source_completeness).toBe("partial");
  for (let i = 0; i < 33; i++) await f.add(`bounded${i}`, "工程正文。");
  const metadata = f.store.readingSnapshotMetadata.bind(f.store);
  f.store.readingSnapshotMetadata = (id) => ({ ...metadata(id), byte_length: 2 * 1024 * 1024 });
  const read = f.store.readingSnapshot.bind(f.store);
  let count = 0;
  f.store.readingSnapshot = (id) => {
    count++;
    return read(id);
  };
  const view = f.planner.create(input("bounded"));
  expect(count).toBe(32);
  expect(view.plan.scope.source_bytes_read).toBe(64 * 1024 * 1024);
  expect(
    view.plan.items.filter((item) => item.error_class === "reading_source_budget_exceeded"),
  ).toHaveLength(2);
});

test("owner feedback is append-only, version-bound, separate before/after, idempotent, with honest denominators", async () => {
  const f = fixture();
  const selected = await f.add("selected", "工程正文。");
  const missed = await f.add("missed", "园艺正文。");
  const view = f.planner.create(input());
  const planId = view.plan.plan_id;
  const request = feedback(planId, selected.version_id);
  const first = f.planner.feedback(request);
  const events = f.store.events().length;
  expect(f.planner.feedback(request)).toEqual(first);
  expect(f.store.events()).toHaveLength(events);
  expect(() => f.planner.feedback({ ...request, reason: "改变同一个请求" })).toThrow(
    "reading_idempotency_conflict",
  );
  expect(() =>
    f.planner.feedback(
      feedback(planId, `ver_${crypto.randomUUID()}`, { idempotency_key: "wrong-version" }),
    ),
  ).toThrow("reading_binding_mismatch");
  expect(() =>
    f.planner.feedback({ ...request, idempotency_key: "long-reason", reason: "字".repeat(1025) }),
  ).toThrow("invalid_input");
  f.planner.feedback(feedback(planId, missed.version_id, { idempotency_key: "missed" }));
  const latest = f.planner.feedback(
    feedback(planId, selected.version_id, {
      idempotency_key: "after",
      stage: "after_reading",
      decision: "defer",
      reason: "读后还需验证。",
    }),
  );
  expect(latest.evaluation.before_reading).toMatchObject({
    labelled_count: 2,
    worth_reading_count: 2,
    overlap_count: 1,
    missed_selection_count: 1,
    missed_selection_denominator: 2,
    accuracy: null,
  });
  expect(latest.evaluation.after_reading).toMatchObject({
    labelled_count: 1,
    selected_labelled_count: 1,
    selected_worth_reading_denominator: 0,
    deferred_count: 1,
    accuracy: null,
  });
  const revised = f.planner.feedback({
    ...request,
    idempotency_key: "revision",
    decision: "not_relevant",
    reason: "读前意愿已改变。",
  });
  expect(revised.feedback).toHaveLength(3);
  expect(revised.evaluation.before_reading.worth_reading_count).toBe(1);
  const feedbackEvents = f.store
    .events()
    .filter((event) => event.payload.decision === "reading_feedback_saved");
  expect(feedbackEvents).toHaveLength(4);
  expect(
    feedbackEvents.every(
      (event) => event.actor.actor_type === "user" && event.actor.actor_id === "owner",
    ),
  ).toBe(true);
  expect(f.store.listJudgments()).toEqual([]);
  expect(revised.plan).toEqual(view.plan);
});

test("saved plans and stage-separated feedback survive reopening a consistent v4 database image", async () => {
  const f = fixture();
  const article = await f.add("restore", "工程正文。");
  const original = f.planner.create(input());
  const expected = f.planner.feedback(feedback(original.plan.plan_id, article.version_id));
  const backup = f.store.serializeForBackup(`${f.root}/brain.sqlite`);
  mkdirSync(`${f.root}/restored`);

  writeFileSync(`${f.root}/restored/brain.sqlite`, backup);
  f.store.close();
  const reopened = new LocalConsoleStore({
    path: `${f.root}/brain.sqlite`,
    snapshots: `${f.root}/snapshots`,
  });
  cleanup.push(() => reopened.close());
  expect(new ReadingPlanner(reopened).latest()).toEqual(expected);
  const restored = new LocalConsoleStore({
    path: `${f.root}/restored/brain.sqlite`,
    snapshots: `${f.root}/snapshots`,
  });
  cleanup.push(() => restored.close());
  const planner = new ReadingPlanner(restored);
  expect(planner.create(input())).toEqual(expected);
  expect(planner.source(original.plan.plan_id, article.version_id).source_text).toBe(article.body);
  const db = new Database(`${f.root}/restored/brain.sqlite`);
  expect(() =>
    db.run("DELETE FROM events WHERE idempotency_key=?", ["local-reading:plan:plan1"]),
  ).toThrow("append-only");
  db.close();
});

test("semantic priority preserves the time cap, admits shorter candidates and never promotes defer", async () => {
  const f = fixture();
  const long = await f.add("priority-too-long", "长文资料。".repeat(7000));
  const shortRead = await f.add("priority-short-read", "具体来源记录。".repeat(100));
  const shortKeyword = await f.add("priority-short-keyword", "工程记录。".repeat(100));
  const deferred = await f.add("priority-deferred", "工程 AI 投资。".repeat(100), "工程 AI 投资");
  const request = input("semantic-priority-budget", { keywords: ["工程", "AI", "投资"] });
  seedSemantic(f, long.version_id, request.question, "read");
  seedSemantic(f, shortRead.version_id, request.question, "read");
  seedSemantic(f, deferred.version_id, request.question, "defer");

  const view = f.planner.create(request);
  const candidate = (versionId: string) => {
    const item = view.plan.items.find((item) => item.version_id === versionId);
    if (!item) throw new Error("missing_synthetic_reading_candidate");
    return item;
  };
  const longItem = candidate(long.version_id);
  const shortReadItem = candidate(shortRead.version_id);
  const shortKeywordItem = candidate(shortKeyword.version_id);
  const deferredItem = candidate(deferred.version_id);

  expect(longItem.semantic).toMatchObject({ state: "applicable", conclusion: "read" });
  expect(longItem.estimated_minutes).toBeGreaterThan(request.minutes);
  expect(longItem).toMatchObject({ selected: false, disposition: "too_long" });
  expect(shortReadItem).toMatchObject({ selected: true, disposition: "selected" });
  expect(shortKeywordItem).toMatchObject({ selected: true, disposition: "selected" });
  expect(deferredItem.semantic).toMatchObject({ state: "applicable", conclusion: "defer" });
  expect(deferredItem).toMatchObject({ selected: false, disposition: "deferred" });
  expect(deferredItem.relevance_score).toBeGreaterThan(shortReadItem.relevance_score);
  expect(deferredItem.rank).toBeGreaterThan(shortReadItem.rank as number);
  expect(deferredItem.rank).toBeGreaterThan(longItem.rank as number);
  expect(view.plan.selected_count).toBe(2);
  expect(view.plan.selected_minutes).toBe(
    (shortReadItem.estimated_minutes as number) + (shortKeywordItem.estimated_minutes as number),
  );
  expect(view.plan.selected_minutes).toBeLessThanOrEqual(request.minutes);
});
