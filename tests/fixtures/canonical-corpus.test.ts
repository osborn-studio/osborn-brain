import { describe, expect, it } from "bun:test";
import path from "node:path";

import {
  loadCanonicalFixtureCorpus,
  validateCanonicalFixtureCorpus,
} from "../../src/fixtures/canonical-fixtures.ts";

const fixtureRoot = path.resolve(import.meta.dir, "../../fixtures/canonical");

describe("canonical fixture corpus", () => {
  it("contains exactly 40 schema-valid non-sensitive notes across four balanced scenarios", async () => {
    const corpus = await loadCanonicalFixtureCorpus(fixtureRoot);
    const result = validateCanonicalFixtureCorpus(corpus, { expectedCount: 40 });

    expect(result.count).toBe(40);
    expect(result.scenario_counts).toEqual({
      person_meeting: 10,
      investment: 10,
      project_decision: 10,
      verbatim_writing: 10,
    });
    expect(result.case_counts.rename).toBeGreaterThanOrEqual(4);
    expect(result.case_counts.duplicate_candidate).toBeGreaterThanOrEqual(4);
    expect(result.case_counts.gap).toBeGreaterThanOrEqual(4);
    expect(result.case_counts.temporal).toBeGreaterThanOrEqual(4);
  });

  it("preserves same-title notes as distinct duplicate candidates", async () => {
    const corpus = await loadCanonicalFixtureCorpus(fixtureRoot);
    const result = validateCanonicalFixtureCorpus(corpus, { expectedCount: 40 });

    expect(result.same_title_distinct_id_groups).toBeGreaterThanOrEqual(2);
  });
});
