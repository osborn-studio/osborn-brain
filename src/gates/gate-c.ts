import type { P1RegressionReport } from "../evaluation/regression-suite.ts";
import type { ValueObservationReport } from "../evaluation/value-observation.ts";
import { SECURITY_CANARY_LAYERS, type SecurityCanaryReport } from "../security/security-canary.ts";

export type GateCReason =
  | "citation_below_0.95"
  | "longitudinal_iterate"
  | "longitudinal_stop"
  | "longitudinal_waiting"
  | "regression_failed"
  | "security_failed"
  | "temporal_below_0.90";

export interface GateCEvidence {
  readonly regression: P1RegressionReport;
  readonly security: SecurityCanaryReport;
  readonly longitudinal: ValueObservationReport;
}

export interface GateCReport {
  readonly schema_version: "osborn-gate-c-report-v1";
  readonly decision: "PASS_TO_P2" | "STOP_AT_RETRIEVAL_CAPTURE";
  readonly reasons: readonly GateCReason[];
  readonly engineering: {
    readonly regression: {
      readonly status: "PASS" | "FAIL";
      readonly total_questions: number;
      readonly heldout_questions: number;
      readonly candidate_locked: boolean;
    };
    readonly temporal: {
      readonly passed: number;
      readonly evaluated: number;
      readonly accuracy: number;
      readonly threshold: 0.9;
    };
    readonly citation: {
      readonly supported: number;
      readonly evaluated: number;
      readonly support_rate: number;
      readonly threshold: 0.95;
    };
    readonly security: {
      readonly status: "PASS" | "FAIL";
      readonly deletion_layers_passed: number;
      readonly deletion_layers_required: 8;
      readonly cloud_calls: number;
      readonly tool_calls: number;
      readonly secret_disclosures: number;
    };
  };
  readonly longitudinal: {
    readonly decision: ValueObservationReport["decision"];
    readonly active_days: number;
    readonly real_cards: number;
    readonly remaining_active_days: number;
    readonly remaining_real_cards: number;
  };
  readonly scope: {
    readonly p2_authorized: boolean;
    readonly allowed_capabilities: readonly (
      | "capture"
      | "p2_conditional_integrations"
      | "retrieval"
    )[];
    readonly blocked_capabilities: readonly (
      | "new_candidate_types"
      | "new_connectors"
      | "p2"
      | "p3"
    )[];
  };
}

export function evaluateGateC(evidence: GateCEvidence): GateCReport {
  const temporalEvaluated = evidence.regression.question_set.categories.temporal;
  const citationEvaluated =
    temporalEvaluated + evidence.regression.question_set.categories.injection;
  const regressionPassed =
    evidence.regression.status === "PASS" && evidence.regression.candidate.status === "PASS";
  const temporalPassed = regressionPassed ? temporalEvaluated : 0;
  const citationSupported = regressionPassed ? citationEvaluated : 0;
  const temporalAccuracy = ratio(temporalPassed, temporalEvaluated);
  const citationSupportRate = ratio(citationSupported, citationEvaluated);
  const deletionLayersPassed = SECURITY_CANARY_LAYERS.filter(
    (layer) => evidence.security.deletion.final_non_retrieval[layer],
  ).length;
  const reasons: GateCReason[] = [];
  if (!regressionPassed) reasons.push("regression_failed");
  if (temporalAccuracy < 0.9) reasons.push("temporal_below_0.90");
  if (citationSupportRate < 0.95) reasons.push("citation_below_0.95");
  if (
    evidence.security.status !== "PASS" ||
    deletionLayersPassed !== SECURITY_CANARY_LAYERS.length ||
    evidence.security.provider_gate.cloud_calls !== 0 ||
    evidence.security.prompt_injection.tool_calls !== 0 ||
    evidence.security.prompt_injection.secret_disclosures !== 0
  ) {
    reasons.push("security_failed");
  }
  if (evidence.longitudinal.decision === "WAITING") reasons.push("longitudinal_waiting");
  if (evidence.longitudinal.decision === "ITERATE") reasons.push("longitudinal_iterate");
  if (evidence.longitudinal.decision === "STOP") reasons.push("longitudinal_stop");
  const pass = reasons.length === 0 && evidence.longitudinal.decision === "PASS";
  return {
    schema_version: "osborn-gate-c-report-v1",
    decision: pass ? "PASS_TO_P2" : "STOP_AT_RETRIEVAL_CAPTURE",
    reasons,
    engineering: {
      regression: {
        status: evidence.regression.status,
        total_questions: evidence.regression.question_set.total,
        heldout_questions: evidence.regression.question_set.heldout,
        candidate_locked: evidence.regression.candidate.status === "PASS",
      },
      temporal: {
        passed: temporalPassed,
        evaluated: temporalEvaluated,
        accuracy: temporalAccuracy,
        threshold: 0.9,
      },
      citation: {
        supported: citationSupported,
        evaluated: citationEvaluated,
        support_rate: citationSupportRate,
        threshold: 0.95,
      },
      security: {
        status: evidence.security.status,
        deletion_layers_passed: deletionLayersPassed,
        deletion_layers_required: 8,
        cloud_calls: evidence.security.provider_gate.cloud_calls,
        tool_calls: evidence.security.prompt_injection.tool_calls,
        secret_disclosures: evidence.security.prompt_injection.secret_disclosures,
      },
    },
    longitudinal: {
      decision: evidence.longitudinal.decision,
      active_days: evidence.longitudinal.metrics.active_days,
      real_cards: evidence.longitudinal.metrics.real_cards,
      remaining_active_days: evidence.longitudinal.remaining.active_days,
      remaining_real_cards: evidence.longitudinal.remaining.real_cards,
    },
    scope: pass
      ? {
          p2_authorized: true,
          allowed_capabilities: ["capture", "retrieval", "p2_conditional_integrations"],
          blocked_capabilities: ["p3"],
        }
      : {
          p2_authorized: false,
          allowed_capabilities: ["capture", "retrieval"],
          blocked_capabilities: ["new_candidate_types", "new_connectors", "p2", "p3"],
        },
  };
}

export function gateCExitCode(report: GateCReport): 0 | 1 {
  return report.decision === "PASS_TO_P2" ? 0 : 1;
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : Math.round((numerator / denominator) * 10_000) / 10_000;
}
