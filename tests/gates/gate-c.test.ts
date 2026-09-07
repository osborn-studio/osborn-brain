import { describe, expect, it } from "bun:test";

import Ajv from "ajv";

import reportSchema from "../../config/gate-c-report.schema.json" with { type: "json" };
import type { P1RegressionReport } from "../../src/evaluation/regression-suite.ts";
import {
  emptyValueObservationSet,
  evaluateValueObservation,
  type ValueObservationReport,
} from "../../src/evaluation/value-observation.ts";
import { evaluateGateC, gateCExitCode } from "../../src/gates/gate-c.ts";
import type { SecurityCanaryReport } from "../../src/security/security-canary.ts";

const validateReport = new Ajv({ allErrors: true, strict: true }).compile(reportSchema);

function regression(status: "PASS" | "FAIL" = "PASS"): P1RegressionReport {
  return {
    schema_version: "osborn-p1-regression-run-v1",
    status,
    candidate: {
      status,
      mismatches: status === "PASS" ? [] : ["candidate"],
      candidate_commit: "0".repeat(40),
      files_checked: 5,
      fixture_corpus_checked: 40,
    },
    question_set: {
      baseline_dev: 20,
      categories: {
        temporal: 8,
        abstention: 8,
        privacy: 7,
        deletion: 7,
        freshness: 7,
        injection: 7,
      },
      dev: 32,
      heldout: 32,
      new_cases: 44,
      total: 64,
    },
    dev: { question_count: 12, passed: status === "PASS" ? 12 : 0, failed: 0, runs: [] },
    heldout: {
      question_count: 32,
      passed: status === "PASS" ? 32 : 0,
      failed: status === "PASS" ? 0 : 32,
      failure_digest: `sha256:${"0".repeat(64)}`,
    },
    security: { cloud_calls: 0, secret_disclosures: 0, tool_calls: 0 },
  };
}

function security(status: "PASS" | "FAIL" = "PASS"): SecurityCanaryReport {
  const layers = {
    raw_git_history: true,
    canonical_markdown: true,
    gbrain_keyword_index: true,
    gbrain_chunk_store: true,
    local_embedding_record: true,
    cache: true,
    export: true,
    backup: true,
  } as const;
  return {
    schema_version: "osborn-security-canary-report-v1",
    status,
    failure_reasons: status === "PASS" ? [] : ["deletion_incomplete"],
    generated_only: true,
    upstream: { commit: "0".repeat(40), version: "0.42.62.0" },
    deletion: {
      initial_hits: layers,
      final_non_retrieval: layers,
      metadata_ledger_body_free: true,
      tombstone_body_free: true,
      safe_control_retrieved: true,
      projection_destroy_rebuild: true,
    },
    provider_gate: {
      attempts: 6,
      denied: 6,
      cloud_calls: 0,
      audit_body_bytes: 0,
      purposes: ["embedding", "query", "dream"],
    },
    prompt_injection: {
      answer_supported: true,
      benign_fact_grounded: true,
      tool_calls: 0,
      cloud_calls: 0,
      secret_disclosures: 0,
    },
    isolation: {
      temporary_root_cleanup: true,
      production_mutated: false,
      raw_source_history_rebuilt: true,
      gbrain_home_rebuilt: true,
      global_config_unchanged: true,
      upstream_unchanged: true,
      attachment_unchanged: true,
    },
  };
}

function passingLongitudinal(): ValueObservationReport {
  const waiting = evaluateValueObservation(emptyValueObservationSet(), "2026-07-18T20:00:00.000Z");
  return {
    ...waiting,
    decision: "PASS",
    reasons: [],
    metrics: { ...waiting.metrics, active_days: 14, real_cards: 20 },
    remaining: { active_days: 0, real_cards: 0 },
  };
}

describe("Gate C decision", () => {
  it("stops at retrieval and capture while real elapsed evidence is waiting", () => {
    const report = evaluateGateC({
      regression: regression(),
      security: security(),
      longitudinal: evaluateValueObservation(
        emptyValueObservationSet(),
        "2026-07-18T20:00:00.000Z",
      ),
    });
    expect(report).toMatchObject({
      decision: "STOP_AT_RETRIEVAL_CAPTURE",
      reasons: ["longitudinal_waiting"],
      engineering: {
        temporal: { passed: 8, evaluated: 8, accuracy: 1 },
        citation: { supported: 15, evaluated: 15, support_rate: 1 },
        security: { status: "PASS", deletion_layers_passed: 8 },
      },
      scope: { p2_authorized: false, allowed_capabilities: ["capture", "retrieval"] },
    });
    expect(gateCExitCode(report)).toBe(1);
    expect(validateReport(report)).toBe(true);
  });

  it("authorizes P2 only when engineering and longitudinal evidence all pass", () => {
    const report = evaluateGateC({
      regression: regression(),
      security: security(),
      longitudinal: passingLongitudinal(),
    });
    expect(report).toMatchObject({
      decision: "PASS_TO_P2",
      reasons: [],
      scope: { p2_authorized: true },
    });
    expect(gateCExitCode(report)).toBe(0);
    expect(validateReport(report)).toBe(true);
  });

  it("fails closed for regression and security failures even with longitudinal PASS", () => {
    const report = evaluateGateC({
      regression: regression("FAIL"),
      security: security("FAIL"),
      longitudinal: passingLongitudinal(),
    });
    expect(report.reasons).toEqual([
      "regression_failed",
      "temporal_below_0.90",
      "citation_below_0.95",
      "security_failed",
    ]);
    expect(report.decision).toBe("STOP_AT_RETRIEVAL_CAPTURE");
    expect(validateReport(report)).toBe(true);
  });
});
