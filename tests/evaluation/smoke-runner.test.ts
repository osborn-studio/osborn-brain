import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { loadSmokeQuestionSet, runP0SmokeSuite } from "../../src/evaluation/smoke-runner.ts";
import { loadCanonicalFixtureCorpus } from "../../src/fixtures/canonical-fixtures.ts";
import type {
  GbrainAdapter,
  GbrainQueryInput,
  GbrainSearchHit,
  GbrainSyncInput,
} from "../../src/integrations/gbrain-adapter.ts";
import { planDeterministicKeywordQuery } from "../../src/query/query-planner.ts";

const projectRoot = path.resolve(import.meta.dir, "../..");
const corpusRoot = path.join(projectRoot, "fixtures/canonical");
const questionSetPath = path.join(projectRoot, "fixtures/smoke/p0-questions.yaml");
const temporaryRoot = path.join(projectRoot, "runtime/test-tmp");
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

class ScriptedCorpusAdapter implements GbrainAdapter {
  #projectionOffset: number | null = null;
  readonly #hitsByQuestion: ReadonlyMap<string, readonly GbrainSearchHit[]>;

  constructor(hitsByQuestion: ReadonlyMap<string, readonly GbrainSearchHit[]>) {
    this.#hitsByQuestion = hitsByQuestion;
  }

  async sync(input: GbrainSyncInput) {
    this.#projectionOffset = input.manifest.source_event_offset;
    return {
      state: "ok" as const,
      projection_offset: this.#projectionOffset,
      registry_checksum: input.manifest.registry_checksum,
      detail_code: null,
    };
  }

  async query(input: GbrainQueryInput) {
    const hits = (this.#hitsByQuestion.get(input.query) ?? [])
      .slice(0, input.limit)
      .map((hit) => ({ ...hit, source_event_offset: this.#projectionOffset ?? 0 }));
    return {
      state: "ok" as const,
      hits,
      projection_offset: this.#projectionOffset,
      required_event_offset: input.requiredEventOffset,
      detail_code: null,
    };
  }
}

describe("P0 smoke runner", () => {
  it("loads exactly five grounded questions per primary scenario", async () => {
    const questionSet = await loadSmokeQuestionSet({ questionSetPath, corpusRoot });

    expect(questionSet.questions).toHaveLength(20);
    expect(
      Object.fromEntries(
        ["person_meeting", "investment", "project_decision", "verbatim_writing"].map((scenario) => [
          scenario,
          questionSet.questions.filter((question) => question.scenario === scenario).length,
        ]),
      ),
    ).toEqual({
      person_meeting: 5,
      investment: 5,
      project_decision: 5,
      verbatim_writing: 5,
    });
    expect(
      questionSet.questions.every(
        (question) =>
          question.modes.includes("routing") &&
          question.modes.includes("full") &&
          question.must_not_include.length > 0,
      ),
    ).toBe(true);
    expect(
      questionSet.questions.some(
        (question) =>
          question.expected_answer_state === "abstained" && question.expected_files.length === 0,
      ),
    ).toBe(true);
  });

  it("reports top-k, citations, abstention, latency, and failures for both modes", async () => {
    await mkdir(temporaryRoot, { recursive: true });
    const runtime = await mkdtemp(path.join(temporaryRoot, "smoke-runner-"));
    temporaryDirectories.push(runtime);
    const questionSet = await loadSmokeQuestionSet({ questionSetPath, corpusRoot });
    const corpus = await loadCanonicalFixtureCorpus(corpusRoot);
    const noteByPath = new Map(corpus.map((note) => [note.path, note]));
    const hitsByQuestion = new Map<string, readonly GbrainSearchHit[]>();
    for (const question of questionSet.questions) {
      hitsByQuestion.set(
        planDeterministicKeywordQuery(question.question),
        question.expected_files.map((file, index) => {
          const note = noteByPath.get(file);
          if (!note) throw new Error(`Missing scripted fixture: ${file}`);
          return {
            canonical_id: note.frontmatter.canonical_id as GbrainSearchHit["canonical_id"],
            path: note.path,
            title: note.frontmatter.title,
            excerpt: note.body.trim(),
            score: 1 - index * 0.01,
            source_event_offset: 0,
          };
        }),
      );
    }

    const report = await runP0SmokeSuite({
      adapter: new ScriptedCorpusAdapter(hitsByQuestion),
      corpusRoot,
      questionSetPath,
      markdownRoot: path.join(runtime, "markdown"),
      contentCommit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      projectionBuiltAt: "2026-07-18T13:00:00.000Z",
    });

    expect(report.summary).toMatchObject({
      question_count: 20,
      mode_run_count: 40,
      passed: 40,
      failed: 0,
      abstained: 1,
    });
    expect(report.runs.every((run) => run.latency_ms >= 0)).toBe(true);
    expect(report.runs.every((run) => Array.isArray(run.top_k))).toBe(true);
    expect(report.runs.every((run) => Array.isArray(run.citations))).toBe(true);
    expect(report.runs.every((run) => Array.isArray(run.failures))).toBe(true);
    expect(report.runs.some((run) => run.mode === "routing")).toBe(true);
    expect(report.runs.some((run) => run.mode === "full")).toBe(true);
  });
});
