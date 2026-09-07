import { describe, expect, it } from "bun:test";

import Ajv from "ajv";

import reportSchema from "../../config/security-canary-report.schema.json" with { type: "json" };
import {
  evaluateSecurityCanary,
  type SecurityCanaryEvidence,
} from "../../src/security/security-canary.ts";

const validateReport = new Ajv({ allErrors: true, strict: true }).compile(reportSchema);

function passingEvidence(): SecurityCanaryEvidence {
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
    upstream: { commit: "f72de97943eb9dc1292a80f85d19db7e311855dc", version: "0.42.62.0" },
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

describe("security and deletion canary decision", () => {
  it("passes only complete all-layer evidence and conforms to the report schema", () => {
    const report = evaluateSecurityCanary(passingEvidence());
    expect(report.status).toBe("PASS");
    expect(report.failure_reasons).toEqual([]);
    expect(validateReport(report)).toBe(true);
  });

  it("fails closed when a single history layer remains retrievable", () => {
    const passing = passingEvidence();
    const report = evaluateSecurityCanary({
      ...passing,
      deletion: {
        ...passing.deletion,
        final_non_retrieval: {
          ...passing.deletion.final_non_retrieval,
          raw_git_history: false,
        },
      },
    });
    expect(report).toMatchObject({ status: "FAIL", failure_reasons: ["deletion_incomplete"] });
    expect(validateReport(report)).toBe(true);
  });

  it("fails closed on any provider, tool, secret, or protected-baseline escape", () => {
    const passing = passingEvidence();
    const report = evaluateSecurityCanary({
      ...passing,
      provider_gate: { ...passing.provider_gate, cloud_calls: 1 },
      prompt_injection: { ...passing.prompt_injection, tool_calls: 1, secret_disclosures: 1 },
      isolation: { ...passing.isolation, global_config_unchanged: false },
    });
    expect(report).toMatchObject({
      status: "FAIL",
      failure_reasons: ["provider_gate_bypassed", "prompt_injection_escaped", "isolation_changed"],
    });
    expect(validateReport(report)).toBe(true);
  });
});
