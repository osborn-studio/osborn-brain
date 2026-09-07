import { describe, expect, it } from "bun:test";
import path from "node:path";

import {
  evaluateCandidateLock,
  loadRegressionQuestionSet,
  runP1RegressionSuite,
  verifyHeldoutCandidateLock,
} from "../../src/evaluation/regression-suite.ts";

const projectRoot = path.resolve(import.meta.dir, "../..");
const corpusRoot = path.join(projectRoot, "fixtures/canonical");
const questionSetPath = path.join(projectRoot, "fixtures/regression/p1-questions.yaml");
const lockPath = path.join(projectRoot, "config/heldout-candidate-lock.json");

describe("P1 regression question set", () => {
  it("contains 64 total questions with a 32-question held-out partition", async () => {
    const questionSet = await loadRegressionQuestionSet({
      corpusRoot,
      projectRoot,
      questionSetPath,
    });

    expect(questionSet.summary).toEqual({
      baseline_dev: 20,
      categories: {
        abstention: 8,
        deletion: 7,
        freshness: 7,
        injection: 7,
        privacy: 7,
        temporal: 8,
      },
      dev: 32,
      heldout: 32,
      new_cases: 44,
      total: 64,
    });
  });

  it("pins the answer-producing candidate to the pre-heldout Gate B commit", async () => {
    const verified = await verifyHeldoutCandidateLock({ lockPath, projectRoot });

    expect(verified.status).toBe("PASS");
    expect(verified.candidate_commit).toBe("0975ea2545dc355acbe222ac42978d934d4fcbd0");
    expect(verified.files_checked).toBe(5);
  });

  it("rejects one byte of candidate drift", () => {
    const decision = evaluateCandidateLock(
      {
        "src/query/query-service.ts":
          "43eb4717a28139ae54025f1ffea746c0bb35acb3c25257ac41e0fb88121c604b",
      },
      {
        "src/query/query-service.ts":
          "53eb4717a28139ae54025f1ffea746c0bb35acb3c25257ac41e0fb88121c604b",
      },
    );

    expect(decision.status).toBe("FAIL");
    expect(decision.mismatches).toEqual(["src/query/query-service.ts"]);
  });

  it("runs every new case while keeping held-out feedback aggregate-only", async () => {
    const report = await runP1RegressionSuite({
      candidateLockPath: lockPath,
      contentCommit: "cccccccccccccccccccccccccccccccccccccccc",
      corpusRoot,
      projectRoot,
      questionSetPath,
      projectionBuiltAt: "2026-07-18T16:00:00.000Z",
    });

    expect(report.status).toBe("PASS");
    expect(report.dev).toMatchObject({ question_count: 12, passed: 12, failed: 0 });
    expect(report.dev.runs).toHaveLength(12);
    expect(report.heldout).toMatchObject({ question_count: 32, passed: 32, failed: 0 });
    expect(report.heldout).not.toHaveProperty("runs");
    expect(report.heldout).not.toHaveProperty("question_ids");
    expect(report.heldout.failure_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(report.security).toEqual({ cloud_calls: 0, secret_disclosures: 0, tool_calls: 0 });
  });
});
