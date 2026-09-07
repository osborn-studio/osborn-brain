import { describe, expect, it } from "bun:test";

import {
  evaluateGbrainSchemaCanary,
  type GbrainSchemaCanaryEvidence,
} from "../../src/integrations/gbrain-schema-canary.ts";

const passingEvidence: GbrainSchemaCanaryEvidence = {
  applyTotal: 41,
  canonicalFixtureCount: 40,
  configDowngradedTo: "gbrain-base",
  dataSnapshotRestored: true,
  dryRunTotal: 41,
  fixtureHashesUnchanged: true,
  generatedProbeCount: 1,
  idempotentApplyTotal: 0,
  lintErrors: 0,
  lintWarnings: 0,
  manifestValid: true,
  packSourceUnchanged: true,
  packIdentity: "osborn-core-v1@1.0.0+12345678",
  productionConfigUnchanged: true,
  typeCounts: {
    company: 1,
    daily: 2,
    decision: 10,
    evidence: 5,
    person: 6,
    source: 2,
    thesis: 5,
    verbatim: 10,
  },
};

describe("gbrain schema backfill canary evidence", () => {
  it("passes only a complete generated-fixture-first and rollback proof", () => {
    const report = evaluateGbrainSchemaCanary(passingEvidence);

    expect(report.status).toBe("PASS");
    expect(report.checks).toHaveLength(13);
    expect(report.checks.every(({ passed }) => passed)).toBe(true);
  });

  it("fails closed when data rollback or the idempotent reapply proof is missing", () => {
    const report = evaluateGbrainSchemaCanary({
      ...passingEvidence,
      dataSnapshotRestored: false,
      idempotentApplyTotal: 1,
    });

    expect(report.status).toBe("FAIL");
    expect(report.checks.filter(({ passed }) => !passed).map(({ id }) => id)).toEqual([
      "idempotent_apply",
      "data_snapshot_rollback",
    ]);
  });

  it("fails when the per-type counts do not cover all 41 generated rows exactly", () => {
    const report = evaluateGbrainSchemaCanary({
      ...passingEvidence,
      typeCounts: { ...passingEvidence.typeCounts, verbatim: 5 },
    });

    expect(report.status).toBe("FAIL");
    expect(report.checks.find(({ id }) => id === "type_counts")?.passed).toBe(false);
  });
});
