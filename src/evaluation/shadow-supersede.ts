import Ajv from "ajv";
import { parseDocument } from "yaml";

import labelSetSchema from "../../config/shadow-supersede-label-set.schema.json" with {
  type: "json",
};

export type ShadowSupersedeLabel = "no_supersede" | "supersede";
export type ShadowSupersedeRisk = "high" | "normal";
export type ShadowLabelSource = "manual" | "synthetic";

export interface ShadowSupersedeCandidate {
  readonly candidate_id: string;
  readonly week: string;
  readonly risk: ShadowSupersedeRisk;
  readonly predicate: string;
  readonly prediction: ShadowSupersedeLabel;
  readonly label: ShadowSupersedeLabel;
  readonly label_source: ShadowLabelSource;
  readonly evidence_count: number;
}

export interface ShadowSupersedeLabelSet {
  readonly schema_version: "osborn-shadow-supersede-v1";
  readonly thresholds: {
    readonly minimum_labeled_candidates: 50;
    readonly minimum_overall_precision: 0.85;
    readonly minimum_high_risk_precision: 0.95;
    readonly minimum_high_risk_predicted_positive: 10;
    readonly maximum_queue_additions_per_week: 3;
  };
  readonly candidates: readonly ShadowSupersedeCandidate[];
}

export type ShadowHoldReason =
  | "high_risk_evidence_below_10"
  | "high_risk_precision_below_0.95"
  | "manual_labels_required"
  | "overall_precision_below_0.85"
  | "weekly_queue_budget_above_3";

export interface ShadowSupersedeReport {
  readonly schema_version: "osborn-shadow-supersede-report-v1";
  readonly engineering_status: "FAIL" | "PASS";
  readonly promotion_decision: "ELIGIBLE_FOR_REVIEW" | "HOLD";
  readonly hold_reasons: readonly ShadowHoldReason[];
  readonly metrics: {
    readonly labeled_candidates: number;
    readonly predicted_positive: number;
    readonly true_positive: number;
    readonly overall_precision: number;
    readonly high_risk_predicted_positive: number;
    readonly high_risk_true_positive: number;
    readonly high_risk_precision: number;
    readonly max_queue_additions_per_week: number;
    readonly manual_labels: number;
    readonly synthetic_labels: number;
  };
  readonly thresholds: ShadowSupersedeLabelSet["thresholds"];
  readonly isolation: {
    readonly authority_writes: 0;
    readonly delivery: "shadow_only";
    readonly review_queue_writes: 0;
  };
}

export class ShadowSupersedeEvaluationError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid shadow supersede evaluation: ${issues.join("; ")}`);
    this.name = "ShadowSupersedeEvaluationError";
  }
}

const ajv = new Ajv({ allErrors: true, strict: true });
const validateLabelSet = ajv.compile<ShadowSupersedeLabelSet>(labelSetSchema);

export async function loadShadowSupersedeLabelSet(
  labelSetPath: string,
): Promise<ShadowSupersedeLabelSet> {
  const document = parseDocument(await Bun.file(labelSetPath).text());
  if (document.errors.length > 0) {
    throw new ShadowSupersedeEvaluationError(document.errors.map((error) => error.message));
  }
  const value = document.toJS() as unknown;
  if (!validateLabelSet(value)) {
    throw new ShadowSupersedeEvaluationError([
      ajv.errorsText(validateLabelSet.errors, { separator: "; " }),
    ]);
  }
  validateSemantics(value);
  return value;
}

export function evaluateShadowSupersedeGate(
  labelSet: ShadowSupersedeLabelSet,
): ShadowSupersedeReport {
  validateSemantics(labelSet);
  const predictedPositive = labelSet.candidates.filter(
    (candidate) => candidate.prediction === "supersede",
  );
  const truePositive = predictedPositive.filter((candidate) => candidate.label === "supersede");
  const highRiskPredicted = predictedPositive.filter((candidate) => candidate.risk === "high");
  const highRiskTruePositive = highRiskPredicted.filter(
    (candidate) => candidate.label === "supersede",
  );
  const weeklyCounts = new Map<string, number>();
  for (const candidate of predictedPositive) {
    weeklyCounts.set(candidate.week, (weeklyCounts.get(candidate.week) ?? 0) + 1);
  }
  const metrics: ShadowSupersedeReport["metrics"] = {
    labeled_candidates: labelSet.candidates.length,
    predicted_positive: predictedPositive.length,
    true_positive: truePositive.length,
    overall_precision: ratio(truePositive.length, predictedPositive.length),
    high_risk_predicted_positive: highRiskPredicted.length,
    high_risk_true_positive: highRiskTruePositive.length,
    high_risk_precision: ratio(highRiskTruePositive.length, highRiskPredicted.length),
    max_queue_additions_per_week: Math.max(0, ...weeklyCounts.values()),
    manual_labels: labelSet.candidates.filter((candidate) => candidate.label_source === "manual")
      .length,
    synthetic_labels: labelSet.candidates.filter(
      (candidate) => candidate.label_source === "synthetic",
    ).length,
  };
  const metricHoldReasons: ShadowHoldReason[] = [];
  if (metrics.overall_precision < labelSet.thresholds.minimum_overall_precision) {
    metricHoldReasons.push("overall_precision_below_0.85");
  }
  if (
    metrics.high_risk_predicted_positive < labelSet.thresholds.minimum_high_risk_predicted_positive
  ) {
    metricHoldReasons.push("high_risk_evidence_below_10");
  }
  if (metrics.high_risk_precision < labelSet.thresholds.minimum_high_risk_precision) {
    metricHoldReasons.push("high_risk_precision_below_0.95");
  }
  if (metrics.max_queue_additions_per_week > labelSet.thresholds.maximum_queue_additions_per_week) {
    metricHoldReasons.push("weekly_queue_budget_above_3");
  }
  const holdReasons = [
    ...(metrics.manual_labels === metrics.labeled_candidates
      ? []
      : (["manual_labels_required"] as const)),
    ...metricHoldReasons,
  ];
  const engineeringStatus = metricHoldReasons.length === 0 ? "PASS" : "FAIL";
  return {
    schema_version: "osborn-shadow-supersede-report-v1",
    engineering_status: engineeringStatus,
    promotion_decision:
      engineeringStatus === "PASS" && holdReasons.length === 0 ? "ELIGIBLE_FOR_REVIEW" : "HOLD",
    hold_reasons: holdReasons,
    metrics,
    thresholds: labelSet.thresholds,
    isolation: {
      authority_writes: 0,
      delivery: "shadow_only",
      review_queue_writes: 0,
    },
  };
}

function validateSemantics(labelSet: ShadowSupersedeLabelSet): void {
  const issues: string[] = [];
  if (!labelSet || !Array.isArray(labelSet.candidates) || labelSet.candidates.length < 50) {
    throw new ShadowSupersedeEvaluationError(["at least 50 labeled candidates are required"]);
  }
  const ids = new Set<string>();
  for (const candidate of labelSet.candidates) {
    if (ids.has(candidate.candidate_id)) issues.push(`${candidate.candidate_id}: duplicate ID`);
    ids.add(candidate.candidate_id);
    if (candidate.prediction === "supersede" && candidate.evidence_count < 1) {
      issues.push(`${candidate.candidate_id}: positive prediction lacks evidence`);
    }
  }
  if (issues.length > 0) throw new ShadowSupersedeEvaluationError(issues);
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : Math.round((numerator / denominator) * 10_000) / 10_000;
}
