import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runFeedbackEventsCli } from "../../src/cli/brain-feedback-events.ts";
import { runReadingTriageCli } from "../../src/cli/brain-reading-triage.ts";
import { imaSourceKey, parseImaMarkdown } from "../../src/local-console/ima-source.ts";
import { ReadingPlanner } from "../../src/local-console/reading-plan.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

async function fixture() {
  const root = temporaryDirectory("brain-triage-cli-");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(`${root}/input`);
  mkdirSync(`${root}/sources`);
  let now = Date.parse("2026-09-09T00:00:00.000Z");
  const store = new LocalConsoleStore({
    path: `${root}/brain.sqlite`,
    snapshots: `${root}/sources`,
    now: () => now,
  });
  const planner = new ReadingPlanner(store, { now: () => now });
  const add = async (id: string, body: string, title: string) => {
    now++;
    const locator = `${root}/input/${id}.md`;
    const raw = `---\nsource: ima\nmedia_id: ${id}\nkb_id: triage-fixture\nmedia_type: wechat\ntitle: ${title}\nsynced_at: "2026-09-09T00:00:00.000Z"\ncontent_format: markdown-from-html\nsource_url: "https://example.com/${id}"\n---\n${body}\n`;
    writeFileSync(locator, raw);
    const parsed = parseImaMarkdown(Buffer.from(raw));
    const sourceKey = imaSourceKey(parsed);
    const ids = await store.ingest({ locator, allowlist: [`${root}/input`], sourceKey });
    store.recordInbox({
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
      state: "captured",
      error_class: null,
    });
    return ids;
  };
  const a = await add("a1", "工程 系统 的 信息 获取 ".repeat(40), "工程文章");
  const b = await add("b2", "与 问题 无关 的 内容 ".repeat(40), "无关文章");
  const view = planner.create({
    idempotency_key: "plan1",
    question: "如何构建我的信息获取系统？",
    domain: "technology",
    minutes: 60,
    keywords: ["工程"],
  });
  planner.feedback({
    idempotency_key: "fb1",
    plan_id: view.plan.plan_id,
    version_id: a.version_id,
    decision: "worth_reading",
    stage: "before_reading",
    reason: "相关",
  });
  store.close();
  return { root, planId: view.plan.plan_id, versionA: a.version_id, versionB: b.version_id };
}

test("feedback-events CLI exports the §5.8 view of the latest plan as JSON lines outside the runtime", async () => {
  const { root, versionA } = await fixture();
  const out = path.join(temporaryDirectory("brain-triage-out-"), "events.jsonl");
  cleanup.push(() => rmSync(path.dirname(out), { recursive: true, force: true }));
  expect(await runFeedbackEventsCli([])).toEqual({
    exitCode: 2,
    output: '{"error":{"code":"invalid_arguments"}}',
  });
  expect(
    await runFeedbackEventsCli(["--runtime-root", root, "--out", path.join(root, "events.jsonl")]),
  ).toEqual({ exitCode: 2, output: '{"error":{"code":"invalid_arguments"}}' });
  const result = await runFeedbackEventsCli(["--runtime-root", root, "--out", out]);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.output)).toMatchObject({ rows: 1, out });
  const rows = readFileSync(out, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(rows[0]).toMatchObject({
    event_type: "worth_reading",
    phase: "pre_read",
    source_channel: "brain_local",
    reason: "相关",
  });
  expect(rows[0].item_id).toMatch(/^(cnt_|sha256:)/);
  expect(result.output).not.toContain(versionA);
});

test("reading-triage export writes the policy-gated items file and compare joins answers with labels", async () => {
  const { root, planId, versionA } = await fixture();
  const outDir = temporaryDirectory("brain-triage-out-");
  cleanup.push(() => rmSync(outDir, { recursive: true, force: true }));
  const itemsOut = path.join(outDir, "items.json");
  const policyPath = path.join(outDir, "policy.json");
  writeFileSync(
    policyPath,
    JSON.stringify({
      rules: [
        { source_key_prefix: "ima:", sensitivity: "public", provider_policy: "cloud_allowed" },
      ],
    }),
  );
  const exported = await runReadingTriageCli([
    "export",
    "--runtime-root",
    root,
    "--plan",
    "latest",
    "--policy",
    policyPath,
    "--out",
    itemsOut,
  ]);
  expect(exported.exitCode).toBe(0);
  const items = JSON.parse(readFileSync(itemsOut, "utf8"));
  expect(items.schema_name).toBe("brain-reading-triage-items");
  expect(items.plan_id).toBe(planId);
  expect(items.items).toHaveLength(2);
  expect(items.items.every((i: { text: string }) => i.text.length > 0)).toBe(true);
  expect(exported.output).not.toContain("工程 系统");
  // Byte-identical rerun.
  const before = readFileSync(itemsOut, "utf8");
  await runReadingTriageCli([
    "export",
    "--runtime-root",
    root,
    "--plan",
    planId,
    "--policy",
    policyPath,
    "--out",
    itemsOut,
  ]);
  expect(readFileSync(itemsOut, "utf8").replace(/"generated_at":"[^"]+"/, "")).toBe(
    before.replace(/"generated_at":"[^"]+"/, ""),
  );
  const itemA = items.items.find((i: { version_id: string }) => i.version_id === versionA);
  const { itemsHash: hashOf } = await import("../../src/reading/triage-compare.ts");
  const answers = {
    schema_name: "alpha-reading-triage-answers",
    schema_version: "1.0",
    generated_at: "2026-09-26T00:00:00.000Z",
    items_hash: hashOf(items),
    theses_hash: "c".repeat(64),
    question_version: "triage/1.0",
    theses: [{ thesis_id: "t1", title: "T1" }],
    answers: items.items.map((i: { item_id: string }) => ({
      item_id: i.item_id,
      triage: i.item_id === itemA.item_id ? "read" : "skip",
      verdicts: [],
      backend_model: "jev-1.13.0",
      cost_micros: 5,
    })),
  };
  const answersPath = path.join(outDir, "answers.json");
  writeFileSync(answersPath, JSON.stringify(answers));
  const reportOut = path.join(outDir, "report.json");
  const compared = await runReadingTriageCli([
    "compare",
    "--runtime-root",
    root,
    "--plan",
    planId,
    "--items",
    itemsOut,
    "--answers",
    answersPath,
    "--out",
    reportOut,
  ]);
  expect(compared.exitCode).toBe(0);
  const report = JSON.parse(readFileSync(reportOut, "utf8"));
  expect(report.totals).toMatchObject({ items: 2, judged: 2 });
  const pre = report.stages.find((s: { stage: string }) => s.stage === "pre_read");
  expect(pre.sets.owner_worth).toBe(1);
  expect(pre.missed.jev).toEqual({ k: 0, n: 1, rate: 0 });
  expect(existsSync(path.join(outDir, "report.md"))).toBe(true);
  expect(
    await runReadingTriageCli([
      "compare",
      "--runtime-root",
      root,
      "--plan",
      planId,
      "--items",
      itemsOut,
      "--answers",
      answersPath,
      "--out",
      path.join(root, "r.json"),
    ]),
  ).toEqual({ exitCode: 2, output: '{"error":{"code":"invalid_arguments"}}' });
});

test("compare verifies the answers' items_hash and never overwrites a foreign companion markdown", async () => {
  const { root, planId } = await fixture();
  const outDir = temporaryDirectory("brain-triage-out-");
  cleanup.push(() => rmSync(outDir, { recursive: true, force: true }));
  const itemsOut = path.join(outDir, "items.json");
  const policyPath = path.join(outDir, "policy.json");
  writeFileSync(
    policyPath,
    JSON.stringify({
      rules: [
        { source_key_prefix: "ima:", sensitivity: "public", provider_policy: "cloud_allowed" },
      ],
    }),
  );
  await runReadingTriageCli([
    "export",
    "--runtime-root",
    root,
    "--plan",
    planId,
    "--policy",
    policyPath,
    "--out",
    itemsOut,
  ]);
  const items = JSON.parse(readFileSync(itemsOut, "utf8"));
  const { itemsHash } = await import("../../src/reading/triage-compare.ts");
  const good = {
    schema_name: "alpha-reading-triage-answers",
    schema_version: "1.0",
    generated_at: "2026-09-26T00:00:00.000Z",
    items_hash: itemsHash(items),
    theses_hash: "c".repeat(64),
    question_version: "triage/1.0",
    theses: [],
    answers: items.items.map((i: { item_id: string }) => ({
      item_id: i.item_id,
      triage: "skip",
      verdicts: [],
      backend_model: "jev-1.13.0",
      cost_micros: 1,
    })),
  };
  const answersPath = path.join(outDir, "answers.json");
  writeFileSync(answersPath, JSON.stringify({ ...good, items_hash: "a".repeat(64) }));
  const reportOut = path.join(outDir, "report.json");
  expect(
    await runReadingTriageCli([
      "compare",
      "--runtime-root",
      root,
      "--plan",
      planId,
      "--items",
      itemsOut,
      "--answers",
      answersPath,
      "--out",
      reportOut,
    ]),
  ).toEqual({ exitCode: 1, output: '{"error":{"code":"answers_mismatch"}}' });
  expect(existsSync(reportOut)).toBe(false);
  // Answers must cover only exported items, once each: a stray or duplicated id is refused.
  const compareWith = (answers: unknown[]) => {
    writeFileSync(answersPath, JSON.stringify({ ...good, answers }));
    return runReadingTriageCli([
      "compare",
      "--runtime-root",
      root,
      "--plan",
      planId,
      "--items",
      itemsOut,
      "--answers",
      answersPath,
      "--out",
      reportOut,
    ]);
  };
  expect(
    await compareWith([...good.answers, { ...good.answers[0], item_id: "cnt_not_exported" }]),
  ).toEqual({
    exitCode: 1,
    output: '{"error":{"code":"answers_membership"}}',
  });
  expect(await compareWith([...good.answers, { ...good.answers[0], triage: "read" }])).toEqual({
    exitCode: 1,
    output: '{"error":{"code":"answers_membership"}}',
  });
  expect(existsSync(reportOut)).toBe(false);
  writeFileSync(answersPath, JSON.stringify(good));
  // A foreign note already sits where the companion Markdown would go.
  writeFileSync(path.join(outDir, "report.md"), "# 我的笔记\n");
  expect(
    await runReadingTriageCli([
      "compare",
      "--runtime-root",
      root,
      "--plan",
      planId,
      "--items",
      itemsOut,
      "--answers",
      answersPath,
      "--out",
      reportOut,
    ]),
  ).toEqual({ exitCode: 1, output: '{"error":{"code":"output_conflict"}}' });
  expect(readFileSync(path.join(outDir, "report.md"), "utf8")).toBe("# 我的笔记\n");
  expect(existsSync(reportOut)).toBe(false);
  rmSync(path.join(outDir, "report.md"));
  expect(
    (
      await runReadingTriageCli([
        "compare",
        "--runtime-root",
        root,
        "--plan",
        planId,
        "--items",
        itemsOut,
        "--answers",
        answersPath,
        "--out",
        reportOut,
      ])
    ).exitCode,
  ).toBe(0);
  // Our own report may be regenerated in place.
  expect(
    (
      await runReadingTriageCli([
        "compare",
        "--runtime-root",
        root,
        "--plan",
        planId,
        "--items",
        itemsOut,
        "--answers",
        answersPath,
        "--out",
        reportOut,
      ])
    ).exitCode,
  ).toBe(0);
  expect(readFileSync(path.join(outDir, "report.md"), "utf8")).toContain("brain-reading-triage");
});

test("export needs an explicit policy file, marks unknown sources, and never overwrites foreign or symlinked destinations", async () => {
  const { root, planId } = await fixture();
  const outDir = temporaryDirectory("brain-triage-out-");
  cleanup.push(() => rmSync(outDir, { recursive: true, force: true }));
  const itemsOut = path.join(outDir, "items.json");
  // Without --policy nothing is authorized: every item is excluded as policy_unknown.
  const bare = await runReadingTriageCli([
    "export",
    "--runtime-root",
    root,
    "--plan",
    planId,
    "--out",
    itemsOut,
  ]);
  expect(bare.exitCode).toBe(0);
  const bareDoc = JSON.parse(readFileSync(itemsOut, "utf8"));
  expect(bareDoc.items).toEqual([]);
  expect(bareDoc.excluded.map((e: { reason: string }) => e.reason)).toEqual([
    "policy_unknown",
    "policy_unknown",
  ]);
  const policyPath = path.join(outDir, "policy.json");
  writeFileSync(
    policyPath,
    JSON.stringify({
      rules: [
        { source_key_prefix: "ima:", sensitivity: "public", provider_policy: "cloud_allowed" },
      ],
    }),
  );
  const allowed = await runReadingTriageCli([
    "export",
    "--runtime-root",
    root,
    "--plan",
    planId,
    "--policy",
    policyPath,
    "--out",
    itemsOut,
  ]);
  expect(allowed.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(itemsOut, "utf8")).items).toHaveLength(2);
  const badPolicy = path.join(outDir, "bad.json");
  writeFileSync(
    badPolicy,
    JSON.stringify({
      rules: [
        { source_key_prefix: "ima:", sensitivity: "restricted", provider_policy: "cloud_allowed" },
      ],
    }),
  );
  expect(
    await runReadingTriageCli([
      "export",
      "--runtime-root",
      root,
      "--plan",
      planId,
      "--policy",
      badPolicy,
      "--out",
      itemsOut,
    ]),
  ).toEqual({ exitCode: 1, output: '{"error":{"code":"policy_invalid"}}' });
  // A foreign JSON file at the destination is never truncated.
  const foreign = path.join(outDir, "notes.json");
  writeFileSync(foreign, '{"mine":true}');
  expect(
    await runReadingTriageCli([
      "export",
      "--runtime-root",
      root,
      "--plan",
      planId,
      "--policy",
      policyPath,
      "--out",
      foreign,
    ]),
  ).toEqual({ exitCode: 1, output: '{"error":{"code":"output_conflict"}}' });
  expect(readFileSync(foreign, "utf8")).toBe('{"mine":true}');
  // A symlink that points back into the runtime is rejected even though its spelling is outside.
  const { symlinkSync } = await import("node:fs");
  const link = path.join(outDir, "into-runtime");
  symlinkSync(path.join(root, "sources"), link);
  expect(
    await runReadingTriageCli([
      "export",
      "--runtime-root",
      root,
      "--plan",
      planId,
      "--policy",
      policyPath,
      "--out",
      path.join(link, "items.json"),
    ]),
  ).toEqual({ exitCode: 2, output: '{"error":{"code":"invalid_arguments"}}' });
  const events = path.join(outDir, "events.jsonl");
  writeFileSync(events, "not json\n");
  expect(await runFeedbackEventsCli(["--runtime-root", root, "--out", events])).toEqual({
    exitCode: 1,
    output: '{"error":{"code":"output_conflict"}}',
  });
  expect(readFileSync(events, "utf8")).toBe("not json\n");
});

test("the CLIs open the runtime read-only and the feedback view keeps label history", async () => {
  const { root, planId, versionA } = await fixture();
  const outDir = temporaryDirectory("brain-triage-out-");
  cleanup.push(() => rmSync(outDir, { recursive: true, force: true }));
  // The owner changes the pre-read label; both events must appear in the §5.8 view.
  const store = new LocalConsoleStore({
    path: `${root}/brain.sqlite`,
    snapshots: `${root}/sources`,
  });
  new ReadingPlanner(store).feedback({
    idempotency_key: "fb2",
    plan_id: planId,
    version_id: versionA,
    decision: "defer",
    stage: "before_reading",
    reason: "改主意",
  });
  store.close();
  const out = path.join(outDir, "events.jsonl");
  const result = await runFeedbackEventsCli(["--runtime-root", root, "--out", out]);
  expect(JSON.parse(result.output).rows).toBe(2);
  const rows = readFileSync(out, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(rows.map((r) => r.event_type)).toEqual(["worth_reading", "defer"]);
  // Read-only: the database bytes are untouched and a missing runtime is not created.
  const before = readFileSync(`${root}/brain.sqlite`);
  await runReadingTriageCli([
    "export",
    "--runtime-root",
    root,
    "--plan",
    planId,
    "--out",
    path.join(outDir, "i.json"),
  ]);
  expect(Buffer.compare(readFileSync(`${root}/brain.sqlite`), before)).toBe(0);
  const empty = temporaryDirectory("brain-triage-empty-");
  cleanup.push(() => rmSync(empty, { recursive: true, force: true }));
  mkdirSync(path.join(empty, "sources"));
  expect(
    await runReadingTriageCli([
      "export",
      "--runtime-root",
      empty,
      "--out",
      path.join(outDir, "j.json"),
    ]),
  ).toEqual({ exitCode: 1, output: '{"error":{"code":"runtime_unavailable"}}' });
  expect(existsSync(path.join(empty, "brain.sqlite"))).toBe(false);
});

test("the label history is complete beyond one page of events", async () => {
  const { root, planId, versionA } = await fixture();
  const store = new LocalConsoleStore({
    path: `${root}/brain.sqlite`,
    snapshots: `${root}/sources`,
  });
  const planner = new ReadingPlanner(store);
  for (let i = 0; i < 1204; i++)
    planner.feedback({
      idempotency_key: `bulk-${i}`,
      plan_id: planId,
      version_id: versionA,
      decision: i % 2 ? "defer" : "worth_reading",
      stage: "before_reading",
      reason: "r",
    });
  // 1 from the fixture + 1204 here.
  expect(store.readingFeedbackHistory(planId)).toHaveLength(1205);
  store.close();
});
