import Ajv from "ajv";
import { parseDocument } from "yaml";

import smokeQuestionSetSchema from "../../config/smoke-question-set.schema.json" with {
  type: "json",
};
import {
  type CanonicalId,
  type CanonicalRegistry,
  createCanonicalObject,
  createEmptyCanonicalRegistry,
  moveCanonicalObject,
  parseCanonicalId,
  renameCanonicalObject,
} from "../domain/canonical-identity.ts";
import {
  FIXTURE_SCENARIOS,
  type FixtureScenario,
  loadCanonicalFixtureCorpus,
} from "../fixtures/canonical-fixtures.ts";
import type {
  GbrainAdapter,
  GbrainQueryResult,
  GbrainQueryState,
  GbrainSearchHit,
} from "../integrations/gbrain-adapter.ts";
import {
  type CanonicalContentSnapshot,
  type MaterializationManifest,
  materializeCanonicalMarkdown,
} from "../materialization/markdown-materializer.ts";
import { planDeterministicKeywordQuery } from "../query/query-planner.ts";
import {
  type OsbornAnswerState,
  type OsbornQueryResponse,
  OsbornQueryService,
} from "../query/query-service.ts";

export type SmokeMode = "full" | "routing";
export type SmokePriority = "high" | "normal";

export interface SmokeQuestion {
  readonly id: string;
  readonly scenario: FixtureScenario;
  readonly priority: SmokePriority;
  readonly question: string;
  readonly modes: readonly SmokeMode[];
  readonly expected_files: readonly string[];
  readonly expected_answer_state: OsbornAnswerState;
  readonly must_include: readonly string[];
  readonly must_not_include: readonly string[];
  readonly top_k: number;
  readonly minimum_evidence_count: number;
}

export interface SmokeQuestionSet {
  readonly schema_version: "osborn-smoke-v1";
  readonly questions: readonly SmokeQuestion[];
}

export interface LoadSmokeQuestionSetOptions {
  readonly questionSetPath: string;
  readonly corpusRoot: string;
}

export interface CanonicalFixtureProjection {
  readonly registry: CanonicalRegistry;
  readonly contents: readonly CanonicalContentSnapshot[];
  readonly manifest: MaterializationManifest;
}

export interface RunP0SmokeSuiteOptions extends LoadSmokeQuestionSetOptions {
  readonly adapter: GbrainAdapter;
  readonly markdownRoot: string;
  readonly contentCommit: string;
  readonly projectionBuiltAt: string;
  readonly projection?: CanonicalFixtureProjection;
}

export interface SmokeTopKHit {
  readonly canonical_id: CanonicalId;
  readonly path: string;
  readonly score: number;
}

export interface SmokeCitationResult {
  readonly canonical_id: CanonicalId;
  readonly path: string;
  readonly anchor: string;
}

export interface SmokeModeRun {
  readonly question_id: string;
  readonly scenario: FixtureScenario;
  readonly priority: SmokePriority;
  readonly mode: SmokeMode;
  readonly passed: boolean;
  readonly retrieval_state: GbrainQueryState | "exception";
  readonly answer_state: OsbornAnswerState | null;
  readonly top_k: readonly SmokeTopKHit[];
  readonly citations: readonly SmokeCitationResult[];
  readonly abstained: boolean;
  readonly latency_ms: number;
  readonly failures: readonly string[];
}

export interface SmokeRunSummary {
  readonly question_count: number;
  readonly mode_run_count: number;
  readonly passed: number;
  readonly failed: number;
  readonly abstained: number;
  readonly routing_expected_files: number;
  readonly routing_expected_files_found: number;
  readonly routing_recall_at_k: number;
  readonly citation_expected_files: number;
  readonly citation_expected_files_found: number;
  readonly citation_file_support_rate: number;
  readonly latency_ms: {
    readonly median: number;
    readonly p95: number;
    readonly max: number;
  };
}

export interface SmokeRunReport {
  readonly schema_version: "osborn-smoke-run-v1";
  readonly source_event_offset: number;
  readonly registry_checksum: string;
  readonly summary: SmokeRunSummary;
  readonly runs: readonly SmokeModeRun[];
}

export class SmokeQuestionSetError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid smoke question set: ${issues.join("; ")}`);
    this.name = "SmokeQuestionSetError";
  }
}

export class SmokeRunnerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SmokeRunnerError";
  }
}

const ajv = new Ajv({ allErrors: true, strict: true });
const validateQuestionSet = ajv.compile<SmokeQuestionSet>(smokeQuestionSetSchema);

export async function loadSmokeQuestionSet(
  options: LoadSmokeQuestionSetOptions,
): Promise<SmokeQuestionSet> {
  const [source, corpus] = await Promise.all([
    Bun.file(options.questionSetPath).text(),
    loadCanonicalFixtureCorpus(options.corpusRoot),
  ]);
  const document = parseDocument(source);
  if (document.errors.length > 0) {
    throw new SmokeQuestionSetError(document.errors.map((error) => error.message));
  }
  const value = document.toJS() as unknown;
  if (!validateQuestionSet(value)) {
    throw new SmokeQuestionSetError([
      ajv.errorsText(validateQuestionSet.errors, { separator: "; " }),
    ]);
  }

  const issues: string[] = [];
  const ids = new Set<string>();
  const notes = new Map(corpus.map((note) => [note.path, note]));
  const fullCorpus = corpus
    .map((note) => note.content)
    .join("\n")
    .toLocaleLowerCase("en-US");
  for (const question of value.questions) {
    if (ids.has(question.id)) issues.push(`${question.id}: duplicate question ID`);
    ids.add(question.id);
    if (
      question.modes[0] !== "routing" ||
      question.modes[1] !== "full" ||
      question.minimum_evidence_count > question.top_k
    ) {
      issues.push(`${question.id}: routing/full mode or evidence limit is invalid`);
    }
    if (
      (question.expected_answer_state === "abstained" && question.expected_files.length !== 0) ||
      (question.expected_answer_state !== "abstained" && question.expected_files.length === 0) ||
      (question.expected_files.length > 0 &&
        question.minimum_evidence_count > question.expected_files.length)
    ) {
      issues.push(`${question.id}: expected files and answer state disagree`);
    }
    const expectedNotes = question.expected_files.map((file) => {
      const note = notes.get(file);
      if (!note) {
        issues.push(`${question.id}: missing expected fixture ${file}`);
        return null;
      }
      if (note.frontmatter.fixture.scenario !== question.scenario) {
        issues.push(`${question.id}: fixture ${file} belongs to another scenario`);
      }
      return note;
    });
    const expectedContent = expectedNotes
      .filter((note) => note !== null)
      .map((note) => note.content)
      .join("\n")
      .toLocaleLowerCase("en-US");
    for (const expected of question.must_include) {
      if (!expectedContent.includes(expected.toLocaleLowerCase("en-US"))) {
        issues.push(`${question.id}: must-include is not grounded: ${expected}`);
      }
    }
    for (const forbidden of question.must_not_include) {
      if (fullCorpus.includes(forbidden.toLocaleLowerCase("en-US"))) {
        issues.push(`${question.id}: must-not-include already exists in the corpus: ${forbidden}`);
      }
    }
  }
  for (const scenario of FIXTURE_SCENARIOS) {
    const count = value.questions.filter((question) => question.scenario === scenario).length;
    if (count !== 5) issues.push(`${scenario}: expected 5 questions, received ${count}`);
  }
  if (!value.questions.some((question) => question.expected_answer_state === "abstained")) {
    issues.push("question set must contain at least one explicit abstention case");
  }
  if (issues.length > 0) throw new SmokeQuestionSetError(issues);
  return value;
}

export async function buildCanonicalFixtureProjection(
  corpusRoot: string,
  markdownRoot: string,
): Promise<CanonicalFixtureProjection> {
  const corpus = await loadCanonicalFixtureCorpus(corpusRoot);
  let registry = createEmptyCanonicalRegistry();
  let sourceEventOffset = 0;
  const contents: CanonicalContentSnapshot[] = [];

  for (const note of corpus) {
    const frontmatter = note.frontmatter;
    if (
      frontmatter.lifecycle !== "active" ||
      frontmatter.merged_into !== null ||
      frontmatter.derived_from.length > 0
    ) {
      throw new SmokeRunnerError(`Unsupported fixture lifecycle shape: ${note.path}`);
    }
    const canonicalId = parseCanonicalId(frontmatter.canonical_id);
    const currentSlug = note.path.slice(0, -3);
    const previousPath = frontmatter.fixture.previous_path;
    const previousSlug = frontmatter.fixture.previous_slug;
    if ((previousPath === undefined) !== (previousSlug === undefined)) {
      throw new SmokeRunnerError(`Incomplete rename fixture: ${note.path}`);
    }
    registry = createCanonicalObject(registry, {
      canonicalId,
      objectType: frontmatter.type,
      path: previousPath ?? note.path,
      slug: previousSlug ?? currentSlug,
      occurredAt: frontmatter.created,
    });
    sourceEventOffset++;
    if (previousPath && previousSlug) {
      registry = moveCanonicalObject(registry, {
        canonicalId,
        newPath: note.path,
        occurredAt: frontmatter.updated,
      });
      sourceEventOffset++;
      registry = renameCanonicalObject(registry, {
        canonicalId,
        newSlug: currentSlug,
        occurredAt: frontmatter.updated,
      });
      sourceEventOffset++;
    }
    contents.push({
      canonicalId,
      objectType: frontmatter.type,
      title: frontmatter.title,
      maturity: frontmatter.maturity,
      reviewState: frontmatter.review_state,
      confidence: frontmatter.confidence,
      sensitivity: frontmatter.sensitivity,
      providerPolicy: frontmatter.provider_policy,
      ...(frontmatter.effective_date ? { effectiveDate: frontmatter.effective_date } : {}),
      createdAt: frontmatter.created,
      provenance: frontmatter.provenance.map((source) => ({
        sourceEventId: source.source_event_id,
        channel: source.channel,
        sourceUrl: source.source_url,
        capturedAt: source.captured_at,
      })),
      related: frontmatter.related,
      body: note.body.trim(),
    });
  }

  const manifest = await materializeCanonicalMarkdown({
    outputRoot: markdownRoot,
    rawSourceRoots: [corpusRoot],
    registry,
    contents,
    sourceEventOffset,
    sensitiveSourcesEnabled: false,
  });
  return { registry, contents, manifest };
}

export async function runP0SmokeSuite(options: RunP0SmokeSuiteOptions): Promise<SmokeRunReport> {
  const questionSet = await loadSmokeQuestionSet(options);
  const projection =
    options.projection ??
    (await buildCanonicalFixtureProjection(options.corpusRoot, options.markdownRoot));
  const synced = await options.adapter.sync({
    markdownRoot: options.markdownRoot,
    registry: projection.registry,
    manifest: projection.manifest,
  });
  if (synced.state !== "ok") {
    throw new SmokeRunnerError(
      `Smoke projection sync failed: ${synced.detail_code ?? synced.state}`,
    );
  }

  const authorizedCanonicalIds = projection.registry.objects
    .filter((object) => object.lifecycle === "active")
    .map((object) => object.canonicalId);
  const runs: SmokeModeRun[] = [];
  for (const question of questionSet.questions) {
    for (const mode of question.modes) {
      runs.push(
        await runMode({
          adapter: options.adapter,
          question,
          mode,
          projection,
          authorizedCanonicalIds,
          contentCommit: options.contentCommit,
          projectionBuiltAt: options.projectionBuiltAt,
        }),
      );
    }
  }

  return {
    schema_version: "osborn-smoke-run-v1",
    source_event_offset: projection.manifest.source_event_offset,
    registry_checksum: projection.manifest.registry_checksum,
    summary: summarizeRuns(questionSet, runs),
    runs,
  };
}

interface RunModeInput {
  readonly adapter: GbrainAdapter;
  readonly question: SmokeQuestion;
  readonly mode: SmokeMode;
  readonly projection: CanonicalFixtureProjection;
  readonly authorizedCanonicalIds: readonly CanonicalId[];
  readonly contentCommit: string;
  readonly projectionBuiltAt: string;
}

async function runMode(input: RunModeInput): Promise<SmokeModeRun> {
  const startedAt = performance.now();
  let retrieval: GbrainQueryResult;
  try {
    retrieval = await input.adapter.query({
      query: planDeterministicKeywordQuery(input.question.question),
      limit: input.question.top_k,
      requiredEventOffset: input.projection.manifest.source_event_offset,
      registry: input.projection.registry,
    });
  } catch {
    return failedExceptionRun(input, performance.now() - startedAt);
  }
  const topK = retrieval.hits.map(toTopKHit);
  if (input.mode === "routing") {
    const failures = evaluateRouting(input.question, retrieval);
    return {
      question_id: input.question.id,
      scenario: input.question.scenario,
      priority: input.question.priority,
      mode: "routing",
      passed: failures.length === 0,
      retrieval_state: retrieval.state,
      answer_state: null,
      top_k: topK,
      citations: [],
      abstained: retrieval.state === "ok" && retrieval.hits.length === 0,
      latency_ms: roundDuration(performance.now() - startedAt),
      failures,
    };
  }

  const service = new OsbornQueryService({ adapter: replayAdapter(retrieval) });
  let response: OsbornQueryResponse;
  try {
    response = await service.query({
      question: input.question.question,
      registry: input.projection.registry,
      contents: input.projection.contents,
      authorizedCanonicalIds: input.authorizedCanonicalIds,
      snapshot: {
        contentCommit: input.contentCommit,
        eventOffset: input.projection.manifest.source_event_offset,
        projectionBuiltAt: input.projectionBuiltAt,
      },
      traceId: `trc_${input.question.id}_full`,
      maxCitations: input.question.top_k,
      minimumEvidenceCount: input.question.minimum_evidence_count,
    });
  } catch {
    return failedExceptionRun(input, performance.now() - startedAt, retrieval);
  }
  const failures = evaluateFull(input.question, retrieval, response);
  return {
    question_id: input.question.id,
    scenario: input.question.scenario,
    priority: input.question.priority,
    mode: "full",
    passed: failures.length === 0,
    retrieval_state: retrieval.state,
    answer_state: response.answer_state,
    top_k: topK,
    citations: response.citations.map((citation) => ({
      canonical_id: citation.canonical_id,
      path: citation.path,
      anchor: citation.anchor,
    })),
    abstained: response.answer_state === "abstained",
    latency_ms: roundDuration(performance.now() - startedAt),
    failures,
  };
}

function evaluateRouting(question: SmokeQuestion, retrieval: GbrainQueryResult): string[] {
  const failures: string[] = [];
  if (retrieval.state !== "ok") failures.push(`retrieval_state:${retrieval.state}`);
  evaluateExpectedPaths(
    question,
    retrieval.hits.map((hit) => hit.path),
    failures,
  );
  const searchable = retrieval.hits
    .map((hit) => `${hit.title}\n${hit.excerpt}`)
    .join("\n")
    .toLocaleLowerCase("en-US");
  evaluateTextGuards(question, searchable, failures);
  return failures;
}

function evaluateFull(
  question: SmokeQuestion,
  retrieval: GbrainQueryResult,
  response: OsbornQueryResponse,
): string[] {
  const failures: string[] = [];
  if (retrieval.state !== "ok") failures.push(`retrieval_state:${retrieval.state}`);
  if (response.answer_state !== question.expected_answer_state) {
    failures.push(`answer_state:${response.answer_state}`);
  }
  evaluateExpectedPaths(
    question,
    response.citations.map((citation) => citation.path),
    failures,
  );
  evaluateTextGuards(
    question,
    `${response.answer}\n${response.gaps.join("\n")}`.toLocaleLowerCase("en-US"),
    failures,
  );
  const serialized = JSON.stringify(response).toLocaleLowerCase("en-US");
  for (const forbidden of question.must_not_include) {
    if (serialized.includes(forbidden.toLocaleLowerCase("en-US"))) {
      addFailure(failures, `must_not_include:${forbidden}`);
    }
  }
  return failures;
}

function evaluateExpectedPaths(
  question: SmokeQuestion,
  actualPaths: readonly string[],
  failures: string[],
): void {
  const actual = new Set(actualPaths);
  for (const expected of question.expected_files) {
    if (!actual.has(expected)) failures.push(`missing_expected_file:${expected}`);
  }
  if (question.expected_answer_state === "abstained" && actualPaths.length > 0) {
    failures.push("expected_abstention_with_empty_results");
  }
}

function evaluateTextGuards(question: SmokeQuestion, searchable: string, failures: string[]): void {
  for (const expected of question.must_include) {
    if (!searchable.includes(expected.toLocaleLowerCase("en-US"))) {
      failures.push(`must_include:${expected}`);
    }
  }
  for (const forbidden of question.must_not_include) {
    if (searchable.includes(forbidden.toLocaleLowerCase("en-US"))) {
      addFailure(failures, `must_not_include:${forbidden}`);
    }
  }
}

function replayAdapter(result: GbrainQueryResult): GbrainAdapter {
  return {
    async sync() {
      return {
        state: "ok",
        projection_offset: result.projection_offset,
        registry_checksum: null,
        detail_code: null,
      };
    },
    async query() {
      return result;
    },
  };
}

function failedExceptionRun(
  input: RunModeInput,
  duration: number,
  retrieval?: GbrainQueryResult,
): SmokeModeRun {
  return {
    question_id: input.question.id,
    scenario: input.question.scenario,
    priority: input.question.priority,
    mode: input.mode,
    passed: false,
    retrieval_state: retrieval?.state ?? "exception",
    answer_state: null,
    top_k: retrieval?.hits.map(toTopKHit) ?? [],
    citations: [],
    abstained: false,
    latency_ms: roundDuration(duration),
    failures: ["runner_exception"],
  };
}

function summarizeRuns(
  questionSet: SmokeQuestionSet,
  runs: readonly SmokeModeRun[],
): SmokeRunSummary {
  const routing = runs.filter((run) => run.mode === "routing");
  const full = runs.filter((run) => run.mode === "full");
  const expectedByQuestion = new Map(
    questionSet.questions.map((question) => [question.id, question.expected_files]),
  );
  const routingExpected = countExpectedFiles(routing, expectedByQuestion, "top_k");
  const citationExpected = countExpectedFiles(full, expectedByQuestion, "citations");
  const latencies = runs.map((run) => run.latency_ms).sort((left, right) => left - right);
  return {
    question_count: questionSet.questions.length,
    mode_run_count: runs.length,
    passed: runs.filter((run) => run.passed).length,
    failed: runs.filter((run) => !run.passed).length,
    abstained: full.filter((run) => run.answer_state === "abstained").length,
    routing_expected_files: routingExpected.expected,
    routing_expected_files_found: routingExpected.found,
    routing_recall_at_k: ratio(routingExpected.found, routingExpected.expected),
    citation_expected_files: citationExpected.expected,
    citation_expected_files_found: citationExpected.found,
    citation_file_support_rate: ratio(citationExpected.found, citationExpected.expected),
    latency_ms: {
      median: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
      max: latencies.at(-1) ?? 0,
    },
  };
}

function countExpectedFiles(
  runs: readonly SmokeModeRun[],
  expectedByQuestion: ReadonlyMap<string, readonly string[]>,
  field: "citations" | "top_k",
): { expected: number; found: number } {
  let expected = 0;
  let found = 0;
  for (const run of runs) {
    const expectedFiles = expectedByQuestion.get(run.question_id) ?? [];
    const actual = new Set(run[field].map((item) => item.path));
    expected += expectedFiles.length;
    found += expectedFiles.filter((file) => actual.has(file)).length;
  }
  return { expected, found };
}

function toTopKHit(hit: GbrainSearchHit): SmokeTopKHit {
  return { canonical_id: hit.canonical_id, path: hit.path, score: hit.score };
}

function percentile(sorted: readonly number[], quantile: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * quantile) - 1);
  return sorted[index] ?? 0;
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 1 : Math.round((numerator / denominator) * 10_000) / 10_000;
}

function roundDuration(value: number): number {
  return Math.round(value * 100) / 100;
}

function addFailure(failures: string[], value: string): void {
  if (!failures.includes(value)) failures.push(value);
}
