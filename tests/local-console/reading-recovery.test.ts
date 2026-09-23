import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { hashBytes } from "../../src/capture/local-source.ts";
import { createBackup, restoreBackup, verifyBackup } from "../../src/local-console/backup.ts";
import { parseImaMarkdown } from "../../src/local-console/ima-source.ts";
import type { InboxRecord } from "../../src/local-console/inbox-types.ts";
import { ReadingPlanner } from "../../src/local-console/reading-plan.ts";
import type {
  ReadingFeedbackInput,
  ReadingPlanInput,
} from "../../src/local-console/reading-types.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture() {
  const root = temporaryDirectory("brain-reading-recovery-");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["input", "sources", "artifacts", "backups"])
    mkdirSync(path.join(root, dir), { mode: 0o700 });
  const options = { path: path.join(root, "brain.sqlite"), snapshots: path.join(root, "sources") };
  const store = new LocalConsoleStore(options);
  cleanups.push(() => store.close());
  const planner = new ReadingPlanner(store, { now: () => Date.parse("2026-09-09T12:00:00Z") });
  async function capture(media: string, body: string) {
    const identity = hashBytes(JSON.stringify(["synthetic-reading-kb", media]));
    const locator = path.join(root, "input", `${media}.md`);
    const bytes = Buffer.from(
      [
        "---",
        `media_id: ${media}`,
        "kb_id: synthetic-reading-kb",
        "source: ima",
        "media_type: webpage",
        "title: Synthetic reading source",
        "content_format: markdown",
        'synced_at: "2026-09-09T00:00:00.000Z"',
        "---",
        body,
        "",
      ].join("\n"),
    );
    writeFileSync(locator, bytes, { mode: 0o600 });
    const ids = await store.ingest({
      locator,
      allowlist: [path.dirname(locator)],
      sourceKey: `ima:${identity}`,
    });
    const parsed = parseImaMarkdown(bytes);
    const record: InboxRecord = {
      entry_id: `inb_${identity}`,
      source_key: `ima:${identity}`,
      locator,
      title: "Synthetic reading source",
      source_url: "https://example.com/synthetic",
      media_type: "webpage",
      synced_at: "2026-09-09T00:00:00.000Z",
      raw_sha256: parsed.rawHash,
      body_sha256: parsed.bodyHash,
      observed_source_completeness: "unknown",
      ...ids,
      state: "captured",
      error_class: null,
    };
    store.recordInbox(record);
    return { ...ids, record, bytes, body: parsed.bodyText, locator };
  }
  return { root, options, store, planner, capture };
}

function request(key = "synthetic-plan"): ReadingPlanInput {
  return {
    idempotency_key: key,
    question: "Which source helps a synthetic engineering experiment?",
    domain: "technology",
    minutes: 90,
    keywords: ["engineering"],
  };
}
function feedback(
  plan: string,
  version: string,
  patch: Partial<ReadingFeedbackInput> = {},
): ReadingFeedbackInput {
  return {
    idempotency_key: "synthetic-feedback",
    plan_id: plan,
    version_id: version,
    decision: "worth_reading",
    stage: "before_reading",
    reason: "Generated test label, not actual user feedback.",
    ...patch,
  };
}

function processingCounts(databasePath: string) {
  const db = new Database(databasePath, { readonly: true });
  try {
    return Object.fromEntries(
      [
        "jobs",
        "attempts",
        "receipts",
        "results",
        "budget_reservations",
        "budget_settlements",
        "owner_judgments",
        "wiki_revisions",
      ].map((table) => {
        const count = db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get();
        if (!count) throw new Error("missing_fixture_table_count");
        return [table, count.n];
      }),
    );
  } finally {
    db.close();
  }
}

test("v4 staged backup restores exact plan and feedback with idempotent replay and no processing", async () => {
  const f = fixture();
  const article = await f.capture(
    "alpha",
    "Engineering source A contains an explicit synthetic experiment.",
  );
  const baseline = processingCounts(f.options.path);
  const input = request();
  const created = f.planner.create(input);
  const before = feedback(created.plan.plan_id, article.version_id);
  const after = feedback(created.plan.plan_id, article.version_id, {
    idempotency_key: "synthetic-after",
    stage: "after_reading",
    decision: "defer",
  });
  f.planner.feedback(before);
  const saved = f.planner.feedback(after);
  const events = f.store.events();
  const backup = createBackup({
    databasePath: f.options.path,
    snapshotRoot: f.options.snapshots,
    artifactRoot: path.join(f.root, "artifacts"),
    backupRoot: path.join(f.root, "backups"),
    store: f.store,
    configFiles: [],
    faultDomain: "internal_disk",
  });
  expect(backup.manifest.database_schema_version).toBe(4);
  expect(verifyBackup(backup.manifestPath)).toEqual(backup.manifest);
  const target = path.join(f.root, "restored");
  restoreBackup(backup.manifestPath, target);
  const restoredStore = new LocalConsoleStore({
    path: path.join(target, "brain.sqlite"),
    snapshots: path.join(target, "sources"),
  });
  cleanups.push(() => restoredStore.close());
  const restored = new ReadingPlanner(restoredStore);
  expect(restored.latest()).toEqual(saved);
  expect(restored.create(input)).toEqual(saved);
  expect(restored.feedback(before)).toEqual(saved);
  expect(restored.feedback(after)).toEqual(saved);
  expect(restoredStore.events()).toEqual(events);
  expect(processingCounts(path.join(target, "brain.sqlite"))).toEqual(baseline);
  expect(processingCounts(f.options.path)).toEqual(baseline);
  expect(f.store.events()).toEqual(events);
  expect(readFileSync(article.locator)).toEqual(article.bytes);
  // A staged restore preserves paths byte for byte; this verifies records, not runtime relocation.
  expect(restoredStore.readReadingPlan(created.plan.plan_id)).toEqual(created.plan);
});

test("saved plan reads frozen version A after the same inbox entry advances to B", async () => {
  const f = fixture();
  const first = await f.capture("same-entry", "Engineering version A has exact original evidence.");
  const input = request();
  const original = f.planner.create(input);
  const second = await f.capture(
    "same-entry",
    "Engineering version B changes the evidence and is a newer source.",
  );
  expect(second.canonical_id).toBe(first.canonical_id);
  expect(second.version_id).not.toBe(first.version_id);
  expect(f.store.inboxRecord(first.record.entry_id)?.version_id).toBe(second.version_id);
  const events = f.store.events();
  expect(f.planner.create(input)).toEqual(original);
  expect(f.planner.source(original.plan.plan_id, first.version_id).source_text).toBe(first.body);
  expect(() => f.planner.source(original.plan.plan_id, second.version_id)).toThrow(
    "reading_binding_mismatch",
  );
  expect(f.store.events()).toEqual(events);
  const current = f.planner.create(request("new-plan"));
  expect(current.plan.items.map((item) => item.version_id)).toEqual([second.version_id]);
  expect(f.planner.source(current.plan.plan_id, second.version_id).source_text).toBe(second.body);
  expect(readFileSync(second.locator)).toEqual(second.bytes);
});

test("invalid or conflicting feedback cannot create labels, counts or processing work", async () => {
  const f = fixture();
  const article = await f.capture(
    "included",
    "Engineering question matches this generated source.",
  );
  const created = f.planner.create(request());
  const outsider = await f.capture("outsider", "Engineering source captured after the fixed plan.");
  const baseline = processingCounts(f.options.path);
  const initialEvents = f.store.events();
  const input = feedback(created.plan.plan_id, article.version_id);
  for (const malformed of [
    { ...input, decision: "completed" },
    { ...input, stage: "opened" },
    { ...input, version_id: outsider.version_id },
    { ...input, reason: "   " },
    { ...input, plan_id: `rplan_${"f".repeat(64)}` },
    { ...input, author: "owner" },
    { ...input, idempotency_key: "../wrong" },
  ])
    expect(() => f.planner.feedback(malformed)).toThrow();
  expect(f.store.events()).toEqual(initialEvents);
  expect(f.planner.view(created.plan.plan_id).evaluation.before_reading.labelled_count).toBe(0);
  const first = f.planner.feedback(input);
  const events = f.store.events();
  expect(f.planner.feedback(input)).toEqual(first);
  expect(() => f.planner.feedback({ ...input, decision: "not_relevant" })).toThrow(
    "reading_idempotency_conflict",
  );
  expect(f.store.events()).toEqual(events);
  const corrected = f.planner.feedback({
    ...input,
    idempotency_key: "synthetic-correction",
    decision: "not_relevant",
  });
  expect(corrected.feedback).toHaveLength(1);
  expect(corrected.evaluation.before_reading).toMatchObject({
    labelled_count: 1,
    worth_reading_count: 0,
    accuracy: null,
    calibrated: false,
  });
  expect(corrected.evaluation.after_reading.labelled_count).toBe(0);
  expect(corrected.plan).toEqual(created.plan);
  const final = f.planner.feedback({
    ...input,
    idempotency_key: "synthetic-post-reading",
    stage: "after_reading",
  });
  expect(final.feedback).toHaveLength(2);
  expect(final.evaluation.before_reading.worth_reading_count).toBe(0);
  expect(final.evaluation.after_reading.worth_reading_count).toBe(1);
  expect(processingCounts(f.options.path)).toEqual(baseline);
  expect(f.store.listJudgments()).toEqual([]);
  expect(f.store.listWikiRevisions()).toEqual([]);
  expect(
    f.store
      .events()
      .filter((event) => event.payload.decision === "reading_feedback_saved")
      .every((event) => event.actor.actor_type === "user"),
  ).toBe(true);
});

test("normalized plan replay survives reopening while changed request conflicts without writes", async () => {
  const f = fixture();
  await f.capture("stable", "Engineering original frozen source.");
  const input = request();
  const saved = f.planner.create({
    ...input,
    keywords: [" Engineering ", "engineering"],
    question: ` ${input.question} `,
  });
  const events = f.store.events();
  f.store.close();
  const reopened = new LocalConsoleStore(f.options);
  cleanups.push(() => reopened.close());
  const planner = new ReadingPlanner(reopened);
  expect(planner.latest()).toEqual(saved);
  expect(planner.create(input)).toEqual(saved);
  for (const patch of [
    { question: "A different question" },
    { minutes: 60 },
    { domain: "finance" },
    { keywords: ["different"] },
  ])
    expect(() => planner.create({ ...input, ...patch })).toThrow("reading_idempotency_conflict");
  expect(reopened.events()).toEqual(events);
});

test("newly observed partial IMA content remains partial when the immutable body version is reused", async () => {
  const f = fixture();
  const article = await f.capture(
    "partial-observation",
    "Engineering content has an unknown source range.",
  );
  expect(f.store.snapshot(article.version_id).snapshot.source_completeness).toBe("unknown");
  f.store.recordInbox({ ...article.record, observed_source_completeness: "partial" });
  const view = f.planner.create(request());
  const item = view.plan.items.find((candidate) => candidate.version_id === article.version_id);
  expect(item).toMatchObject({ source_completeness: "partial", estimate_is_lower_bound: true });
  expect(f.planner.source(view.plan.plan_id, article.version_id).source_completeness).toBe(
    "partial",
  );
});
