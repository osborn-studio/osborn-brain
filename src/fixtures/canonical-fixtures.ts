import path from "node:path";

import Ajv from "ajv";
import { parseDocument } from "yaml";

import fixtureSchema from "../../config/canonical-fixture-note.schema.json" with { type: "json" };

export const FIXTURE_SCENARIOS = [
  "person_meeting",
  "investment",
  "project_decision",
  "verbatim_writing",
] as const;
export const FIXTURE_CASES = [
  "standard",
  "rename",
  "duplicate_candidate",
  "gap",
  "temporal",
] as const;

export type FixtureScenario = (typeof FIXTURE_SCENARIOS)[number];
export type FixtureCase = (typeof FIXTURE_CASES)[number];

export interface CanonicalFixtureFrontmatter {
  readonly schema_version: "osborn-core-v1";
  readonly canonical_id: string;
  readonly type:
    | "company"
    | "daily"
    | "decision"
    | "evidence"
    | "person"
    | "source"
    | "thesis"
    | "verbatim";
  readonly title: string;
  readonly maturity: "developing" | "evergreen" | "mature" | "seed";
  readonly lifecycle: "active" | "archived" | "tombstone";
  readonly review_state: "approved" | "needs_review" | "not_reviewed" | "rejected";
  readonly confidence: "high" | "low" | "medium";
  readonly sensitivity: "internal";
  readonly provider_policy: "local_only";
  readonly effective_date?: string;
  readonly created: string;
  readonly updated: string;
  readonly provenance: readonly {
    readonly source_event_id: string;
    readonly channel: "manual";
    readonly source_url: string;
    readonly captured_at: string;
  }[];
  readonly related: readonly string[];
  readonly derived_from: readonly string[];
  readonly merged_into: string | null;
  readonly fixture: {
    readonly fixture_id: string;
    readonly scenario: FixtureScenario;
    readonly case: FixtureCase;
    readonly previous_path?: string;
    readonly previous_slug?: string;
    readonly expected_gap?: string;
  };
}

export interface CanonicalFixtureNote {
  readonly path: string;
  readonly frontmatter: CanonicalFixtureFrontmatter;
  readonly body: string;
  readonly content: string;
}

export interface CanonicalFixtureCorpusSummary {
  readonly count: number;
  readonly scenario_counts: Record<FixtureScenario, number>;
  readonly case_counts: Record<FixtureCase, number>;
  readonly same_title_distinct_id_groups: number;
}

export class CanonicalFixtureError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid canonical fixture corpus: ${issues.join("; ")}`);
    this.name = "CanonicalFixtureError";
  }
}

const ajv = new Ajv({ allErrors: true, strict: true });
const validateFrontmatter = ajv.compile<CanonicalFixtureFrontmatter>(fixtureSchema);
const syntheticMarker = "SYNTHETIC FIXTURE — no real person, company, account, or meeting.";
const forbiddenPrivatePatterns = [
  /https?:\/\//i,
  /\/Users\//,
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i,
  /\b\d{3}-\d{2}-\d{4}\b/,
  /\b(?:sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/,
] as const;

export async function loadCanonicalFixtureCorpus(root: string): Promise<CanonicalFixtureNote[]> {
  const notes: CanonicalFixtureNote[] = [];
  for await (const relativePath of new Bun.Glob("**/*.md").scan({ cwd: root, onlyFiles: true })) {
    const content = await Bun.file(path.join(root, relativePath)).text();
    notes.push(parseCanonicalFixtureNote(relativePath, content));
  }
  return notes.sort((left, right) => left.path.localeCompare(right.path));
}

export function parseCanonicalFixtureNote(notePath: string, content: string): CanonicalFixtureNote {
  if (!content.startsWith("---\n")) {
    throw new CanonicalFixtureError([`${notePath}: missing YAML frontmatter`]);
  }
  const closingIndex = content.indexOf("\n---\n", 4);
  if (closingIndex === -1) {
    throw new CanonicalFixtureError([`${notePath}: missing frontmatter closing delimiter`]);
  }

  const document = parseDocument(content.slice(4, closingIndex));
  if (document.errors.length > 0) {
    throw new CanonicalFixtureError([
      `${notePath}: ${document.errors.map((error) => error.message).join("; ")}`,
    ]);
  }
  const frontmatter = document.toJS() as unknown;
  if (!validateFrontmatter(frontmatter)) {
    throw new CanonicalFixtureError([
      `${notePath}: ${ajv.errorsText(validateFrontmatter.errors, { separator: "; " })}`,
    ]);
  }

  return {
    path: notePath.replaceAll("\\", "/"),
    frontmatter,
    body: content.slice(closingIndex + 5),
    content,
  };
}

export function validateCanonicalFixtureCorpus(
  notes: readonly CanonicalFixtureNote[],
  options: { readonly expectedCount: number },
): CanonicalFixtureCorpusSummary {
  const issues: string[] = [];
  if (notes.length !== options.expectedCount) {
    issues.push(`expected ${options.expectedCount} notes, received ${notes.length}`);
  }

  const ids = new Set<string>();
  const fixtureIds = new Set<string>();
  const sourceEventIds = new Set<string>();
  const paths = new Set<string>();
  const scenarioCounts = initCounts(FIXTURE_SCENARIOS);
  const caseCounts = initCounts(FIXTURE_CASES);
  const titleIds = new Map<string, Set<string>>();

  for (const note of notes) {
    const { frontmatter } = note;
    addUnique(ids, frontmatter.canonical_id, `${note.path}: duplicate canonical_id`, issues);
    addUnique(
      fixtureIds,
      frontmatter.fixture.fixture_id,
      `${note.path}: duplicate fixture_id`,
      issues,
    );
    addUnique(paths, note.path, `${note.path}: duplicate path`, issues);
    scenarioCounts[frontmatter.fixture.scenario]++;
    caseCounts[frontmatter.fixture.case]++;

    for (const provenance of frontmatter.provenance) {
      addUnique(
        sourceEventIds,
        provenance.source_event_id,
        `${note.path}: duplicate source_event_id`,
        issues,
      );
      if (!provenance.source_url.startsWith("fixture://")) {
        issues.push(`${note.path}: provenance is not fixture-only`);
      }
    }

    if (!note.body.includes(syntheticMarker)) {
      issues.push(`${note.path}: synthetic marker missing`);
    }
    if (note.body.trim().length < 160) {
      issues.push(`${note.path}: body is too small to support retrieval evaluation`);
    }
    if (forbiddenPrivatePatterns.some((pattern) => pattern.test(note.content))) {
      issues.push(`${note.path}: private/external-data pattern detected`);
    }

    const normalizedTitle = frontmatter.title.trim().toLocaleLowerCase("en-US");
    const titleGroup = titleIds.get(normalizedTitle) ?? new Set<string>();
    titleGroup.add(frontmatter.canonical_id);
    titleIds.set(normalizedTitle, titleGroup);
  }

  if (options.expectedCount === 40) {
    for (const scenario of FIXTURE_SCENARIOS) {
      if (scenarioCounts[scenario] !== 10) {
        issues.push(`${scenario}: expected 10 notes, received ${scenarioCounts[scenario]}`);
      }
    }
    for (const fixtureCase of ["rename", "duplicate_candidate", "gap", "temporal"] as const) {
      if (caseCounts[fixtureCase] < 4) {
        issues.push(
          `${fixtureCase}: expected at least 4 cases, received ${caseCounts[fixtureCase]}`,
        );
      }
    }
  }

  const sameTitleDistinctIdGroups = [...titleIds.values()].filter(
    (group) => group.size >= 2,
  ).length;
  if (options.expectedCount === 40 && sameTitleDistinctIdGroups < 2) {
    issues.push("expected at least two same-title groups with distinct canonical IDs");
  }

  if (issues.length > 0) throw new CanonicalFixtureError(issues);
  return {
    count: notes.length,
    scenario_counts: scenarioCounts,
    case_counts: caseCounts,
    same_title_distinct_id_groups: sameTitleDistinctIdGroups,
  };
}

function initCounts<const T extends readonly string[]>(keys: T): Record<T[number], number> {
  return Object.fromEntries(keys.map((key) => [key, 0])) as Record<T[number], number>;
}

function addUnique(values: Set<string>, value: string, detail: string, issues: string[]): void {
  if (values.has(value)) issues.push(detail);
  values.add(value);
}
