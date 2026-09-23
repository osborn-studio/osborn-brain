import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { ImaInbox } from "../../src/local-console/ima-inbox.ts";
import { LocalConsoleStore } from "../../src/local-console/store.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});
function note(id = "article1", body = "真正的正文，有原文依据。", at = "2026-09-08T01:00:00.000Z") {
  return `---\nsource: ima\nmedia_id: ${id}\nkb_id: library1\nmedia_type: wechat\ntitle: 收件测试\nsynced_at: "${at}"\ncontent_format: markdown-from-html\nsource_url: "https://mp.weixin.qq.com/s/example"\n---\n${body}\n`;
}
function fixture() {
  const root = temporaryDirectory("brain-ima-scan-");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const input = `${root}/input`,
    snapshots = `${root}/snapshots`;
  mkdirSync(input);
  mkdirSync(snapshots);
  let now = Date.parse("2026-09-08T02:00:00.000Z");
  const store = new LocalConsoleStore({ path: `${root}/brain.sqlite`, snapshots, now: () => now });
  cleanup.push(() => store.close());
  const inbox = new ImaInbox(
    store,
    { root: input, captured_after: "2026-09-08T00:00:00.000Z", interval_seconds: 60 },
    { now: () => now },
  );
  cleanup.push(() => inbox.stop());
  return {
    root,
    input,
    store,
    inbox,
    advance: () => {
      now += 11000;
    },
    write: (name: string, bytes: string) => writeFileSync(`${input}/${name}`, bytes),
  };
}
test("stable IMA articles enter once; metadata and rename reuse body version without model dispatch", async () => {
  const f = fixture();
  f.write("a.md", note());
  await f.inbox.scan();
  expect(f.store.versions()).toHaveLength(0);
  expect(f.inbox.view().scan.waiting_stable).toBe(1);
  f.advance();
  await f.inbox.scan();
  const first = f.store.listInbox()[0];
  expect(first?.state).toBe("captured");
  if (!first?.version_id) throw new Error("fixture_missing_version");
  expect(f.store.versions()).toHaveLength(1);
  expect(
    f.store
      .jobs(first.version_id)
      .filter((j) => j.state === "succeeded")
      .map((j) => j.stage),
  ).toEqual(["snapshot"]);
  const before = f.store.events().length;
  await f.inbox.scan();
  expect(f.inbox.view().scan.unchanged).toBe(1);
  await f.inbox.scan();
  expect(f.store.events().length).toBeLessThanOrEqual(before + 1);
  f.write("a.md", note("article1", undefined, "2026-09-08T01:30:00.000Z"));
  renameSync(`${f.input}/a.md`, `${f.input}/renamed.md`);
  await f.inbox.scan();
  f.advance();
  await f.inbox.scan();
  expect(f.store.listInbox()[0]?.version_id).toBe(first?.version_id);
  expect(f.store.versions()).toHaveLength(1);
  expect(f.inbox.source(first.entry_id).source_text).toContain("真正的正文");
  f.write("renamed.md", note("article1", "第二个正文版本。"));
  await f.inbox.scan();
  f.advance();
  await f.inbox.scan();
  expect(f.store.versions()).toHaveLength(2);
  expect(f.store.listInbox()[0]?.canonical_id).toBe(first?.canonical_id);
  expect(f.store.listInbox()[0]?.version_id).not.toBe(first?.version_id);
  expect(readFileSync(`${f.input}/renamed.md`, "utf8")).toBe(note("article1", "第二个正文版本。"));
  expect(f.store.events().filter((e) => e.payload.decision === "external_call_sent")).toHaveLength(
    0,
  );
});
test("missing body is a durable inbox result and malformed sources are bounded failures", async () => {
  const f = fixture();
  f.write("empty.md", note("empty", "![image](attachments/x.png)"));
  f.write("broken.md", "not IMA markdown");
  await f.inbox.scan();
  f.advance();
  await f.inbox.scan();
  expect(f.store.listInbox()[0]?.state).toBe("missing_body");
  expect(f.store.listInbox()[0]?.version_id).toBeNull();
  expect(f.store.versions()).toHaveLength(0);
  expect(f.inbox.view().scan.issues).toContainEqual({
    filename: "broken.md",
    error_class: "ima_invalid_frontmatter",
  });
  expect(() => f.inbox.source(f.store.listInbox()[0]?.entry_id ?? "")).toThrow(
    "source_unavailable",
  );
});
test("offline input does not prevent reading committed snapshots; symlinks are never imported", async () => {
  const f = fixture();
  f.write("good.md", note());
  await f.inbox.scan();
  f.advance();
  await f.inbox.scan();
  const entry = f.store.listInbox()[0];
  if (!entry) throw new Error("fixture_missing_entry");
  renameSync(f.input, `${f.root}/unmounted`);
  await f.inbox.scan();
  expect(f.inbox.view().scan.error_class).toBe("ima_source_unavailable");
  expect(f.inbox.source(entry.entry_id).source_text).toContain("真正的正文");
  renameSync(`${f.root}/unmounted`, f.input);
  writeFileSync(`${f.root}/outside.md`, note("outside"));
  symlinkSync(`${f.root}/outside.md`, `${f.input}/link.md`);
  await f.inbox.scan();
  f.advance();
  await f.inbox.scan();
  expect(f.store.versions()).toHaveLength(1);
  expect(f.inbox.view().scan.issues).toContainEqual({
    filename: "link.md",
    error_class: "ima_unsafe_path",
  });
});
test("capture cutoff excludes history, scans do not overlap, and stopping disables future scans", async () => {
  const f = fixture();
  f.write("old.md", note("old", undefined, "2026-09-07T01:00:00.000Z"));
  f.write("new.md", note());
  const a = f.inbox.scan(),
    b = f.inbox.scan();
  expect(a).toBe(b);
  await a;
  f.advance();
  await f.inbox.scan();
  expect(f.inbox.view().scan.excluded).toBe(1);
  expect(f.store.versions()).toHaveLength(1);
  await f.inbox.stop();
  await expect(f.inbox.scan()).rejects.toThrow("inbox_stopped");
});

test("metadata image failures remain visible while the body version is reused", async () => {
  const f = fixture();
  f.write("a.md", note());
  await f.inbox.scan();
  f.advance();
  await f.inbox.scan();
  const first = f.store.listInbox()[0];
  if (!first) throw new Error("fixture_missing_entry");
  f.write("a.md", note().replace("source: ima", "source: ima\nimages_failed: 1"));
  await f.inbox.scan();
  f.advance();
  await f.inbox.scan();
  expect(f.store.versions()).toHaveLength(1);
  expect(f.store.listInbox()[0]?.version_id).toBe(first.version_id);
  expect(f.store.listInbox()[0]?.observed_source_completeness).toBe("partial");
  expect(f.inbox.source(first.entry_id).source_completeness).toBe("partial");
});

test("conflicting files with the same media identity never choose a body arbitrarily", async () => {
  const f = fixture();
  f.write("a.md", note());
  f.write("b.md", note("article1", "different body"));
  await f.inbox.scan();
  f.advance();
  await f.inbox.scan();
  expect(f.store.versions()).toHaveLength(0);
  expect(f.inbox.view().scan.issues.map((issue) => issue.error_class)).toEqual([
    "ima_identity_conflict",
    "ima_identity_conflict",
  ]);
});

test("persistent failed sources cannot starve a later valid article behind the import cap", async () => {
  const f = fixture();
  for (let i = 0; i < 20; i++) f.write(`bad${i}.md`, note(`bad${i}`));
  f.write("good.md", note("good", undefined, "2026-09-08T00:30:00.000Z"));
  const ingest = f.store.ingest.bind(f.store);
  f.store.ingest = async (input) => {
    if (input.locator.includes("/bad")) throw new Error("locator_conflict");
    return ingest(input);
  };
  await f.inbox.scan();
  f.advance();
  await f.inbox.scan();
  expect(f.store.versions()).toHaveLength(0);
  await f.inbox.scan();
  expect(f.store.versions()).toHaveLength(1);
  expect(f.store.listInbox().filter((item) => item.state === "captured")).toHaveLength(1);
});

test("a new conflict blocks the current inbox row and a renamed alias remains owned", async () => {
  const f = fixture();
  f.write("a.md", note());
  await f.inbox.scan();
  f.advance();
  await f.inbox.scan();
  renameSync(`${f.input}/a.md`, `${f.input}/b.md`);
  await f.inbox.scan();
  f.advance();
  await f.inbox.scan();
  f.write("b.md", note("other"));
  await f.inbox.scan();
  f.advance();
  await f.inbox.scan();
  expect(f.store.versions()).toHaveLength(1);
  expect(f.inbox.view().scan.issues).toContainEqual({
    filename: "b.md",
    error_class: "locator_conflict",
  });
  f.write("b.md", note());
  f.write("conflict.md", note("article1", "conflicting new body"));
  await f.inbox.scan();
  f.advance();
  await f.inbox.scan();
  expect(f.store.listInbox().filter((item) => item.state === "captured")).toHaveLength(0);
  expect(f.store.listInbox().some((item) => item.error_class === "ima_identity_conflict")).toBe(
    true,
  );
});

test("missing original is reported while the frozen snapshot remains readable", async () => {
  const f = fixture();
  f.write("a.md", note());
  await f.inbox.scan();
  f.advance();
  await f.inbox.scan();
  const entry = f.store.listInbox()[0];
  if (!entry) throw new Error("fixture_missing_entry");
  rmSync(`${f.input}/a.md`);
  await f.inbox.scan();
  expect(f.inbox.view().scan.issues).toContainEqual({
    filename: "a.md",
    error_class: "ima_source_missing",
  });
  expect(f.inbox.source(entry.entry_id).source_text).toContain("真正的正文");
});
