import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { validateWikiFrontmatter } from "../../../src/wiki/layout.ts";
import { runWikiLint } from "../../../src/wiki/lint/run.ts";
import { temporaryDirectory } from "../../fixtures/temporary-directory.ts";
import { sourceId } from "../../fixtures/wiki-source-pack.ts";
import { fixturePack, generatedVault } from "../../fixtures/wiki-vault.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const vault = () => {
  const root = temporaryDirectory("brain-wiki-lint-run-");
  roots.push(root);
  return root;
};
const read = (root: string, rel: string) => readFileSync(path.join(root, rel), "utf8");
/** Operator output files live outside the vault. */
const outDir = () => {
  const dir = temporaryDirectory("brain-wiki-lint-out-");
  roots.push(dir);
  return dir;
};
const logLines = (root: string) =>
  read(root, "wiki/log.md")
    .split("\n")
    .filter((l) => l.startsWith("- "));
const body = (markdown: string) => markdown.slice(markdown.indexOf("\n---\n", 4) + 5);
const NOW = "2026-09-26T03:00:00.000Z";
const later = (n: number, company: number, day: number) => ({
  n,
  company,
  text: `Later filing ${n}. The company discontinued the AI assistant.`,
  available_at: `2026-09-${String(day).padStart(2, "0")}T00:00:00.000Z`,
});

test("a full run writes the report, touches only last_lint_at, exports pairs and logs; rerun changes nothing", async () => {
  const root = vault();
  await generatedVault(root, 2);
  const pack = fixturePack(2, [later(11, 1, 22)]);
  const before = Object.fromEntries(
    readdirSync(path.join(root, "wiki/entities")).map((f) => [f, read(root, `wiki/entities/${f}`)]),
  );
  const pairsOut = path.join(outDir(), "pairs.json");
  const result = await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    pairsOut,
    maxNewSources: 5,
  });
  expect(result.report).toBe("wiki/queries/lint-2026-09-26.md");
  expect(result.findings).toEqual({ stale_page: 1 });
  expect(result.pairs).toBe(3);
  expect(result.suggestions).toBe(0);
  expect(result.linted_pages).toBe(3);
  const report = read(root, result.report);
  expect(validateWikiFrontmatter("queries", report).ok).toBe(true);
  expect(report).toContain("`stale_page`");
  const pairsDoc = JSON.parse(readFileSync(pairsOut, "utf8"));
  expect(pairsDoc.schema_name).toBe("brain-wiki-wl-pairs");
  expect(pairsDoc.pairs).toHaveLength(3);
  // Pages: body bytes identical, only last_lint_at changed.
  for (const [file, content] of Object.entries(before)) {
    const after = read(root, `wiki/entities/${file}`);
    expect(body(after)).toBe(body(content));
    expect(after).toContain(`last_lint_at: "${NOW}"`);
    expect(content).toContain("last_lint_at: null");
    expect(validateWikiFrontmatter("entities", after).ok).toBe(true);
  }
  const lines = logLines(root);
  expect(lines.filter((l) => l.includes(" lint wiki/entities/"))).toHaveLength(2);
  expect(lines.filter((l) => l.includes(" lint wiki/themes/"))).toHaveLength(1);
  expect(
    lines.filter((l) => l.includes(" lint-report wiki/queries/lint-2026-09-26.md")),
  ).toHaveLength(1);

  const snapshot = Object.fromEntries(
    ["wiki/log.md", result.report, ...Object.keys(before).map((f) => `wiki/entities/${f}`)].map(
      (f) => [f, read(root, f)],
    ),
  );
  const again = await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    pairsOut,
    maxNewSources: 5,
  });
  expect(again.pairs).toBe(3);
  for (const [file, content] of Object.entries(snapshot)) expect(read(root, file)).toBe(content);
});

test("answers turn into suggestions in the report and the queue; earlier review marks feed the stats", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1, [later(11, 1, 22)]);
  const pairsOut = path.join(outDir(), "pairs.json");
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => "2026-08-26T03:00:00.000Z",
    today: "2026-08-26",
    pairsOut,
    maxNewSources: 5,
  });
  const pairs = JSON.parse(readFileSync(pairsOut, "utf8")).pairs as { pair_id: string }[];
  const answers = {
    schema_name: "alpha-wiki-wl-answers",
    schema_version: "1.0",
    generated_at: "2026-08-27T00:00:00.000Z",
    pairs_hash: "a".repeat(64),
    question_version: "wl/1.0",
    answers: pairs.map((p, i) => ({
      pair_id: p.pair_id,
      selected: i === 0 ? "contradicts" : "consistent",
      confidence: 0.9,
      distribution: { contradicts: i === 0 ? 0.9 : 0.05, consistent: i === 0 ? 0.1 : 0.95 },
      abstained: false,
      backend_model: "jev-1.13.0",
      cost_micros: 100,
    })),
  };
  const answersPath = path.join(root, "answers.json");
  writeFileSync(answersPath, JSON.stringify(answers));
  const queueOut = path.join(outDir(), "queue.json");
  const first = await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => "2026-08-27T03:00:00.000Z",
    today: "2026-08-27",
    pairsOut,
    wlAnswers: answersPath,
    queueOut,
    maxNewSources: 5,
  });
  expect(first.suggestions).toBe(1);
  const report = read(root, "wiki/queries/lint-2026-08-27.md");
  expect(report).toContain("相矛盾");
  expect(report).toMatch(/- \[ \] 接受 `[0-9a-f]{12}`/);
  const queue = JSON.parse(readFileSync(queueOut, "utf8"));
  expect(queue.schema_name).toBe("brain-wiki-revision-queue");
  expect(queue.suggestions).toHaveLength(1);
  expect(queue.suggestions[0].dispute_scope).toBe("wiki/entities/synthetic-company-1.md");
  expect(read(root, "wiki/entities/synthetic-company-1.md")).not.toContain("相矛盾");

  // The owner accepts the suggestion; the next report carries the acceptance rate.
  writeFileSync(
    path.join(root, "wiki/queries/lint-2026-08-27.md"),
    report.replace("- [ ] 接受", "- [x] 接受"),
  );
  const next = await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    pairsOut,
    maxNewSources: 5,
  });
  expect(next.acceptance).toEqual({
    accepted: 1,
    false_positive: 0,
    pending: 0,
    conflicting: 0,
    acceptance_rate: 1,
    false_positive_rate: 0,
  });
  expect(read(root, "wiki/queries/lint-2026-09-26.md")).toContain("接受率 100%");
  expect(existsSync(path.join(root, "wiki/queries/lint-2026-08-27.md"))).toBe(true);
});

test("dry run writes nothing and reports the plan; broken vaults fail by code", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1, [later(11, 1, 22)]);
  const snapshot = read(root, "wiki/log.md");
  const result = await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    dryRun: true,
    maxNewSources: 5,
  });
  expect(result.dry_run).toBe(true);
  expect(result.pairs).toBe(3);
  expect(existsSync(path.join(root, "wiki/queries/lint-2026-09-26.md"))).toBe(false);
  expect(read(root, "wiki/log.md")).toBe(snapshot);
  expect(read(root, "wiki/entities/synthetic-company-1.md")).toContain("last_lint_at: null");
  await expect(
    runWikiLint({
      vaultRoot: path.join(root, "nope"),
      pack,
      now: () => NOW,
      today: "2026-09-26",
      maxNewSources: 5,
    }),
  ).rejects.toThrow(/invalid_vault_root/);
  void sourceId;
});

test("same-day rerun preserves owner review marks and keeps suggestions when answers are omitted", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1, [later(11, 1, 22)]);
  const pairsOut = path.join(outDir(), "pairs.json");
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    pairsOut,
    maxNewSources: 5,
  });
  const pairs = JSON.parse(readFileSync(pairsOut, "utf8")).pairs as { pair_id: string }[];
  const answersPath = path.join(root, "answers.json");
  writeFileSync(
    answersPath,
    JSON.stringify({
      schema_name: "alpha-wiki-wl-answers",
      schema_version: "1.0",
      generated_at: NOW,
      pairs_hash: "a".repeat(64),
      question_version: "wl/1.0",
      answers: pairs.map((p) => ({
        pair_id: p.pair_id,
        selected: "superseded",
        confidence: 0.8,
        distribution: { superseded: 0.8, consistent: 0.2 },
        abstained: false,
        backend_model: "jev-1.13.0",
        cost_micros: 10,
      })),
    }),
  );
  const withAnswers = await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    wlAnswers: answersPath,
    maxNewSources: 5,
  });
  expect(withAnswers.suggestions).toBe(3);
  const reportPath = path.join(root, "wiki/queries/lint-2026-09-26.md");
  const keys = [
    ...read(root, "wiki/queries/lint-2026-09-26.md").matchAll(/- \[ \] 接受 `([0-9a-f]{12})`/g),
  ].map((m) => m[1]);
  expect(keys).toHaveLength(3);
  // The owner accepts the first and marks the second as a false positive.
  writeFileSync(
    reportPath,
    read(root, "wiki/queries/lint-2026-09-26.md")
      .replace(`- [ ] 接受 \`${keys[0]}\``, `- [x] 接受 \`${keys[0]}\``)
      .replace(`- [ ] 误报 \`${keys[1]}\``, `- [x] 误报 \`${keys[1]}\``),
  );
  // Rerun with answers: marks survive.
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    wlAnswers: answersPath,
    maxNewSources: 5,
  });
  let report = read(root, "wiki/queries/lint-2026-09-26.md");
  expect(report).toContain(`- [x] 接受 \`${keys[0]}\``);
  expect(report).toContain(`- [x] 误报 \`${keys[1]}\``);
  expect(report).toContain(`- [ ] 接受 \`${keys[2]}\``);
  // Rerun without answers: the suggestion section (and its marks) is kept, not blanked.
  const result = await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    maxNewSources: 5,
  });
  report = read(root, "wiki/queries/lint-2026-09-26.md");
  expect(report).toContain(`- [x] 接受 \`${keys[0]}\``);
  expect(report).toContain(`- [ ] 接受 \`${keys[2]}\``);
  expect(result.acceptance).toMatchObject({ accepted: 1, false_positive: 1, pending: 1 });
});

test("pages saved with CRLF get their last_lint_at updated with their line endings and body intact", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1);
  const page = path.join(root, "wiki/entities/synthetic-company-1.md");
  const crlf = readFileSync(page, "utf8").replace(/\n/g, "\r\n");
  writeFileSync(page, crlf);
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    maxNewSources: 5,
  });
  const after = readFileSync(page, "utf8");
  expect(after).toContain(`last_lint_at: "${NOW}"\r\n`);
  expect(after).not.toMatch(/[^\r]\n/);
  expect(body(after.replace(/\r\n/g, "\n"))).toBe(body(crlf.replace(/\r\n/g, "\n")));
});

test("never overwrites a non-lint page or a report edited after it was read at today's report path", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1);
  const reportPath = path.join(root, "wiki/queries/lint-2026-09-26.md");
  const owner =
    '---\npage_id: "my-notes"\nsources: []\nconfidence: "low"\ngenerated_by: "owner"\ngenerated_at: "2026-09-25T00:00:00.000Z"\nlast_lint_at: null\n---\n\n# 我的笔记\n';
  writeFileSync(reportPath, owner);
  await expect(
    runWikiLint({ vaultRoot: root, pack, now: () => NOW, today: "2026-09-26", maxNewSources: 5 }),
  ).rejects.toThrow(/wiki_write_conflict/);
  expect(read(root, "wiki/queries/lint-2026-09-26.md")).toBe(owner);
  rmSync(reportPath);
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    maxNewSources: 5,
  });
  // A report whose frontmatter got damaged is not ours to replace either.
  const damaged = read(root, "wiki/queries/lint-2026-09-26.md").replace(/^confidence: .*\n/m, "");
  writeFileSync(reportPath, damaged);
  await expect(
    runWikiLint({
      vaultRoot: root,
      pack,
      now: () => "2026-09-26T04:00:00.000Z",
      today: "2026-09-26",
      maxNewSources: 5,
    }),
  ).rejects.toThrow(/wiki_write_conflict/);
  expect(read(root, "wiki/queries/lint-2026-09-26.md")).toBe(damaged);
});

test("a CRLF report keeps its suggestions and marks on a same-day rerun without answers", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1, [later(11, 1, 22)]);
  const pairsOut = path.join(outDir(), "pairs.json");
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    pairsOut,
    maxNewSources: 5,
  });
  const pairs = JSON.parse(readFileSync(pairsOut, "utf8")).pairs as { pair_id: string }[];
  const answersPath = path.join(root, "answers.json");
  writeFileSync(
    answersPath,
    JSON.stringify({
      schema_name: "alpha-wiki-wl-answers",
      schema_version: "1.0",
      generated_at: NOW,
      pairs_hash: "a".repeat(64),
      question_version: "wl/1.0",
      answers: pairs.map((p) => ({
        pair_id: p.pair_id,
        selected: "contradicts",
        confidence: 0.9,
        distribution: { contradicts: 0.9, consistent: 0.1 },
        abstained: false,
        backend_model: "jev-1.13.0",
        cost_micros: 10,
      })),
    }),
  );
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    wlAnswers: answersPath,
    maxNewSources: 5,
  });
  const reportPath = path.join(root, "wiki/queries/lint-2026-09-26.md");
  const key = /- \[ \] 接受 `([0-9a-f]{12})`/.exec(
    read(root, "wiki/queries/lint-2026-09-26.md"),
  )?.[1];
  writeFileSync(
    reportPath,
    read(root, "wiki/queries/lint-2026-09-26.md")
      .replace(`- [ ] 接受 \`${key}\``, `- [x] 接受 \`${key}\``)
      .replace(/\n/g, "\r\n"),
  );
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    maxNewSources: 5,
  });
  const report = read(root, "wiki/queries/lint-2026-09-26.md");
  expect(report).toContain(`- [x] 接受 \`${key}\``);
  expect(report).not.toContain("本期无修订建议");
});

test("citation locations stay identifiable in the report", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1);
  const page = path.join(root, "wiki/entities/synthetic-company-1.md");
  writeFileSync(page, readFileSync(page, "utf8").replace(/#(\d+)-(\d+)\]/, "#900000-900010]"));
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    maxNewSources: 5,
  });
  const report = read(root, "wiki/queries/lint-2026-09-26.md");
  expect(report).toContain("`citation_unresolved`");
  expect(report).toContain(`source:${sourceId(1)}@1#900000-900010`);
  expect(report).not.toMatch(/\^\[source:/);
});

test("reviewed suggestions that vanish from a rerun are archived in the report, not deleted", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1, [later(11, 1, 22)]);
  const pairsOut = path.join(outDir(), "pairs.json");
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    pairsOut,
    maxNewSources: 5,
  });
  const pairs = JSON.parse(readFileSync(pairsOut, "utf8")).pairs as { pair_id: string }[];
  const answersFor = (ids: string[]) => ({
    schema_name: "alpha-wiki-wl-answers",
    schema_version: "1.0",
    generated_at: NOW,
    pairs_hash: "a".repeat(64),
    question_version: "wl/1.0",
    answers: ids.map((id) => ({
      pair_id: id,
      selected: "contradicts",
      confidence: 0.9,
      distribution: { contradicts: 0.9, consistent: 0.1 },
      abstained: false,
      backend_model: "jev-1.13.0",
      cost_micros: 10,
    })),
  });
  const answersPath = path.join(root, "answers.json");
  writeFileSync(answersPath, JSON.stringify(answersFor(pairs.map((p) => p.pair_id))));
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    wlAnswers: answersPath,
    maxNewSources: 5,
  });
  const reportPath = path.join(root, "wiki/queries/lint-2026-09-26.md");
  const keys = [
    ...read(root, "wiki/queries/lint-2026-09-26.md").matchAll(/- \[ \] 接受 `([0-9a-f]{12})`/g),
  ].map((m) => m[1]);
  writeFileSync(
    reportPath,
    read(root, "wiki/queries/lint-2026-09-26.md").replace(
      `- [ ] 误报 \`${keys[0]}\``,
      `- [x] 误报 \`${keys[0]}\``,
    ),
  );
  // A partial answer file drops the first pair from the fresh results.
  writeFileSync(answersPath, JSON.stringify(answersFor(pairs.slice(1).map((p) => p.pair_id))));
  const result = await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    wlAnswers: answersPath,
    maxNewSources: 5,
  });
  const report = read(root, "wiki/queries/lint-2026-09-26.md");
  expect(result.suggestions).toBe(2);
  expect(report).toContain(`- [x] 误报 \`${keys[0]}\``);
  expect(report).toContain("既往已复核");
  expect(result.acceptance).toMatchObject({ false_positive: 1 });
});

test("operator outputs must live outside the vault; a collision is refused before anything is written", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1, [later(11, 1, 22)]);
  const page = "wiki/entities/synthetic-company-1.md";
  const before = read(root, page);
  const log = read(root, "wiki/log.md");
  for (const target of [
    path.join(root, page),
    path.join(root, "wiki", "pairs.json"),
    path.join(root, "pairs.json"),
  ]) {
    await expect(
      runWikiLint({
        vaultRoot: root,
        pack,
        now: () => NOW,
        today: "2026-09-26",
        pairsOut: target,
        maxNewSources: 5,
      }),
    ).rejects.toThrow(/invalid_output_path/);
    await expect(
      runWikiLint({
        vaultRoot: root,
        pack,
        now: () => NOW,
        today: "2026-09-26",
        queueOut: target,
        wlAnswers: path.join(root, "nope.json"),
        maxNewSources: 5,
      }),
    ).rejects.toThrow(/invalid_output_path/);
  }
  expect(read(root, page)).toBe(before);
  expect(read(root, "wiki/log.md")).toBe(log);
  expect(existsSync(path.join(root, "wiki/queries/lint-2026-09-26.md"))).toBe(false);
});

test("a block-scalar last_lint_at is left alone instead of being corrupted", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1);
  const page = path.join(root, "wiki/entities/synthetic-company-1.md");
  const folded = readFileSync(page, "utf8").replace(
    "last_lint_at: null\n",
    "last_lint_at: >-\n  2026-09-01T00:00:00.000Z\n",
  );
  writeFileSync(page, folded);
  expect(validateWikiFrontmatter("entities", folded).ok).toBe(true);
  const result = await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    maxNewSources: 5,
  });
  expect(readFileSync(page, "utf8")).toBe(folded);
  expect(result.last_lint_skipped).toBe(1);
  expect(validateWikiFrontmatter("entities", readFileSync(page, "utf8")).ok).toBe(true);
});

test("links to an existing lint report are not broken links", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1);
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => "2026-08-26T03:00:00.000Z",
    today: "2026-08-26",
    maxNewSources: 5,
  });
  const page = path.join(root, "wiki/entities/synthetic-company-1.md");
  writeFileSync(page, `${readFileSync(page, "utf8")}\n见 [[queries/lint-2026-08-26]]。\n`);
  const result = await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    maxNewSources: 5,
  });
  expect(result.findings).toEqual({});
});

test("a vault directory whose name starts with two dots is still inside the vault", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1);
  const { mkdirSync } = await import("node:fs");
  mkdirSync(path.join(root, "..cache"));
  await expect(
    runWikiLint({
      vaultRoot: root,
      pack,
      now: () => NOW,
      today: "2026-09-26",
      pairsOut: path.join(root, "..cache", "pairs.json"),
      maxNewSources: 5,
    }),
  ).rejects.toThrow(/invalid_output_path/);
  expect(existsSync(path.join(root, "..cache", "pairs.json"))).toBe(false);
});

test("a broken log destination is detected before anything is written", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1);
  const page = path.join(root, "wiki/entities/synthetic-company-1.md");
  const before = readFileSync(page, "utf8");
  rmSync(path.join(root, "wiki/log.md"));
  const { mkdirSync } = await import("node:fs");
  mkdirSync(path.join(root, "wiki/log.md"));
  await expect(
    runWikiLint({ vaultRoot: root, pack, now: () => NOW, today: "2026-09-26", maxNewSources: 5 }),
  ).rejects.toThrow(/wiki_write_conflict/);
  expect(readFileSync(page, "utf8")).toBe(before);
  expect(existsSync(path.join(root, "wiki/queries/lint-2026-09-26.md"))).toBe(false);
});

test("a non-writable log is detected before anything is written, and writes are logged as they happen", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1);
  const page = path.join(root, "wiki/entities/synthetic-company-1.md");
  const before = readFileSync(page, "utf8");
  const { chmodSync } = await import("node:fs");
  chmodSync(path.join(root, "wiki/log.md"), 0o444);
  try {
    await expect(
      runWikiLint({ vaultRoot: root, pack, now: () => NOW, today: "2026-09-26", maxNewSources: 5 }),
    ).rejects.toThrow(/wiki_write_conflict/);
    expect(readFileSync(page, "utf8")).toBe(before);
    expect(existsSync(path.join(root, "wiki/queries/lint-2026-09-26.md"))).toBe(false);
  } finally {
    chmodSync(path.join(root, "wiki/log.md"), 0o644);
  }
});

test("same-day rerun without answers keeps suggestion text literally and its provenance and count", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1, [later(11, 1, 22)]);
  const pairsOut = path.join(outDir(), "pairs.json");
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    pairsOut,
    maxNewSources: 5,
  });
  const pairs = JSON.parse(readFileSync(pairsOut, "utf8")).pairs as { pair_id: string }[];
  const answersPath = path.join(root, "answers.json");
  writeFileSync(
    answersPath,
    JSON.stringify({
      schema_name: "alpha-wiki-wl-answers",
      schema_version: "1.0",
      generated_at: NOW,
      pairs_hash: "a".repeat(64),
      question_version: "wl/1.0",
      answers: pairs.map((p) => ({
        pair_id: p.pair_id,
        selected: "contradicts",
        confidence: 0.9,
        distribution: { contradicts: 0.9, consistent: 0.1 },
        abstained: false,
        backend_model: "jev-1.13.0",
        cost_micros: 10,
      })),
    }),
  );
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    wlAnswers: answersPath,
    maxNewSources: 5,
  });
  const reportPath = path.join(root, "wiki/queries/lint-2026-09-26.md");
  const withAnswers = read(root, "wiki/queries/lint-2026-09-26.md");
  const fmBefore = validateWikiFrontmatter("queries", withAnswers);
  expect(fmBefore.ok && (fmBefore.frontmatter.sources as string[]).length).toBeGreaterThan(0);
  // The owner annotates a suggestion with text that looks like replacement tokens.
  writeFileSync(
    reportPath,
    withAnswers.replace("### 1. ", () => "### 1. 备注 Formula $$x$$ 与 $& 与 $1 · "),
  );
  const result = await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    maxNewSources: 5,
  });
  const report = read(root, "wiki/queries/lint-2026-09-26.md");
  expect(report).toContain("备注 Formula $$x$$ 与 $& 与 $1 ·");
  const fmAfter = validateWikiFrontmatter("queries", report);
  expect(fmAfter.ok && fmAfter.frontmatter.sources).toEqual(
    fmBefore.ok && fmBefore.frontmatter.sources,
  );
  expect(report).toContain("修订建议：3");
  expect(result.suggestions_retained).toBe(3);
});

test("archived reviewed suggestions keep their source provenance when answers change", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1, [later(11, 1, 22)]);
  const pairsOut = path.join(outDir(), "pairs.json");
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    pairsOut,
    maxNewSources: 5,
  });
  const pairs = JSON.parse(readFileSync(pairsOut, "utf8")).pairs as { pair_id: string }[];
  const answersFor = (ids: string[]) => ({
    schema_name: "alpha-wiki-wl-answers",
    schema_version: "1.0",
    generated_at: NOW,
    pairs_hash: "a".repeat(64),
    question_version: "wl/1.0",
    answers: ids.map((id) => ({
      pair_id: id,
      selected: "contradicts",
      confidence: 0.9,
      distribution: { contradicts: 0.9, consistent: 0.1 },
      abstained: false,
      backend_model: "jev-1.13.0",
      cost_micros: 10,
    })),
  });
  const answersPath = path.join(root, "answers.json");
  writeFileSync(answersPath, JSON.stringify(answersFor(pairs.map((p) => p.pair_id))));
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    wlAnswers: answersPath,
    maxNewSources: 5,
  });
  const reportPath = path.join(root, "wiki/queries/lint-2026-09-26.md");
  const first = read(root, "wiki/queries/lint-2026-09-26.md");
  const fmFirst = validateWikiFrontmatter("queries", first);
  const key = /- \[ \] 接受 `([0-9a-f]{12})`/.exec(first)?.[1];
  writeFileSync(
    reportPath,
    first.replace(`- [ ] 接受 \`${key}\``, () => `- [x] 接受 \`${key}\``),
  );
  // An empty answers file: nothing fresh, but the reviewed suggestion is archived with its sources.
  writeFileSync(answersPath, JSON.stringify(answersFor([])));
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    wlAnswers: answersPath,
    maxNewSources: 5,
  });
  const report = read(root, "wiki/queries/lint-2026-09-26.md");
  expect(report).toContain(`- [x] 接受 \`${key}\``);
  const fm = validateWikiFrontmatter("queries", report);
  expect(fm.ok && fm.frontmatter.sources).toEqual(fmFirst.ok && fmFirst.frontmatter.sources);
});

test("the runner refuses the same file for two outputs or for an output and the answers input", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1);
  const out = outDir();
  const same = path.join(out, "same.json");
  writeFileSync(
    same,
    JSON.stringify({
      schema_name: "alpha-wiki-wl-answers",
      schema_version: "1.0",
      generated_at: NOW,
      pairs_hash: "a".repeat(64),
      question_version: "wl/1.0",
      answers: [],
    }),
  );
  await expect(
    runWikiLint({
      vaultRoot: root,
      pack,
      now: () => NOW,
      today: "2026-09-26",
      pairsOut: same,
      queueOut: same,
      wlAnswers: same,
      maxNewSources: 5,
    }),
  ).rejects.toThrow(/invalid_output_path/);
  await expect(
    runWikiLint({
      vaultRoot: root,
      pack,
      now: () => NOW,
      today: "2026-09-26",
      queueOut: same,
      wlAnswers: same,
      maxNewSources: 5,
    }),
  ).rejects.toThrow(/invalid_output_path/);
  expect(readFileSync(same, "utf8")).toContain("alpha-wiki-wl-answers");
});

test("a review mark is not carried onto a suggestion whose verdict changed; the reviewed one is archived", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1, [later(11, 1, 22)]);
  const pairsOut = path.join(outDir(), "pairs.json");
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    pairsOut,
    maxNewSources: 5,
  });
  const pairs = JSON.parse(readFileSync(pairsOut, "utf8")).pairs as { pair_id: string }[];
  const answersFor = (verdict: string) => ({
    schema_name: "alpha-wiki-wl-answers",
    schema_version: "1.0",
    generated_at: NOW,
    pairs_hash: "a".repeat(64),
    question_version: "wl/1.0",
    answers: pairs.map((p) => ({
      pair_id: p.pair_id,
      selected: verdict,
      confidence: 0.9,
      distribution: { [verdict]: 0.9, consistent: 0.1 },
      abstained: false,
      backend_model: "jev-1.13.0",
      cost_micros: 10,
    })),
  });
  const answersPath = path.join(root, "answers.json");
  writeFileSync(answersPath, JSON.stringify(answersFor("contradicts")));
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    wlAnswers: answersPath,
    maxNewSources: 5,
  });
  const reportPath = path.join(root, "wiki/queries/lint-2026-09-26.md");
  const first = read(root, "wiki/queries/lint-2026-09-26.md");
  const key = /- \[ \] 接受 `([0-9a-f]{12})`/.exec(first)?.[1];
  writeFileSync(
    reportPath,
    first.replace(`- [ ] 接受 \`${key}\``, () => `- [x] 接受 \`${key}\``),
  );
  // The judge now says "superseded" for the same pairs: the owner's acceptance applied to "contradicts".
  writeFileSync(answersPath, JSON.stringify(answersFor("superseded")));
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    wlAnswers: answersPath,
    maxNewSources: 5,
  });
  const report = read(root, "wiki/queries/lint-2026-09-26.md");
  const fresh = report.slice(0, report.indexOf("既往已复核"));
  expect(fresh).toContain(`- [ ] 接受 \`${key}\``);
  expect(fresh).not.toContain(`- [x] 接受 \`${key}\``);
  const archive = report.slice(report.indexOf("既往已复核"));
  expect(archive).toContain(`- [x] 接受 \`${key}\``);
  expect(archive).toContain("相矛盾");
});

test("three runs: a mark on an archived verdict never leaks onto the current unreviewed suggestion", async () => {
  const root = vault();
  await generatedVault(root, 1);
  const pack = fixturePack(1, [later(11, 1, 22)]);
  const pairsOut = path.join(outDir(), "pairs.json");
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    pairsOut,
    maxNewSources: 5,
  });
  const pairs = JSON.parse(readFileSync(pairsOut, "utf8")).pairs as { pair_id: string }[];
  const answersFor = (verdict: string) => ({
    schema_name: "alpha-wiki-wl-answers",
    schema_version: "1.0",
    generated_at: NOW,
    pairs_hash: "a".repeat(64),
    question_version: "wl/1.0",
    answers: pairs.map((p) => ({
      pair_id: p.pair_id,
      selected: verdict,
      confidence: 0.9,
      distribution: { [verdict]: 0.9, consistent: 0.1 },
      abstained: false,
      backend_model: "jev-1.13.0",
      cost_micros: 10,
    })),
  });
  const answersPath = path.join(root, "answers.json");
  const reportPath = path.join(root, "wiki/queries/lint-2026-09-26.md");
  // Run 1: contradicts, owner accepts the first suggestion.
  writeFileSync(answersPath, JSON.stringify(answersFor("contradicts")));
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    wlAnswers: answersPath,
    maxNewSources: 5,
  });
  const key = /- \[ \] 接受 `([0-9a-f]{12})`/.exec(
    read(root, "wiki/queries/lint-2026-09-26.md"),
  )?.[1];
  writeFileSync(
    reportPath,
    read(root, "wiki/queries/lint-2026-09-26.md").replace(
      `- [ ] 接受 \`${key}\``,
      () => `- [x] 接受 \`${key}\``,
    ),
  );
  // Run 2: verdict changes to superseded; the accepted one is archived.
  writeFileSync(answersPath, JSON.stringify(answersFor("superseded")));
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    wlAnswers: answersPath,
    maxNewSources: 5,
  });
  // Run 3: no answers; the current (superseded) suggestion must stay unreviewed.
  await runWikiLint({
    vaultRoot: root,
    pack,
    now: () => NOW,
    today: "2026-09-26",
    maxNewSources: 5,
  });
  const report = read(root, "wiki/queries/lint-2026-09-26.md");
  const archiveAt = report.indexOf("既往已复核");
  expect(archiveAt).toBeGreaterThan(0);
  const current = report.slice(0, archiveAt);
  const archive = report.slice(archiveAt);
  expect(current).toContain(`- [ ] 接受 \`${key}\``);
  expect(current).not.toContain(`- [x] 接受 \`${key}\``);
  expect(archive.match(/已复核 · /g)?.length).toBe(1);
  expect(archive).toContain(`- [x] 接受 \`${key}\``);
});
