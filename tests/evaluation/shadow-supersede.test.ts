import { describe, expect, it } from "bun:test";
import path from "node:path";

import Ajv from "ajv";

import reportSchema from "../../config/shadow-supersede-report.schema.json" with { type: "json" };

import {
  evaluateShadowSupersedeGate,
  loadShadowSupersedeLabelSet,
  ShadowSupersedeEvaluationError,
} from "../../src/evaluation/shadow-supersede.ts";

const projectRoot = path.resolve(import.meta.dir, "../..");
const labelSetPath = path.join(projectRoot, "fixtures/evaluation/shadow-supersede-labels.yaml");
const validateReport = new Ajv({ allErrors: true, strict: true }).compile(reportSchema);

describe("shadow supersede promotion harness", () => {
  it("loads at least 50 labeled candidates but holds synthetic evidence out of Review", async () => {
    const labelSet = await loadShadowSupersedeLabelSet(labelSetPath);
    const report = evaluateShadowSupersedeGate(labelSet);

    expect(labelSet.candidates).toHaveLength(60);
    expect(report.engineering_status).toBe("PASS");
    expect(report.promotion_decision).toBe("HOLD");
    expect(report.hold_reasons).toEqual(["manual_labels_required"]);
    expect(report.metrics).toMatchObject({
      labeled_candidates: 60,
      predicted_positive: 30,
      true_positive: 28,
      overall_precision: 0.9333,
      high_risk_predicted_positive: 20,
      high_risk_true_positive: 20,
      high_risk_precision: 1,
      max_queue_additions_per_week: 3,
    });
    expect(report.isolation).toEqual({
      authority_writes: 0,
      delivery: "shadow_only",
      review_queue_writes: 0,
    });
    expect(validateReport(report)).toBe(true);
  });

  it("can declare manual evidence eligible without automatically enqueueing anything", async () => {
    const labelSet = await loadShadowSupersedeLabelSet(labelSetPath);
    const manual = {
      ...labelSet,
      candidates: labelSet.candidates.map((candidate) => ({
        ...candidate,
        label_source: "manual" as const,
      })),
    };
    const report = evaluateShadowSupersedeGate(manual);

    expect(report.promotion_decision).toBe("ELIGIBLE_FOR_REVIEW");
    expect(report.hold_reasons).toEqual([]);
    expect(report.isolation.review_queue_writes).toBe(0);
    expect(report.isolation.authority_writes).toBe(0);
  });

  it("holds when either high-risk precision or weekly queue budget fails", async () => {
    const labelSet = await loadShadowSupersedeLabelSet(labelSetPath);
    const highRiskFailures = new Set(["shd_01_01", "shd_02_01"]);
    const weakHighRisk = {
      ...labelSet,
      candidates: labelSet.candidates.map((candidate) => ({
        ...candidate,
        label_source: "manual" as const,
        label: highRiskFailures.has(candidate.candidate_id)
          ? ("no_supersede" as const)
          : candidate.label,
      })),
    };
    const extraQueueCandidate = labelSet.candidates.find(
      (candidate) => candidate.candidate_id === "shd_01_04",
    );
    if (!extraQueueCandidate) throw new Error("Missing queue test candidate");
    const noisyQueue = {
      ...labelSet,
      candidates: labelSet.candidates.map((candidate) => ({
        ...candidate,
        label_source: "manual" as const,
        prediction:
          candidate.candidate_id === extraQueueCandidate.candidate_id
            ? ("supersede" as const)
            : candidate.prediction,
      })),
    };

    expect(evaluateShadowSupersedeGate(weakHighRisk)).toMatchObject({
      promotion_decision: "HOLD",
      hold_reasons: ["high_risk_precision_below_0.95"],
    });
    expect(evaluateShadowSupersedeGate(noisyQueue)).toMatchObject({
      promotion_decision: "HOLD",
      hold_reasons: ["weekly_queue_budget_above_3"],
    });
  });

  it("rejects a label set below the 50-candidate evidence floor", async () => {
    const labelSet = await loadShadowSupersedeLabelSet(labelSetPath);
    expect(() =>
      evaluateShadowSupersedeGate({ ...labelSet, candidates: labelSet.candidates.slice(0, 49) }),
    ).toThrow(ShadowSupersedeEvaluationError);
  });
});
