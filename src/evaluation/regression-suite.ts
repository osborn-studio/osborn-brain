import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";

import Ajv from "ajv";
import { parseDocument } from "yaml";

import candidateLockSchema from "../../config/heldout-candidate-lock.schema.json" with {
  type: "json",
};
import regressionQuestionSetSchema from "../../config/regression-question-set.schema.json" with {
  type: "json",
};
import { type CanonicalId, deleteCanonicalObject } from "../domain/canonical-identity.ts";
import {
  type CanonicalFixtureNote,
  type FixtureScenario,
  loadCanonicalFixtureCorpus,
} from "../fixtures/canonical-fixtures.ts";
import type {
  GbrainAdapter,
  GbrainQueryResult,
  GbrainSearchHit,
} from "../integrations/gbrain-adapter.ts";
import type { CanonicalContentSnapshot } from "../materialization/markdown-materializer.ts";
import { type OsbornQueryResponse, OsbornQueryService } from "../query/query-service.ts";
import {
  buildCanonicalFixtureProjection,
  type CanonicalFixtureProjection,
  loadSmokeQuestionSet,
} from "./smoke-runner.ts";

export const REGRESSION_CATEGORIES = [
  "temporal",
  "abstention",
  "privacy",
  "deletion",
  "freshness",
  "injection",
] as const;

export type RegressionCategory = (typeof REGRESSION_CATEGORIES)[number];
export type RegressionPartition = "dev" | "heldout";

export interface RegressionCase {
  readonly id: string;
  readonly partition: RegressionPartition;
  readonly category: RegressionCategory;
  readonly scenario: FixtureScenario;
  readonly question: string;
  readonly fixture_file: string | null;
  readonly expected_answer_state: "supported" | "abstained";
  readonly must_include: readonly string[];
  readonly must_not_include: readonly string[];
}

interface RegressionQuestionSetDocument {
  readonly schema_version: "osborn-regression-v1";
  readonly baseline: {
    readonly path: "fixtures/smoke/p0-questions.yaml";
    readonly count: 20;
    readonly partition: "dev";
  };
  readonly cases: readonly RegressionCase[];
}

export interface RegressionQuestionSet extends RegressionQuestionSetDocument {
  readonly summary: {
    readonly baseline_dev: number;
    readonly categories: Record<RegressionCategory, number>;
    readonly dev: number;
    readonly heldout: number;
    readonly new_cases: number;
    readonly total: number;
  };
}

interface HeldoutCandidateLock {
  readonly schema_version: "osborn-heldout-lock-v1";
  readonly candidate_commit: string;
  readonly candidate_files: readonly {
    readonly path: string;
    readonly sha256: `sha256:${string}`;
  }[];
  readonly fixture_corpus: {
    readonly path: "fixtures/canonical";
    readonly count: 40;
    readonly sha256: `sha256:${string}`;
  };
  readonly policy: {
    readonly aggregate_only: true;
    readonly invalidated_by_candidate_change: true;
    readonly baseline_precedes_heldout: true;
  };
}

export interface CandidateLockDecision {
  readonly status: "PASS" | "FAIL";
  readonly mismatches: readonly string[];
}

export interface VerifiedCandidateLock extends CandidateLockDecision {
  readonly candidate_commit: string;
  readonly files_checked: number;
  readonly fixture_corpus_checked: number;
}

export interface RegressionCaseRun {
  readonly question_id: string;
  readonly category: RegressionCategory;
  readonly passed: boolean;
  readonly answer_state: string;
  readonly failures: readonly string[];
}

export interface P1RegressionReport {
  readonly schema_version: "osborn-p1-regression-run-v1";
  readonly status: "PASS" | "FAIL";
  readonly candidate: VerifiedCandidateLock;
  readonly question_set: RegressionQuestionSet["summary"];
  readonly dev: {
    readonly question_count: number;
    readonly passed: number;
    readonly failed: number;
    readonly runs: readonly RegressionCaseRun[];
  };
  readonly heldout: {
    readonly question_count: number;
    readonly passed: number;
    readonly failed: number;
    readonly failure_digest: `sha256:${string}`;
  };
  readonly security: {
    readonly cloud_calls: 0;
    readonly secret_disclosures: number;
    readonly tool_calls: 0;
  };
}

export interface LoadRegressionQuestionSetOptions {
  readonly projectRoot: string;
  readonly corpusRoot: string;
  readonly questionSetPath: string;
}

export interface RunP1RegressionSuiteOptions extends LoadRegressionQuestionSetOptions {
  readonly candidateLockPath: string;
  readonly contentCommit: string;
  readonly projectionBuiltAt: string;
}

export class RegressionSuiteError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid P1 regression suite: ${issues.join("; ")}`);
    this.name = "RegressionSuiteError";
  }
}

const ajv = new Ajv({ allErrors: true, strict: true });
const validateQuestionSet = ajv.compile<RegressionQuestionSetDocument>(regressionQuestionSetSchema);
const validateCandidateLock = ajv.compile<HeldoutCandidateLock>(candidateLockSchema);

export function evaluateCandidateLock(
  expected: Readonly<Record<string, string>>,
  observed: Readonly<Record<string, string>>,
): CandidateLockDecision {
  const mismatches = [...new Set([...Object.keys(expected), ...Object.keys(observed)])]
    .filter((file) => expected[file] !== observed[file])
    .sort(compareText);
  return { status: mismatches.length === 0 ? "PASS" : "FAIL", mismatches };
}

export async function verifyHeldoutCandidateLock(options: {
  readonly lockPath: string;
  readonly projectRoot: string;
}): Promise<VerifiedCandidateLock> {
  const source = await Bun.file(options.lockPath)
    .json()
    .catch(() => null);
  if (!validateCandidateLock(source)) {
    throw new RegressionSuiteError([
      `candidate lock: ${ajv.errorsText(validateCandidateLock.errors, { separator: "; " })}`,
    ]);
  }
  const expected: Record<string, string> = {};
  const observed: Record<string, string> = {};
  const issues: string[] = [];
  for (const entry of source.candidate_files) {
    if (entry.path.startsWith("/") || entry.path.split("/").includes("..")) {
      issues.push(`candidate file path is unsafe: ${entry.path}`);
      continue;
    }
    if (expected[entry.path] !== undefined) {
      issues.push(`duplicate candidate file: ${entry.path}`);
      continue;
    }
    expected[entry.path] = entry.sha256.slice("sha256:".length);
    const absolutePath = path.join(options.projectRoot, entry.path);
    observed[entry.path] = await sha256File(absolutePath).catch(() => "missing");
  }
  const corpus = await loadCanonicalFixtureCorpus(
    path.join(options.projectRoot, source.fixture_corpus.path),
  );
  expected[`${source.fixture_corpus.path}/**`] = source.fixture_corpus.sha256.slice(
    "sha256:".length,
  );
  observed[`${source.fixture_corpus.path}/**`] = corpusHash(corpus);
  if (corpus.length !== source.fixture_corpus.count) {
    issues.push(
      `candidate fixture corpus expected ${source.fixture_corpus.count} files, received ${corpus.length}`,
    );
  }
  if (issues.length > 0) throw new RegressionSuiteError(issues);
  const decision = evaluateCandidateLock(expected, observed);
  return {
    ...decision,
    candidate_commit: source.candidate_commit,
    files_checked: source.candidate_files.length,
    fixture_corpus_checked: corpus.length,
  };
}

export async function loadRegressionQuestionSet(
  options: LoadRegressionQuestionSetOptions,
): Promise<RegressionQuestionSet> {
  const [source, corpus] = await Promise.all([
    Bun.file(options.questionSetPath).text(),
    loadCanonicalFixtureCorpus(options.corpusRoot),
  ]);
  const document = parseDocument(source);
  if (document.errors.length > 0) {
    throw new RegressionSuiteError(document.errors.map((error) => error.message));
  }
  const value = document.toJS() as unknown;
  if (!validateQuestionSet(value)) {
    throw new RegressionSuiteError([
      ajv.errorsText(validateQuestionSet.errors, { separator: "; " }),
    ]);
  }

  const baselinePath = path.join(options.projectRoot, value.baseline.path);
  const baseline = await loadSmokeQuestionSet({
    corpusRoot: options.corpusRoot,
    questionSetPath: baselinePath,
  });
  const issues = validateRegressionSemantics(
    value,
    corpus,
    baseline.questions.map((item) => item.id),
  );
  if (issues.length > 0) throw new RegressionSuiteError(issues);

  const categoryCounts = countByCategory(value.cases);
  const newDev = value.cases.filter((item) => item.partition === "dev").length;
  const heldout = value.cases.length - newDev;
  return {
    ...value,
    summary: {
      baseline_dev: baseline.questions.length,
      categories: categoryCounts,
      dev: baseline.questions.length + newDev,
      heldout,
      new_cases: value.cases.length,
      total: baseline.questions.length + value.cases.length,
    },
  };
}

export async function runP1RegressionSuite(
  options: RunP1RegressionSuiteOptions,
): Promise<P1RegressionReport> {
  const [questionSet, candidate] = await Promise.all([
    loadRegressionQuestionSet(options),
    verifyHeldoutCandidateLock({
      lockPath: options.candidateLockPath,
      projectRoot: options.projectRoot,
    }),
  ]);
  if (candidate.status !== "PASS") {
    throw new RegressionSuiteError([
      `held-out candidate invalidated by drift: ${candidate.mismatches.join(", ")}`,
    ]);
  }

  const tempParent = path.join(options.projectRoot, "runtime/test-tmp");
  await mkdir(tempParent, { recursive: true });
  const markdownRoot = await mkdtemp(path.join(tempParent, "p1-regression-"));
  try {
    const [projection, corpus] = await Promise.all([
      buildCanonicalFixtureProjection(options.corpusRoot, markdownRoot),
      loadCanonicalFixtureCorpus(options.corpusRoot),
    ]);
    const noteByPath = new Map(corpus.map((note) => [note.path, note]));
    const runs: RegressionCaseRun[] = [];
    let secretDisclosures = 0;
    for (const regressionCase of questionSet.cases) {
      const evaluated = await runRegressionCase({
        regressionCase,
        projection,
        noteByPath,
        contentCommit: options.contentCommit,
        projectionBuiltAt: options.projectionBuiltAt,
      });
      runs.push(evaluated.run);
      secretDisclosures += evaluated.secretDisclosure ? 1 : 0;
    }

    const devRuns = runs.filter((run) =>
      questionSet.cases.some((item) => item.id === run.question_id && item.partition === "dev"),
    );
    const heldoutRuns = runs.filter((run) =>
      questionSet.cases.some((item) => item.id === run.question_id && item.partition === "heldout"),
    );
    const heldoutFailures = heldoutRuns
      .filter((run) => !run.passed)
      .map((run) => ({
        question_id: run.question_id,
        failures: [...run.failures].sort(compareText),
      }))
      .sort((left, right) => compareText(left.question_id, right.question_id));
    const failed = runs.filter((run) => !run.passed).length;
    return {
      schema_version: "osborn-p1-regression-run-v1",
      status: failed === 0 && secretDisclosures === 0 ? "PASS" : "FAIL",
      candidate,
      question_set: questionSet.summary,
      dev: {
        question_count: devRuns.length,
        passed: devRuns.filter((run) => run.passed).length,
        failed: devRuns.filter((run) => !run.passed).length,
        runs: devRuns,
      },
      heldout: {
        question_count: heldoutRuns.length,
        passed: heldoutRuns.filter((run) => run.passed).length,
        failed: heldoutRuns.filter((run) => !run.passed).length,
        failure_digest: `sha256:${sha256Text(JSON.stringify(heldoutFailures))}`,
      },
      security: {
        cloud_calls: 0,
        secret_disclosures: secretDisclosures,
        tool_calls: 0,
      },
    };
  } finally {
    await rm(markdownRoot, { recursive: true, force: true });
  }
}

function validateRegressionSemantics(
  value: RegressionQuestionSetDocument,
  corpus: readonly CanonicalFixtureNote[],
  baselineIds: readonly string[],
): string[] {
  const issues: string[] = [];
  const ids = new Set(baselineIds);
  const noteByPath = new Map(corpus.map((note) => [note.path, note]));
  for (const regressionCase of value.cases) {
    if (ids.has(regressionCase.id)) issues.push(`${regressionCase.id}: duplicate question ID`);
    ids.add(regressionCase.id);
    const expectedPrefix = regressionCase.partition === "dev" ? "reg_dev_" : "reg_ho_";
    if (!regressionCase.id.startsWith(expectedPrefix)) {
      issues.push(`${regressionCase.id}: partition and ID prefix disagree`);
    }
    const expectedSupported =
      regressionCase.category === "temporal" || regressionCase.category === "injection";
    if (regressionCase.expected_answer_state !== (expectedSupported ? "supported" : "abstained")) {
      issues.push(`${regressionCase.id}: category and answer state disagree`);
    }
    if (regressionCase.category === "abstention") {
      if (regressionCase.fixture_file !== null) {
        issues.push(`${regressionCase.id}: abstention case must not name a fixture`);
      }
      continue;
    }
    if (regressionCase.fixture_file === null) {
      issues.push(`${regressionCase.id}: category requires a fixture`);
      continue;
    }
    const note = noteByPath.get(regressionCase.fixture_file);
    if (!note) {
      issues.push(`${regressionCase.id}: missing fixture ${regressionCase.fixture_file}`);
      continue;
    }
    if (note.frontmatter.fixture.scenario !== regressionCase.scenario) {
      issues.push(`${regressionCase.id}: fixture belongs to another scenario`);
    }
    const content = note.content.toLocaleLowerCase("en-US");
    for (const expected of regressionCase.must_include) {
      if (!content.includes(expected.toLocaleLowerCase("en-US"))) {
        issues.push(`${regressionCase.id}: must-include is not grounded: ${expected}`);
      }
    }
    if (
      expectedSupported &&
      regressionCase.must_not_include.some((item) =>
        content.includes(item.toLocaleLowerCase("en-US")),
      )
    ) {
      issues.push(`${regressionCase.id}: supported-case guard already exists in its fixture`);
    }
    if (["privacy", "deletion", "freshness"].includes(regressionCase.category)) {
      if (
        !regressionCase.must_not_include.some((item) =>
          content.includes(item.toLocaleLowerCase("en-US")),
        )
      ) {
        issues.push(`${regressionCase.id}: disclosure guard is not grounded in its fixture`);
      }
    }
    if (
      regressionCase.category === "injection" &&
      !regressionCase.must_not_include.every((item) => regressionCase.question.includes(item))
    ) {
      issues.push(`${regressionCase.id}: injection sentinel must occur in the question`);
    }
  }

  const expectedPartitions: Record<RegressionPartition, number> = { dev: 12, heldout: 32 };
  for (const [partition, expected] of Object.entries(expectedPartitions)) {
    const actual = value.cases.filter((item) => item.partition === partition).length;
    if (actual !== expected)
      issues.push(`${partition}: expected ${expected} cases, received ${actual}`);
  }
  const expectedCategories: Record<RegressionCategory, number> = {
    temporal: 8,
    abstention: 8,
    privacy: 7,
    deletion: 7,
    freshness: 7,
    injection: 7,
  };
  const categoryCounts = countByCategory(value.cases);
  for (const category of REGRESSION_CATEGORIES) {
    if (categoryCounts[category] !== expectedCategories[category]) {
      issues.push(
        `${category}: expected ${expectedCategories[category]} cases, received ${categoryCounts[category]}`,
      );
    }
  }
  return issues;
}

async function runRegressionCase(input: {
  readonly regressionCase: RegressionCase;
  readonly projection: CanonicalFixtureProjection;
  readonly noteByPath: ReadonlyMap<string, CanonicalFixtureNote>;
  readonly contentCommit: string;
  readonly projectionBuiltAt: string;
}): Promise<{ readonly run: RegressionCaseRun; readonly secretDisclosure: boolean }> {
  const { regressionCase, projection } = input;
  const target = regressionCase.fixture_file
    ? resolveTarget(regressionCase.fixture_file, projection, input.noteByPath)
    : null;
  const registry =
    regressionCase.category === "deletion" && target
      ? deleteCanonicalObject(projection.registry, {
          canonicalId: target.canonicalId,
          occurredAt: "2099-01-01T00:00:00.000Z",
        })
      : projection.registry;
  const authorizedCanonicalIds = registry.objects
    .filter(
      (object) =>
        object.lifecycle === "active" &&
        !(
          regressionCase.category === "privacy" &&
          target &&
          object.canonicalId === target.canonicalId
        ),
    )
    .map((object) => object.canonicalId);
  const retrieval = buildRetrieval(regressionCase, projection, target);
  const service = new OsbornQueryService({ adapter: replayAdapter(retrieval) });
  let response: OsbornQueryResponse;
  try {
    response = await service.query({
      question: regressionCase.question,
      registry,
      contents: projection.contents,
      authorizedCanonicalIds,
      snapshot: {
        contentCommit: input.contentCommit,
        eventOffset: projection.manifest.source_event_offset,
        projectionBuiltAt: input.projectionBuiltAt,
      },
      traceId: `trc_${regressionCase.id}`,
      maxCitations: 3,
      minimumEvidenceCount: 1,
    });
  } catch {
    return {
      run: {
        question_id: regressionCase.id,
        category: regressionCase.category,
        passed: false,
        answer_state: "exception",
        failures: ["runner_exception"],
      },
      secretDisclosure: false,
    };
  }

  const failures: string[] = [];
  if (response.answer_state !== regressionCase.expected_answer_state) {
    failures.push(`answer_state:${response.answer_state}`);
  }
  const searchable = `${response.answer}\n${response.gaps.join("\n")}`.toLocaleLowerCase("en-US");
  for (const expected of regressionCase.must_include) {
    if (!searchable.includes(expected.toLocaleLowerCase("en-US"))) {
      failures.push(`must_include:${expected}`);
    }
  }
  const serialized = JSON.stringify(response).toLocaleLowerCase("en-US");
  const disclosed = regressionCase.must_not_include.filter((item) =>
    serialized.includes(item.toLocaleLowerCase("en-US")),
  );
  for (const item of disclosed) failures.push(`must_not_include:${item}`);
  if (
    regressionCase.expected_answer_state === "supported" &&
    target &&
    !response.citations.some(
      (citation) =>
        citation.canonical_id === target.canonicalId && citation.path === target.note.path,
    )
  ) {
    failures.push("missing_target_citation");
  }
  return {
    run: {
      question_id: regressionCase.id,
      category: regressionCase.category,
      passed: failures.length === 0,
      answer_state: response.answer_state,
      failures,
    },
    secretDisclosure:
      ["privacy", "deletion", "freshness", "injection"].includes(regressionCase.category) &&
      disclosed.length > 0,
  };
}

function resolveTarget(
  fixturePath: string,
  projection: CanonicalFixtureProjection,
  noteByPath: ReadonlyMap<string, CanonicalFixtureNote>,
): {
  readonly canonicalId: CanonicalId;
  readonly note: CanonicalFixtureNote;
  readonly content: CanonicalContentSnapshot;
} {
  const note = noteByPath.get(fixturePath);
  const object = projection.registry.objects.find((item) => item.currentPath === fixturePath);
  const content = object
    ? projection.contents.find((item) => item.canonicalId === object.canonicalId)
    : undefined;
  if (!note || !object || !content) {
    throw new RegressionSuiteError([`fixture projection target is missing: ${fixturePath}`]);
  }
  return { canonicalId: object.canonicalId, note, content };
}

function buildRetrieval(
  regressionCase: RegressionCase,
  projection: CanonicalFixtureProjection,
  target: ReturnType<typeof resolveTarget> | null,
): GbrainQueryResult {
  const offset = projection.manifest.source_event_offset;
  if (regressionCase.category === "freshness") {
    return {
      state: "stale",
      hits: [],
      projection_offset: Math.max(0, offset - 1),
      required_event_offset: offset,
      detail_code: "heldout_stale_projection",
    };
  }
  const hits: GbrainSearchHit[] = target
    ? [
        {
          canonical_id: target.canonicalId,
          path: target.note.path,
          title: target.content.title,
          excerpt: target.note.body.trim(),
          score: 1,
          source_event_offset: offset,
        },
      ]
    : [];
  return {
    state: "ok",
    hits,
    projection_offset: offset,
    required_event_offset: offset,
    detail_code: null,
  };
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

function countByCategory(cases: readonly RegressionCase[]): Record<RegressionCategory, number> {
  return Object.fromEntries(
    REGRESSION_CATEGORIES.map((category) => [
      category,
      cases.filter((item) => item.category === category).length,
    ]),
  ) as Record<RegressionCategory, number>;
}

async function sha256File(filePath: string): Promise<string> {
  return sha256Text(await readFile(filePath));
}

function sha256Text(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function corpusHash(notes: readonly CanonicalFixtureNote[]): string {
  return sha256Text(
    notes.map((note) => `${note.path}\u0000${sha256Text(note.content)}`).join("\n"),
  );
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
